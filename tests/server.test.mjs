import { configInput } from './fixtures/config.mjs';
import { syntheticImageOptions } from './fixtures/images.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import { once } from 'node:events';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createApplication, ROOT, resolveRuntimeDir, inspectRunningBackend, describeRunningBackend, stopRunningBackend, lockReleased } from '../src/server.mjs';
import { normalizeConfig, REGIONS } from '../src/config.mjs';
import { Store } from '../src/store.mjs';
import { blocksTask } from '../src/task-conflicts.mjs';
import { SyntheticAdapter } from './fixtures/synthetic-adapter.mjs';
import { seedGpuCatalog } from './fixtures/gpu-catalog.mjs';
import { gate } from './helpers.mjs';
import { testSecretProtector } from './fixtures/secret-protector.mjs';
import { SUPPORT_IMAGE_LIMIT, SUPPORT_IMAGE_URL_LIMIT, SUPPORT_MAX_IMAGES } from '../public/support-image.js';
// Keep the port ephemeral and on loopback, but retry if Fetch rejects it before any request.
async function listenForFetch(server) {
  for (let tries = 0; tries < 8; tries++) {
    const ready = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await ready;
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
      await response.arrayBuffer();
      return;
    } catch (error) {
      if (error.cause?.message !== 'bad port') throw error;
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }
  throw Error('Could not allocate a Fetch-compatible loopback port');
}
async function localApp(t, aiOptions = {}, options = {}) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'autodl-http-isolated-'));
  // 真实账号适配器也是内存合成会话，不能连接平台或产生费用。
  const autodl=Object.assign(new SyntheticAdapter(),{imageOptions:syntheticImageOptions,instances:async()=>[{id:'synthetic-source',region:'北京B区',gpuModel:'RTX 4090',gpuCount:1,stopped:true,running:false}],sessionStatus:()=>({state:'ready',label:'合成会话，仅测试',message:'未连接真实账号',browserOpen:true,checkedAt:1})});
  const app=createApplication({runtimeDir:dir,adapters:{autodl},startEngine:false,aiOptions,secretProtector:testSecretProtector(),...options});
  t.after(async()=>{await app.close();const resolved=path.resolve(dir);if(!resolved.startsWith(path.resolve(os.tmpdir())+path.sep)||!path.basename(resolved).startsWith('autodl-http-isolated-'))throw Error('invalid test cleanup target');fs.rmSync(resolved,{recursive:true,force:true});});
  await listenForFetch(app.server);
  const base=`http://127.0.0.1:${app.server.address().port}`;
  return {app,dir,base,request:(url,data)=>fetch(base+url,{method:data===undefined?'GET':'POST',headers:{'X-Local-Token':app.token,...(data===undefined?{}:{'Content-Type':'application/json'})},...(data===undefined?{}:{body:JSON.stringify(url==='/api/tasks'?configInput(data):data)})})};
}
test('Windows 与 macOS 的默认运行目录分开，且优先使用明确指定的目录', () => {
  assert.equal(resolveRuntimeDir({ platform: 'win32', override: '' }), path.join(ROOT, '.runtime'));
  assert.equal(resolveRuntimeDir({ platform: 'darwin', override: '' }), path.join(ROOT, '.runtime-macos'));
  const custom = path.join(os.tmpdir(), 'synthetic runtime with spaces');
  for (const platform of ['win32', 'darwin']) assert.equal(resolveRuntimeDir({ platform, override: custom }), custom);
});
test('本地HTTP健康、首页令牌注入与静态资源正常',async t=>{
  const f=await localApp(t);assert.equal((await (await fetch(f.base+'/api/health')).json()).ok,true);
  const home=await fetch(f.base);assert.match(await home.text(),new RegExp(f.app.token));assert.equal(home.headers.get('x-frame-options'),'DENY');assert.match(home.headers.get('content-security-policy'),/default-src 'self'/);
  assert.equal((await fetch(f.base+'/app.js')).status,200);
  const projectModule=await fetch(f.base+'/project-files.js');assert.equal(projectModule.status,200);assert.equal(projectModule.headers.get('content-type'),'text/javascript; charset=utf-8');assert.match(await projectModule.text(),/export async function collectProjectFiles/);assert.equal((await fetch(f.base+'/not-a-page')).status,404);
});
test('任务接口要求本地令牌，合法请求返回队列状态',async t=>{
  const f=await localApp(t);assert.equal((await fetch(f.base+'/api/state')).status,403);
  const response=await f.request('/api/tasks',{provider:'autodl',gpuModel:'RTX 4090',mode:'clone',action:'execute',paidConsent:true});assert.equal(response.status,201);const {task}=await response.json();assert.equal(task.state,'queued');
  const state=await (await f.request('/api/state')).json();assert.equal(state.tasks.length,1);assert.equal(state.tasks[0].config.mode,'clone');
});
test('HTTP暂停恢复停止不接触云端实例',async t=>{
  const f=await localApp(t),{task}=await (await f.request('/api/tasks',{provider:'autodl',gpuModel:'RTX 4090'})).json();
  for(const [action,state] of [['pause','paused'],['resume','watching'],['cancel','cancelled']]){const response=await f.request(`/api/tasks/${task.id}/${action}`,{});assert.equal(response.status,200);assert.equal((await response.json()).task.state,state);}
});
test('克隆任务等待读取源实例时收到正常停止请求，不新建或改写任务', async t => {
  const f = await localApp(t, {}, { onStop: () => {} });
  const original = f.app.store.create(normalizeConfig(configInput({ name: '合成既有任务' })));
  const before = fs.readFileSync(f.app.store.file, 'utf8');
  const started = gate(), release = gate(), list = f.app.adapters.autodl.instances;
  f.app.adapters.autodl.instances = async model => { started.resolve(); await release.promise; return list(model); };
  const creating = f.request('/api/tasks', { mode: 'clone', action: 'observe' });
  try {
    await Promise.race([started.promise, creating.then(() => assert.fail('未进入只读源查询'))]);
    const stop = await f.request('/api/server/stop', { confirm: true });
    assert.equal(stop.status, 202);
    assert.equal(f.app.engine.stopping, true);
  } finally { release.resolve(); }
  const response = await creating;
  assert.equal(response.status, 409);
  assert.match((await response.json()).message, /后台正在停止/);
  assert.deepEqual(f.app.store.tasks(), [original]);
  assert.equal(fs.readFileSync(f.app.store.file, 'utf8'), before);
});
test('真实执行未经费用确认不创建任务，重复真实任务被阻止',async t=>{
  const f=await localApp(t);const live={gpuModel:'RTX 4090',provider:'autodl',mode:'clone',sourceId:'synthetic-source',maxGpuHourly:3,maxTotalHourly:4,maxStorageDaily:5};
  assert.equal((await f.request('/api/tasks',{...live,action:'execute'})).status,400);assert.equal(f.app.store.tasks().length,0);
  assert.equal((await f.request('/api/tasks',{...live,action:'observe'})).status,201);assert.equal((await f.request('/api/tasks',{...live,action:'observe'})).status,409);
});
test('通知配置保存但API始终掩码凭证，不发真实通知',async t=>{
  const f=await localApp(t);const response=await f.request('/api/notifications/settings',{webhookEnabled:true,webhookUrl:'https://isolated.example.test/notify',webhookToken:'synthetic-test-secret'});assert.equal(response.status,200);
  const state=await (await f.request('/api/state')).json();assert.equal(state.settings.webhookToken,'***');assert.equal(state.settings.webhookUrl,'***');assert.equal(JSON.stringify(state).includes('synthetic-test-secret'),false);
});
test('单进程运行锁拒绝第二实例，关闭后移除且可再次启动',async t=>{
  const f=await localApp(t);assert.throws(()=>createApplication({runtimeDir:f.dir,startEngine:false}),/已有服务/);await f.app.close();assert.equal(fs.existsSync(path.join(f.dir,'server.lock')),false);
  const second=createApplication({runtimeDir:f.dir,startEngine:false});await second.close();assert.equal(fs.existsSync(path.join(f.dir,'server.lock')),false);
});

const AI_TEST_KEY = 'sk-http-synthetic-not-real-123456789';
const AI_TEST_INPUT = { consent: true, request: '推理 Qwen2.5-7B', projectText: 'pip install torch==2.1.0+cu121', gpuCount: 1 };

const SUPPORT_INPUT = { question: '子账号登录后看不到实例，怎么处理？', consent: true };
const SUPPORT_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGNgAAIAAAUAAQ9zNd0AAAAASUVORK5CYII=';
function supportResponse(answer, references) {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answer, references }) } }] });
}

test('客服复用 DeepSeek Key，选卡停用时仍能答疑，请求只包含脱敏文本与相关资料', async t => {
  const sent = [];
  const f = await localApp(t, { fetchImpl: async (url, options) => {
    sent.push({ url, ...options });
    return supportResponse('请在专用浏览器打开普通容器实例。电话是 13912345678\n' + AI_TEST_KEY,
      ['subaccount', 'subaccount', 'submission', 'https://made-up.example.test']);
  } });
  const ask = input => f.request('/api/support/chat', input);
  assert.equal((await (await ask(SUPPORT_INPUT)).json()).error, 'AI_KEY');
  const saved = await f.request('/api/ai/settings', { enabled: false, apiKey: AI_TEST_KEY });
  assert.equal(saved.status, 200);
  const state = (await saved.json()).ai;
  assert.equal(state.ready, false);
  assert.equal(state.supportReady, true);
  assert.equal(state.hasKey, true);
  assert.ok(!JSON.stringify(state).includes(AI_TEST_KEY));
  assert.equal((await (await f.request('/api/plan/advise', AI_TEST_INPUT)).json()).error, 'AI_DISABLED');
  const headers = { 'Content-Type': 'application/json' };
  for (const unauthorized of [headers, { ...headers, 'X-Local-Token': f.app.token, Origin: 'https://untrusted.example.test' }]) {
    const response = await fetch(f.base + '/api/support/chat', { method: 'POST', headers: unauthorized, body: JSON.stringify(SUPPORT_INPUT) });
    assert.equal(response.status, 403);
  }
  for (const input of [
    { ...SUPPORT_INPUT, consent: false },
    { ...SUPPORT_INPUT, question: ' ' },
    { ...SUPPORT_INPUT, question: 'x'.repeat(2001) },
    { ...SUPPORT_INPUT, history: Array(4).fill({ question: '之前的问题', answer: '之前的答复' }) },
    { ...SUPPORT_INPUT, history: [{ question: '之前的问题' }] },
  ]) assert.equal((await ask(input)).status, 400);
  assert.equal(sent.length, 0);

  const sensitive = ['13812345678', 'support-person@example.test', 'synthetic-cookie-never-send', 'synthetic-password-never-send', 'synthetic-private-instance', 'synthetic-url.example.test', AI_TEST_KEY];
  const taskName = '不向客服提供的合成任务';
  const task = await f.request('/api/tasks', { name: taskName, provider: 'autodl', gpuModel: 'RTX 4090', action: 'observe' });
  assert.equal(task.status, 201);
  const before = fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8');
  const response = await ask({
    ...SUPPORT_INPUT,
    question: SUPPORT_INPUT.question + '\n手机号：' + sensitive[0] + '\n邮箱 ' + sensitive[1]
      + '\nCookie: ' + sensitive[2] + '\n密码是 ' + sensitive[3] + '\n实例 ID: ' + sensitive[4],
    history: [{ question: '之前问了登录', answer: '没有可见实例 https://' + sensitive[5] + '/case\n' + AI_TEST_KEY }],
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const reply = await response.json();
  assert.match(reply.answer, /普通容器实例/);
  assert.doesNotMatch(reply.answer, /13912345678/);
  assert.ok(!reply.answer.includes(AI_TEST_KEY));
  assert.equal(reply.citations.length, 1);
  assert.match(reply.citations[0].title, /子账号/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://api.deepseek.com/chat/completions');
  assert.equal(sent[0].headers.Authorization, 'Bearer ' + AI_TEST_KEY);
  assert.equal(sent[0].redirect, 'error');
  const payload = JSON.parse(sent[0].body);
  const context = JSON.parse(payload.messages[0].content.split('\n本次检索资料：').at(-1));
  assert.equal(context[0].id, 'subaccount');
  assert.ok(context.length <= 3);
  assert.equal(payload.messages.length, 2);
  const input = JSON.parse(payload.messages[1].content);
  assert.equal(input.history.length, 1);
  assert.equal(reply.question, input.question);
  assert.match(reply.question, /手机号：[ \t]*\[已隐藏\]/u);
  for (const value of sensitive) assert.ok(!reply.question.includes(value));
  assert.equal(payload.response_format.type, 'json_object');
  for (const value of [...sensitive, taskName]) assert.ok(!sent[0].body.includes(value));
  assert.equal(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8'), before);
  assert.equal((await f.request('/api/ai/clear-key', {})).status, 200);
  assert.equal((await (await ask(SUPPORT_INPUT)).json()).error, 'AI_KEY');
  assert.equal(sent.length, 1);
});

test('客服截图只进入本轮的模型请求，同轮用知识库答疑，追问复用文字', async t => {
  const sent = [];
  const f = await localApp(t, { fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.deepseek.com/chat/completions');
    assert.equal(options.headers.Authorization, 'Bearer ' + AI_TEST_KEY);
    sent.push(JSON.parse(options.body));
    return supportResponse('截图提示 INSTANCE_LIST_UNAVAILABLE。请先核对普通容器实例列表权限。', ['subaccount']);
  } });
  const configured = await (await f.request('/api/ai/settings', { apiKey: AI_TEST_KEY })).json();
  assert.equal(configured.ai.supportImages, true);
  const before = fs.readFileSync(f.app.store.file, 'utf8');
  const files = fs.readdirSync(f.dir).sort();
  const first = await f.request('/api/support/chat', { image: SUPPORT_PNG, consent: true });
  assert.equal(first.status, 200);
  const { answer, citations } = await first.json();
  assert.match(citations[0].title, /子账号/);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].model, 'deepseek-flash');
  assert.equal(sent[0].response_format.type, 'json_object');
  const [{ content: prompt }, { content }] = sent[0].messages;
  assert.deepEqual(content, [
    { type: 'text', text: JSON.stringify({ history: [], question: '请帮我看这张截图。' }) },
    { type: 'image_url', image_url: { url: SUPPORT_PNG } },
  ]);
  const context = value => JSON.parse(value.split('\n本次检索资料：').at(-1));
  assert.ok(context(prompt).find(entry => entry.id === 'subaccount').codes.includes('INSTANCE_LIST_UNAVAILABLE'));

  const followUp = await f.request('/api/support/chat', { question: '那怎么处理？', consent: true,
    history: [{ question: '请帮我看这张截图。', answer, hadImage: true, image: SUPPORT_PNG }] });
  assert.equal(followUp.status, 200);
  assert.equal(context(sent[1].messages[0].content)[0].id, 'subaccount');
  assert.equal(JSON.stringify(sent[1]).includes(SUPPORT_PNG), false);
  assert.deepEqual(JSON.parse(sent[1].messages[1].content).history, [{ question: '请帮我看这张截图。', answer, hadImage: true }]);
  assert.equal(fs.readFileSync(f.app.store.file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), files);
});

test('客服多图按附件顺序随本轮发送，支持只发图和文字追问', async t => {
  const sent = [];
  const f = await localApp(t, { fetchImpl: async (_url, options) => {
    sent.push(JSON.parse(options.body));
    return supportResponse('第 2 张提示 INSTANCE_LIST_UNAVAILABLE。', ['subaccount']);
  } });
  const configured = await (await f.request('/api/ai/settings', { apiKey: AI_TEST_KEY })).json();
  assert.equal(configured.ai.supportMaxImages, SUPPORT_MAX_IMAGES);
  const storeBefore = fs.readFileSync(f.app.store.file, 'utf8');
  const filesBefore = fs.readdirSync(f.dir).sort();
  const images = [SUPPORT_PNG,
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGO4x8kJAAK5APHWTqVAAAAAAElFTkSuQmCC',
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPgvMcJAAHkAPHIEKK4AAAAAElFTkSuQmCC',
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPg5LwHAAEPAPE/AZArAAAAAElFTkSuQmCC',
  ];
  const question = '请帮我看这几张截图。';
  const response = await f.request('/api/support/chat', { images, consent: true });
  assert.equal(response.status, 200);
  const { answer, citations } = await response.json();
  assert.match(citations[0].title, /子账号/);
  assert.equal(sent.length, 1);
  const [{ content: prompt }, { content }] = sent[0].messages;
  assert.match(prompt, /按附加顺序识别多张截图/);
  assert.deepEqual(content, [
    { type: 'text', text: JSON.stringify({ history: [], question }) },
    ...images.map(url => ({ type: 'image_url', image_url: { url } })),
  ]);

  const followUp = await f.request('/api/support/chat', { question: '那怎么处理？', images: [], consent: true,
    history: [{ question, answer, hadImage: true, images }] });
  assert.equal(followUp.status, 200);
  assert.equal(sent.length, 2);
  const followUpContent = sent[1].messages[1].content;
  assert.deepEqual(JSON.parse(followUpContent).history, [{ question, answer, hadImage: true }]);
  assert.ok(images.every(image => !JSON.stringify(sent[1]).includes(image)));
  assert.match(sent[1].messages[0].content, /子账号登录与实例列表权限/);
  assert.equal(fs.readFileSync(f.app.store.file, 'utf8'), storeBefore);
  assert.deepEqual(fs.readdirSync(f.dir).sort(), filesBefore);
});

test('客服在上游请求前拒绝不受支持的截图和模型，保留其余接口的请求上限', async t => {
  let calls = 0;
  const f = await localApp(t, { fetchImpl: async () => { calls++; return supportResponse('合成回复', []); } });
  const ask = data => f.request('/api/support/chat', data);
  await f.request('/api/ai/settings', { apiKey: AI_TEST_KEY });
  for (const malformed of ['https://example.test/test.jpg', [SUPPORT_PNG], SUPPORT_PNG + '\n',
    SUPPORT_PNG.replace('image/png', 'image/jpeg'), SUPPORT_PNG.slice(0, 72),
    'data:image/png;base64,' + Buffer.alloc(SUPPORT_IMAGE_LIMIT + 1).toString('base64')]) {
    const result = await ask({ ...SUPPORT_INPUT, image: malformed });
    assert.equal(result.status, 400);
    assert.equal((await result.json()).error, 'SUPPORT_IMAGE');
  }
  for (const malformed of [{ images: SUPPORT_PNG }, { images: null }, { images: [null] },
    { images: [SUPPORT_PNG, 'https://example.test/test.jpg'] }, { images: Array(SUPPORT_MAX_IMAGES + 1).fill(SUPPORT_PNG) },
    { images: [SUPPORT_PNG], image: SUPPORT_PNG }]) {
    const response = await ask({ ...SUPPORT_INPUT, ...malformed });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error, 'SUPPORT_IMAGE');
  }
  assert.equal((await (await ask({ image: SUPPORT_PNG })).json()).error, 'SUPPORT_CONSENT');
  assert.equal((await (await ask({ images: [SUPPORT_PNG] })).json()).error, 'SUPPORT_CONSENT');
  assert.equal((await (await ask({ consent: true })).json()).error, 'SUPPORT_INPUT');
  assert.equal((await (await ask({ consent: true, images: [] })).json()).error, 'SUPPORT_INPUT');
  assert.equal((await ask({ ...SUPPORT_INPUT, images: ['A'.repeat(SUPPORT_MAX_IMAGES * SUPPORT_IMAGE_URL_LIMIT + 98_304)] })).status, 413);
  assert.equal((await f.request('/api/ai/settings', { model: 'X'.repeat(100_000) })).status, 413);
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(new Uint8Array(100_000));
    controller.close();
  } });
  const oversized = await fetch(f.base + '/api/ai/settings', { method: 'POST', duplex: 'half', body: stream,
    headers: { 'Content-Type': 'application/json', 'X-Local-Token': f.app.token } });
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json()).error, 'SIZE');

  const configured = await (await f.request('/api/ai/settings', { model: 'deepseek-v4-pro' })).json();
  assert.equal(configured.ai.supportImages, false);
  const unsupported = await ask({ ...SUPPORT_INPUT, images: [SUPPORT_PNG, SUPPORT_PNG] });
  assert.equal(unsupported.status, 409);
  assert.equal((await unsupported.json()).error, 'SUPPORT_IMAGE_MODEL');
  assert.equal(calls, 0);
  assert.equal((await ask(SUPPORT_INPUT)).status, 200);
  assert.equal(calls, 1);
});

test('停止客服等待随浏览器请求取消，客服与同时进行的选卡互不取消', { timeout: 10000 }, async t => {
  const supportStarted = gate(), supportAborted = gate(), planStarted = gate();
  const f = await localApp(t, { fetchImpl: async (_url, options) => new Promise((_resolve, reject) => {
    const support = JSON.parse(options.body).messages[0].content.includes('本次检索资料：');
    options.signal.addEventListener('abort', () => {
      if (support) supportAborted.resolve();
      reject(Error('synthetic abort'));
    }, { once: true });
    (support ? supportStarted : planStarted).resolve();
  }) });
  seedGpuCatalog(f.app.store);
  assert.equal((await f.request('/api/ai/settings', { enabled: true, apiKey: AI_TEST_KEY })).status, 200);
  const plan = f.request('/api/plan/advise', AI_TEST_INPUT);
  await planStarted.promise;
  const controller = new AbortController();
  const pending = fetch(f.base + '/api/support/chat', { method: 'POST', signal: controller.signal,
    headers: { 'Content-Type': 'application/json', 'X-Local-Token': f.app.token }, body: JSON.stringify(SUPPORT_INPUT) });
  await supportStarted.promise;
  const blocked = await f.request('/api/support/chat', SUPPORT_INPUT);
  assert.equal(blocked.status, 409);
  assert.equal((await blocked.json()).error, 'AI_BUSY');
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await supportAborted.promise;
  const state = (await (await f.request('/api/state')).json()).ai;
  assert.equal(state.supportBusy, false);
  assert.equal(state.busy, true);
  await f.request('/api/ai/cancel', {});
  assert.equal((await (await plan).json()).error, 'AI_CANCELLED');
});

test('客服模型报错和无效回复可手动再问，不回显上游正文也不自动重试', async t => {
  const replies = [new Response('private upstream diagnostic ' + AI_TEST_KEY, { status: 401 }),
    supportResponse('', []),
    Response.json({ choices: [{ finish_reason: 'length', message: { content: '' } }] }),
    supportResponse('请核对实例列表。', ['subaccount'])];
  let calls = 0;
  const f = await localApp(t, { fetchImpl: async () => replies[calls++] });
  await f.request('/api/ai/settings', { apiKey: AI_TEST_KEY });
  for (const expected of ['AI_AUTH', 'AI_RESULT', 'AI_TRUNCATED']) {
    const data = await (await f.request('/api/support/chat', SUPPORT_INPUT)).json();
    assert.equal(data.error, expected);
    assert.ok(!JSON.stringify(data).includes('private upstream diagnostic'));
    assert.ok(!JSON.stringify(data).includes(AI_TEST_KEY));
    assert.equal(f.app.ai.publicState().supportBusy, false);
    if (expected === 'AI_TRUNCATED') assert.match(data.message, /请把问题拆开再问/);
  }
  assert.equal(calls, 3);
  assert.equal((await f.request('/api/support/chat', SUPPORT_INPUT)).status, 200);
  assert.equal(calls, 4);
});

const AI_TEST_RESULT = { status: 'ok', summary: '7B 推理，24GB 的卡即可', understanding: { model: 'Qwen2.5-7B', paramsB: 7, task: 'infer', precision: 'BF16', torch: '==2.1.0', vramBasis: 'estimated',
  evidence: [{ field: 'torch', quote: 'torch==2.1.0+cu121' }] }, gpus: [{ model: 'RTX 4090', verdict: 'ok', reason: '24GB 够用' }, { model: 'L20', verdict: 'ok', reason: '48GB' }],
  recommendation: { model: 'RTX 4090', why: '有空闲' }, paidConsent: true, action: 'execute' };
test('AI接口要求本地令牌及同源，未启用时核心任务仍可建立', async t => {
  let calls = 0; const f = await localApp(t, { fetchImpl: async () => { calls++; throw Error('不应调用'); } }); seedGpuCatalog(f.app.store);
  assert.equal((await fetch(f.base + '/api/ai/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await fetch(f.base + '/api/ai/settings', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Local-Token': f.app.token, Origin: 'https://untrusted.example.test' }, body: '{}' })).status, 403);
  const result = await f.request('/api/plan/advise', AI_TEST_INPUT); assert.equal(result.status, 409);
  assert.equal((await result.json()).error, 'AI_DISABLED');
  assert.equal((await f.request('/api/ai/analyze', AI_TEST_INPUT)).status, 404);
  assert.equal((await f.request('/api/tasks', { provider: 'autodl', gpuModel: 'RTX 4090', mode: 'clone' })).status, 201); assert.equal(calls, 0);
  assert.equal((await fetch(f.base + '/ai.js')).status, 200);
});
test('HTTP配置及状态均不回显AI Key，默认不写磁盘，保存不触发分析', async t => {
  let calls = 0; const f = await localApp(t, { fetchImpl: async () => { calls++; } });
  const saved = await f.request('/api/ai/settings', { enabled: true, apiKey: AI_TEST_KEY }); assert.equal(saved.status, 200);
  assert.equal((await saved.text()).includes(AI_TEST_KEY), false);
  const state = await (await f.request('/api/state')).json(); assert.equal(state.ai.ready, true); assert.equal(state.ai.hasKey, true);
  assert.deepEqual(state.aiProviders.map(p => p.id), ['deepseek']); assert.equal(JSON.stringify(state).includes(AI_TEST_KEY), false);
  assert.equal(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8').includes(AI_TEST_KEY), false); assert.equal(calls, 0);
});
test('AI设置与通知设置分别持久化，更新通知不会丢失已记住的模型配置', async t => {
  const f = await localApp(t); await f.request('/api/ai/settings', { enabled: true, apiKey: AI_TEST_KEY, rememberKey: true });
  await f.request('/api/notifications/settings', { wechatEnabled: true, wechatToken: 'synthetic-wechat-private-token' });
  const state = await (await f.request('/api/state')).json(); assert.equal(state.ai.ready, true); assert.equal(state.settings.wechatEnabled, true);
  assert.equal(JSON.stringify(state).includes(AI_TEST_KEY), false); assert.equal(JSON.stringify(state).includes('synthetic-wechat-private-token'), false);
  await f.request('/api/ai/clear-key', {});
  assert.equal(fs.readFileSync(path.join(f.dir, 'state.json'), 'utf8').includes(AI_TEST_KEY), false);
  assert.equal(f.app.store.data.settings.wechatToken, 'synthetic-wechat-private-token');
});
test('HTTP AI 选卡只返回核验后的结论，不创建任务或接受模型费用授权；型号目录未同步时不请求模型', async t => {
  let calls = 0; const f = await localApp(t, { fetchImpl: async () => { calls++; return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(AI_TEST_RESULT) } }] })); } });
  await f.request('/api/ai/settings', { enabled: true, apiKey: AI_TEST_KEY });
  const noCatalog = await f.request('/api/plan/advise', AI_TEST_INPUT); assert.equal(noCatalog.status, 409); assert.equal((await noCatalog.json()).error, 'PLAN_CATALOG');
  seedGpuCatalog(f.app.store);
  const noConsent = await f.request('/api/plan/advise', { ...AI_TEST_INPUT, consent: false }); assert.equal(noConsent.status, 400); assert.equal(calls, 0);
  const result = await f.request('/api/plan/advise', AI_TEST_INPUT); assert.equal(result.status, 200); const data = await result.json();
  assert.equal(data.recommendation.model, 'RTX 4090'); assert.equal(data.understanding.evidence[0].verified, true);
  assert.equal(data.paidConsent, undefined); assert.equal(data.action, undefined); assert.equal(data.draft.gpuModel, 'RTX 4090');
  assert.equal(data.automaticExecution, false); assert.equal(f.app.store.tasks().length, 0); assert.equal(calls, 1);
});
test('HTTP模型鉴权失败不泄露Key，失败后仍可建立和暂停核心任务', async t => {
  const f = await localApp(t, { fetchImpl: async () => new Response('upstream key=' + AI_TEST_KEY, { status: 401 }) }); seedGpuCatalog(f.app.store);
  await f.request('/api/ai/settings', { enabled: true, apiKey: AI_TEST_KEY }); const failed = await f.request('/api/plan/advise', AI_TEST_INPUT);
  assert.equal(failed.status, 502); const error = await failed.json(); assert.equal(error.error, 'AI_AUTH'); assert.equal(JSON.stringify(error).includes(AI_TEST_KEY), false);
  const { task } = await (await f.request('/api/tasks', { provider: 'autodl', gpuModel: 'RTX 4090' })).json();
  assert.equal((await f.request('/api/tasks/' + task.id + '/pause', {})).status, 200);
});
test('HTTP分析等待期间核心接口可用，取消AI不会暂停或取消核心任务', async t => {
  let entered; const entry = new Promise(resolve => { entered = resolve; });
  const f = await localApp(t, { fetchImpl: async (_url, { signal }) => { entered(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(Error('aborted')), { once: true })); } });
  seedGpuCatalog(f.app.store); await f.request('/api/ai/settings', { enabled: true, apiKey: AI_TEST_KEY }); const pending = f.request('/api/plan/advise', AI_TEST_INPUT); await entry;
  const { task } = await (await f.request('/api/tasks', { provider: 'autodl', gpuModel: 'RTX 4090', mode: 'clone' })).json();
  assert.equal((await f.request('/api/state')).status, 200);
  assert.equal((await f.request('/api/ai/cancel', {})).status, 200); const cancelled = await pending;
  assert.equal(cancelled.status, 409); assert.equal((await cancelled.json()).error, 'AI_CANCELLED');
  assert.equal(f.app.store.get(task.id).state, 'queued');
});


test('所有任务均需先核验登录，不存在演练绕过入口', async t => {
  const f = await localApp(t);
  const live = { gpuModel: 'RTX 4090', provider: 'autodl', mode: 'clone', sourceId: 'synthetic-source', action: 'observe', maxGpuHourly: 3, maxTotalHourly: 4, maxStorageDaily: 5 };
  for (const state of ['not_open','unchecked','login_required','human_required','expired','unknown','error','closed','checking']) {
    f.app.adapters.autodl.sessionStatus = () => ({ state, browserOpen: true });
    const response = await f.request('/api/tasks', live);
    assert.equal(response.status, 409); assert.equal((await response.json()).error, 'LOGIN_CHECK_REQUIRED');
  }
  f.app.adapters.autodl.sessionStatus = () => ({ state: 'ready', browserOpen: false });
  assert.equal((await f.request('/api/tasks', live)).status, 409);
  assert.equal(f.app.store.tasks().length, 0);
  assert.equal((await f.request('/api/tasks', { provider: 'demo', gpuModel: 'RTX 4090' })).status, 400);
  assert.equal((await f.request('/api/tasks', { gpuModel: 'RTX 4090' })).status, 409);
  f.app.adapters.autodl.sessionStatus = () => ({ state: 'ready', browserOpen: true });
  assert.equal((await f.request('/api/tasks', live)).status, 201);
});
test('状态刷新只返回缓存会话，主动核验才访问适配器', async t => {
  const f = await localApp(t); let checks = 0;
  f.app.adapters.autodl.checkLogin = async () => { checks++; return { message: '合成只读核验', session: f.app.adapters.autodl.sessionStatus() }; };
  for (let i = 0; i < 3; i++) {
    const state = await (await f.request('/api/state')).json(); assert.equal(state.browser.session.state, 'ready');
  }
  assert.equal(checks, 0);
  const result = await f.request('/api/browser/check', {}); assert.equal(result.status, 200);
  assert.equal((await result.json()).session.state, 'ready'); assert.equal(checks, 1);
  assert.equal(f.app.store.tasks().length, 0);
});
test('登录检查沿用本地令牌保护，无令牌请求不触发适配器', async t => {
  const f = await localApp(t); let checks = 0;
  f.app.adapters.autodl.checkLogin = async () => { checks++; return {}; };
  const response = await fetch(f.base + '/api/browser/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(response.status, 403); assert.equal(checks, 0);
});
test('登录检查与任务页面操作互斥，重复点击不会并发操控浏览器', async t => {
  const f = await localApp(t); let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  f.app.adapters.autodl.checkLogin = async () => { entered(); await wait; return { message: '合成核验完成' }; };
  const pending = f.request('/api/browser/check', {}); await started;
  try {
    assert.equal(f.app.engine.busy, true);
    assert.equal((await f.request('/api/browser/check', {})).status, 409);
    assert.equal((await f.request('/api/browser/open', {})).status, 409);
  } finally { release(); }
  assert.equal((await pending).status, 200); assert.equal(f.app.engine.busy, false);
});
test('核验异常后释放互斥锁，接口可继续重试和建立真实任务', async t => {
  const f = await localApp(t);
  f.app.adapters.autodl.checkLogin = async () => { throw Error('synthetic check failure'); };
  assert.equal((await f.request('/api/browser/check', {})).status, 500); assert.equal(f.app.engine.busy, false);
  assert.equal((await f.request('/api/tasks', { provider: 'autodl', gpuModel: 'RTX 4090' })).status, 201);
});


test('HTTP 新建和克隆保存用户选择的型号及自定义型号，状态目录仅为临时合成夹具', async t => {
  const f=await localApp(t);
  const state=await (await f.request('/api/state')).json();
  // 不再下发内置预设；同步前没有型号目录。
  assert.equal(state.models,undefined);assert.equal(state.gpuCatalog,null);
  for (const mode of ['create','clone']) for (const gpuModel of ['L20','A100 80GB','ExampleGPU [Mk2] (48GB)']) {
    const response=await f.request('/api/tasks',{provider:'autodl',mode,gpuModel});
    assert.equal(response.status,201);
    const {task}=await response.json();assert.equal(task.config.gpuModel,gpuModel);assert.equal(task.config.mode,mode);
    const persisted=JSON.parse(fs.readFileSync(path.join(f.dir,'state.json'),'utf8'));
    assert.ok(persisted.tasks.some(item=>item.id===task.id&&item.config.gpuModel===gpuModel));
    assert.equal((await f.request('/api/tasks/'+task.id+'/cancel',{})).status,200);
  }
});
test('同步 AutoDL 型号：按地区保存并返回；读不到任何型号时保留上次目录；名称逐项校验', async t => {
  const f=await localApp(t);
  const response=await f.request('/api/autodl/gpus',{});assert.equal(response.status,200);
  const catalog=await response.json();
  assert.deepEqual(catalog.regions.map(row=>row.region),['北京B区','西北B区','重庆A区','内蒙B区','北京A区','佛山区']);
  assert.deepEqual(catalog.regions[0].models.map(row=>row.model),['RTX 4090','RTX 4090D','L20','A100','A100 80GB']);
  assert.deepEqual(catalog.regions[1].models[0],{model:'RTX 4090',available:0,total:16,disabled:false});
  const state=await (await f.request('/api/state')).json();assert.deepEqual(state.gpuCatalog,catalog);
  // 保存在本机状态文件中，重启后仍可选择。
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.dir,'state.json'),'utf8')).gpuCatalog,catalog);
  f.app.adapters.autodl.gpuCatalog=async regions=>({checkedAt:Date.now(),regions:regions.map(region=>({region,models:[],error:'合成读取失败'}))});
  const failed=await f.request('/api/autodl/gpus',{});assert.equal(failed.status,502);
  assert.match((await failed.json()).message,/北京B区（合成读取失败）.*上次同步的型号已保留/);
  assert.deepEqual((await (await f.request('/api/state')).json()).gpuCatalog,catalog);
  f.app.adapters.autodl.gpuCatalog=async()=>({checkedAt:Date.now(),regions:[
    {region:'北京B区',models:[{model:'RTX 5090',available:1,total:8},{model:'A\nB',available:1,total:1},{model:'X'.repeat(81)},{model:'+++'},{model:'rtx 5090',available:9,total:9}]},
    {region:'未知区',models:[{model:'H100',available:1,total:1}]},{region:'西北B区',models:[],missing:true}]});
  const filtered=await (await f.request('/api/autodl/gpus',{})).json();
  assert.deepEqual(filtered.regions,[{region:'北京B区',models:[{model:'RTX 5090',available:1,total:8,disabled:false}]},{region:'西北B区',models:[],missing:true}]);
});
test('同步 AutoDL 型号需要可用会话；页面忙时等待后返回忙碌，不打断当前一轮', async t => {
  const f=await localApp(t,{},{imageBusyWaitMs:50});
  f.app.adapters.autodl.sessionStatus=()=>({state:'login_required',browserOpen:true});
  assert.equal((await f.request('/api/autodl/gpus',{})).status,409);
  f.app.adapters.autodl.sessionStatus=()=>({state:'ready',browserOpen:true});
  f.app.engine.busy=true;
  try { assert.equal((await f.request('/api/autodl/gpus',{})).status,409); } finally { f.app.engine.busy=false; }
  assert.equal((await f.request('/api/autodl/gpus',{})).status,200);
});
test('快速扫描试读：校验地区、型号和卡数，需要可用会话，最多读 2 个地区 × 2 个型号', async t => {
  const f=await localApp(t,{},{imageBusyWaitMs:50}), calls=[];
  f.app.adapters.autodl.apiTrial=async input=>{calls.push(input);return {checkedAt:1,combos:[],verdict:{api:false}};};
  for (const body of [{regions:[],gpuModels:['RTX 4090'],gpuCount:1},{regions:['未知区'],gpuModels:['RTX 4090'],gpuCount:1},
    {regions:['北京B区'],gpuModels:[],gpuCount:1},{regions:['北京B区'],gpuModels:['RTX 4090'],gpuCount:9}])
    assert.equal((await f.request('/api/autodl/api-trial',body)).status,400,JSON.stringify(body));
  assert.equal(calls.length,0);
  const ok=await f.request('/api/autodl/api-trial',{regions:['北京B区','西北B区','重庆A区'],gpuModels:['RTX 4090','RTX 5090','L20'],gpuCount:'2'});
  assert.equal(ok.status,200);assert.deepEqual(await ok.json(),{checkedAt:1,combos:[],verdict:{api:false}});
  assert.deepEqual(calls,[{regions:['北京B区','西北B区'],gpuModels:['RTX 4090','RTX 5090'],gpuCount:2}]);
  f.app.adapters.autodl.sessionStatus=()=>({state:'login_required',browserOpen:true});
  assert.equal((await f.request('/api/autodl/api-trial',{regions:['北京B区'],gpuModels:['RTX 4090'],gpuCount:1})).status,409);
  assert.equal(calls.length,1);
});
test('HTTP 缺少或填写无效型号时不会创建默认 4090 任务', async t => {
  const f=await localApp(t);
  for (const gpuModel of [undefined,'','__custom__','A100\n80GB','A'.repeat(81)]) {
    const response=await f.request('/api/tasks',{provider:'autodl',gpuModel});
    assert.equal(response.status,400);assert.equal((await response.json()).error,'CONFIG');
  }
  assert.equal(f.app.store.tasks().length,0);
});
test('真实任务型号按别名去重，但不同型号的新建任务可以独立配置（内存会话）', async t => {
  const f=await localApp(t);
  const live={provider:'autodl',action:'observe',maxGpuHourly:3,maxTotalHourly:4,maxStorageDaily:5,
    imagePath:['PyTorch','2.1.0','3.10(ubuntu22.04)','12.1']};
  assert.equal((await f.request('/api/tasks',{...live,gpuModel:'RTX 4090'})).status,201);
  const duplicate=await f.request('/api/tasks',{...live,gpuModel:'rtx4090'});
  assert.equal(duplicate.status,409);assert.equal((await duplicate.json()).error,'DUPLICATE');
  assert.equal((await f.request('/api/tasks',{...live,gpuModel:'L20'})).status,201);
  assert.equal(f.app.store.tasks().length,2);assert.equal(f.app.engine.busy,false);
});
test('同一源实例不能通过更换型号重复建立未结束克隆任务（内存会话）', async t => {
  const f=await localApp(t);
  const live={provider:'autodl',action:'observe',mode:'clone',sourceId:'synthetic-source',
    maxGpuHourly:3,maxTotalHourly:4,maxStorageDaily:5};
  assert.equal((await f.request('/api/tasks',{...live,gpuModel:'A100'})).status,201);
  const duplicate=await f.request('/api/tasks',{...live,gpuModel:'L20'});
  assert.equal(duplicate.status,409);assert.equal((await duplicate.json()).error,'DUPLICATE');
  assert.equal(f.app.store.tasks().length,1);
});

test('HTTP拒绝旧演练入口、跨端口、转发及非对象正文，未访问云端',async t=>{
  const f=await localApp(t);let calls=0;f.app.adapters.autodl.probe=async()=>{calls++;throw Error('禁止监测');};
  const rejected=await f.request('/api/tasks',{provider:'demo',gpuModel:'RTX 4090'});assert.equal(rejected.status,400);assert.match((await rejected.json()).message,/仅支持真实/);
  for(const headers of [{Host:'localhost:1234'},{Forwarded:'for=192.0.2.1'},{'Sec-Fetch-Site':'cross-site'},{Origin:'http://127.0.0.1:1234'}]) {
    const response=await new Promise((resolve,reject)=>{
      http.get(f.base+'/',{headers},res=>{let body='';res.setEncoding('utf8');res.on('data',part=>body+=part);res.on('end',()=>resolve({status:res.statusCode,body}));res.on('error',reject);}).on('error',reject);
    });
    assert.equal(response.status,403,JSON.stringify(headers));assert.equal(response.body.includes(f.app.token),false);
  }
  for(const data of [null,[],42,'synthetic']){const response=await fetch(f.base+'/api/tasks',{method:'POST',headers:{'X-Local-Token':f.app.token,'Content-Type':'application/json'},body:JSON.stringify(data)});assert.equal(response.status,400);assert.equal((await response.json()).error,'JSON');}
  assert.equal(f.app.store.tasks().length,0);assert.equal(calls,0);
});

test('官方镜像接口要求本地令牌和已核验会话，逐级返回当前分支，不创建任务',async t=>{
  const f=await localApp(t),route='/api/autodl/images';
  assert.equal((await fetch(f.base+route,{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'})).status,403);
  const root=await f.request(route,{prefix:[]});assert.equal(root.status,200);assert.deepEqual((await root.json()).options.map(option=>option.label),['PyTorch','Miniconda']);
  const leaf=await f.request(route,{prefix:['PyTorch','2.1.0','3.10(ubuntu22.04)']});assert.equal(leaf.status,200);assert.deepEqual((await leaf.json()).options.map(option=>option.label),['12.1']);
  assert.equal((await f.request(route,{prefix:['a','b','c','d']})).status,400);assert.equal((await f.request(route,{prefix:null})).status,400);
  // 读取镜像时引擎正在一轮检查：等它结束再读；一直忙则在等待上限后返回忙碌。
  f.app.engine.busy=true;const waiting=f.request(route,{prefix:[]});setTimeout(()=>{f.app.engine.busy=false;},150);
  assert.equal((await waiting).status,200);
  const strict=await localApp(t,{},{imageBusyWaitMs:50});strict.app.engine.busy=true;
  try{assert.equal((await strict.request(route,{prefix:[]})).status,409);}finally{strict.app.engine.busy=false;}
  f.app.adapters.autodl.sessionStatus=()=>({state:'expired',browserOpen:true});
  assert.equal((await f.request(route,{prefix:[]})).status,409);assert.equal(f.app.engine.busy,false);assert.equal(f.app.store.tasks().length,0);
});


test('失败旧任务返回明确冲突原因，未选择替换时保持原记录',async t=>{
  const f=await localApp(t),{task}=await(await f.request('/api/tasks',{cuda:'13.0',imagePath:['PyTorch','2.1.0','3.10(ubuntu22.04)','13.0']})).json();
  const old=f.app.store.get(task.id);f.app.store.patch(old,{state:'attention',lastError:'镜像 13.0 已失效 token=synthetic-private https://private.example.test'});
  const r=await f.request('/api/tasks',{}),data=await r.json();
  assert.equal(r.status,409);assert.equal(data.error,'DUPLICATE');assert.equal(data.conflict.id,old.id);assert.equal(data.conflict.cuda,'13.0');assert.equal(data.conflict.replaceable,true);
  assert.match(data.conflict.lastError,/镜像 13.0/);assert.equal(JSON.stringify(data).includes('synthetic-private'),false);assert.equal(JSON.stringify(data).includes('private.example.test'),false);
  assert.equal(f.app.store.tasks().length,1);assert.equal(old.state,'attention');
});
test('显式重建保留旧配置日志，新任务使用当前参数且一次落盘',async t=>{
  const f=await localApp(t),{task}=await(await f.request('/api/tasks',{})).json();const old=f.app.store.get(task.id);
  f.app.store.patch(old,{state:'attention',lastError:'镜像需重新选择'});const oldConfig=structuredClone(old.config),oldLogs=structuredClone(old.logs);
  const r=await f.request('/api/tasks',{replaceTaskId:old.id,pollSeconds:1,extraDiskGB:50,name:'修正后的配置'});assert.equal(r.status,201);const next=(await r.json()).task;
  assert.equal(old.state,'cancelled');assert.equal(old.replacedBy,next.id);assert.deepEqual(old.config,oldConfig);assert.deepEqual(old.logs.slice(0,-1),oldLogs);
  assert.equal(next.replacesTaskId,old.id);assert.equal(next.config.pollSeconds,1);assert.equal(next.config.extraDiskGB,50);assert.equal(next.operation,null);
  const saved=JSON.parse(fs.readFileSync(path.join(f.dir,'state.json'),'utf8'));assert.equal(saved.tasks.length,2);assert.equal(saved.tasks.find(x=>x.id===old.id).replacedBy,next.id);
  assert.equal((await f.request('/api/tasks/'+old.id+'/resume',{})).status,409);assert.equal(old.state,'cancelled');
});
test('活动任务或已有提交的任务不能被重建，停止也不能绕过防重复租用',async t=>{
  const f=await localApp(t),{task}=await(await f.request('/api/tasks',{})).json(),old=f.app.store.get(task.id);
  let r=await f.request('/api/tasks',{replaceTaskId:old.id});assert.equal(r.status,409);assert.equal((await r.json()).conflict.replaceable,false);
  const operation={stage:'click_started',at:1234};
  for(const state of ['attention','paused','cancelled','expired','found','reconciling']){
    f.app.store.patch(old,{state,operation});
    for(const data of [{},{replaceTaskId:old.id}]){
      r=await f.request('/api/tasks',data);assert.equal(r.status,409);const conflict=(await r.json()).conflict;assert.equal(conflict.hasOperation,true);assert.equal(conflict.replaceable,false);
      assert.equal(old.state,state);assert.deepEqual(old.operation,operation);assert.equal(f.app.store.tasks().length,1);
    }
  }
});
test('确认已停止的 5090 目标已释放后，同源 4090 可入队且先校验源实例', async t => {
  const f = await localApp(t), oldInput = { mode: 'clone', gpuModel: 'RTX 5090' };
  const original = await f.request('/api/tasks', oldInput);
  assert.equal(original.status, 201);
  const old = f.app.store.get((await original.json()).task.id);
  const instanceId = 'synthetic-released-5090', now = Date.now();
  const operation = { stage: 'accepted', at: now, receipt: { instanceId, acceptedAt: now } };
  f.app.store.patch(old, { operation, state: 'verifying' });
  const action = '/api/tasks/' + old.id;
  assert.equal((await f.request(action + '/cancel', {})).status, 200);
  const oldLogs = structuredClone(old.logs);
  const nextInput = { mode: 'clone', gpuModel: 'RTX 4090', action: 'execute', paidConsent: true };
  const pendingCount = async () => (await (await f.request('/api/server/status')).json()).pendingSubmissions;
  const duplicate = await f.request('/api/tasks', nextInput);
  assert.equal(duplicate.status, 409);
  const { conflict } = await duplicate.json();
  assert.equal(conflict.id, old.id);
  assert.equal(conflict.gpuModel, 'RTX 5090');
  assert.equal(conflict.targetInstanceId, instanceId);
  assert.equal(conflict.replaceable, false);
  assert.equal(await pendingCount(), 1);

  const endpoint = action + '/confirm-clone-release';
  for (const data of [{ confirmed: true, instanceId: old.config.sourceId }, { confirmed: false, instanceId }]) {
    const rejected = await f.request(endpoint, data);
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error, 'CONFIRM');
    assert.equal(old.cloneRelease, undefined);
    assert.equal((await f.request('/api/tasks', nextInput)).status, 409);
  }
  const confirmations = await Promise.all([1, 2].map(() => f.request(endpoint, { confirmed: true, instanceId })));
  for (const confirmed of confirmations) {
    assert.equal(confirmed.status, 200);
    assert.deepEqual((await confirmed.json()).task.cloneRelease, old.cloneRelease);
  }
  assert.equal(f.app.store.tasks().length, 1);
  assert.equal(await pendingCount(), 0);
  const restored = new Store(f.dir, { secretProtector: testSecretProtector() }).get(old.id);
  assert.equal(restored.state, 'cancelled');
  assert.deepEqual(restored.operation, operation);
  assert.equal(restored.cloneRelease.instanceId, instanceId);
  assert.ok(Number.isFinite(restored.cloneRelease.confirmedAt));
  assert.deepEqual(restored.logs.slice(0, -1), oldLogs);
  assert.match(restored.logs.at(-1).message, /已确认目标实例 synthetic-released-5090/);
  assert.equal(blocksTask(restored, normalizeConfig(configInput(nextInput))), false);

  const autodl = f.app.adapters.autodl, readInstances = autodl.instances;
  autodl.instances = async () => [];
  const invalidSource = await f.request('/api/tasks', nextInput);
  assert.equal(invalidSource.status, 409);
  assert.equal((await invalidSource.json()).error, 'SOURCE_UNAVAILABLE');
  autodl.instances = readInstances;
  const next = await f.request('/api/tasks', nextInput);
  assert.equal(next.status, 201);
  const { task } = await next.json();
  assert.equal(task.config.sourceId, old.config.sourceId);
  assert.equal(task.config.gpuModel, 'RTX 4090');
  assert.equal(task.state, 'queued');
  assert.equal(task.operation, null);
});
test('已停止的新建 4090 已绑定目标实例：确认已核对后同型号新任务可入队，回执和停止状态保留', async t => {
  const f = await localApp(t), input = {};
  const original = await f.request('/api/tasks', input);
  assert.equal(original.status, 201);
  const old = f.app.store.get((await original.json()).task.id);
  const instanceId = 'synthetic-kept-4090', now = Date.now();
  const operation = { stage: 'accepted', at: now, receipt: { instanceId, acceptedAt: now } };
  f.app.store.patch(old, { operation, state: 'verifying' });
  const action = '/api/tasks/' + old.id;
  assert.equal((await f.request(action + '/cancel', {})).status, 200);
  const pendingCount = async () => (await (await f.request('/api/server/status')).json()).pendingSubmissions;
  const nextInput = { action: 'execute', paidConsent: true };
  const duplicate = await f.request('/api/tasks', nextInput);
  assert.equal(duplicate.status, 409);
  const { conflict } = await duplicate.json();
  assert.equal(conflict.id, old.id); assert.equal(conflict.state, 'cancelled'); assert.equal(conflict.mode, 'create');
  assert.equal(conflict.targetInstanceId, instanceId); assert.equal(conflict.replaceable, false);
  assert.equal(await pendingCount(), 1);
  const endpoint = action + '/confirm-target-check';
  for (const data of [{ confirmed: true, instanceId: 'synthetic-other' }, { confirmed: false, instanceId }]) {
    const rejected = await f.request(endpoint, data);
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error, 'CONFIRM');
    assert.equal(old.targetCheck, undefined);
    assert.equal((await f.request('/api/tasks', nextInput)).status, 409);
  }
  assert.equal((await f.request(action + '/confirm-clone-release', { confirmed: true, instanceId })).status, 409);
  const confirmations = await Promise.all([1, 2].map(() => f.request(endpoint, { confirmed: true, instanceId })));
  for (const confirmed of confirmations) {
    assert.equal(confirmed.status, 200);
    assert.deepEqual((await confirmed.json()).task.targetCheck, old.targetCheck);
  }
  assert.equal(await pendingCount(), 0);
  const restored = new Store(f.dir, { secretProtector: testSecretProtector() }).get(old.id);
  assert.equal(restored.state, 'cancelled');
  assert.deepEqual(restored.operation, operation);
  assert.equal(restored.targetCheck.instanceId, instanceId);
  assert.ok(Number.isFinite(restored.targetCheck.confirmedAt));
  assert.match(restored.logs.at(-1).message, /核对目标实例 synthetic-kept-4090/);
  assert.equal(blocksTask(restored, normalizeConfig(configInput(nextInput))), false);
  const next = await f.request('/api/tasks', nextInput);
  assert.equal(next.status, 201);
  const { task } = await next.json();
  assert.equal(task.config.mode, 'create'); assert.equal(task.config.gpuModel, 'RTX 4090');
  assert.equal(task.state, 'queued'); assert.equal(task.operation, null);
  assert.equal(f.app.store.tasks().length, 2);
});
test('无提交但已有目标结果的旧任务不能被替换；已完成任务允许主动新建下一份资源',async t=>{
  const f=await localApp(t),{task}=await(await f.request('/api/tasks',{})).json(),old=f.app.store.get(task.id);
  f.app.store.patch(old,{state:'attention',result:{id:'synthetic-target'}});
  let r=await f.request('/api/tasks',{replaceTaskId:old.id});assert.equal(r.status,409);assert.equal((await r.json()).conflict.replaceable,false);
  f.app.store.patch(old,{state:'completed',operation:{stage:'accepted',receipt:{instanceId:'synthetic-target'}}});
  r=await f.request('/api/tasks',{});assert.equal(r.status,201);assert.equal(old.state,'completed');
});
test('新配置无效、费用未授权或克隆源消失时不停止旧任务',async t=>{
  const f=await localApp(t),{task}=await(await f.request('/api/tasks',{mode:'clone'})).json(),old=f.app.store.get(task.id);f.app.store.patch(old,{state:'attention'});
  for(const data of [{mode:'clone',pollSeconds:0},{mode:'clone',action:'execute',paidConsent:false},{gpuModel:'L20'},{replaceTaskId:true}]){
    const r=await f.request('/api/tasks',{replaceTaskId:old.id,...data});assert.ok(r.status>=400);assert.equal(old.state,'attention');assert.equal(old.replacedBy,undefined);
  }
  f.app.adapters.autodl.instances=async()=>[];
  const r=await f.request('/api/tasks',{mode:'clone',replaceTaskId:old.id});assert.ok(r.status>=400);assert.equal(old.state,'attention');assert.equal(f.app.store.tasks().length,1);
});
test('校验期间旧任务恢复运行会拒绝重建，不取消恢复后的任务',async t=>{
  const f=await localApp(t),{task}=await(await f.request('/api/tasks',{mode:'clone'})).json(),old=f.app.store.get(task.id);f.app.store.patch(old,{state:'attention'});
  let entered,release;const started=new Promise(r=>entered=r),hold=new Promise(r=>release=r),original=f.app.adapters.autodl.instances;
  f.app.adapters.autodl.instances=async(...args)=>{entered();await hold;return original(...args);};
  const pending=f.request('/api/tasks',{mode:'clone',replaceTaskId:old.id});await started;
  try{assert.equal((await f.request('/api/tasks/'+old.id+'/resume',{})).status,200);}finally{release();}
  const r=await pending;assert.equal(r.status,409);assert.equal((await r.json()).conflict.replaceable,false);assert.equal(old.state,'watching');assert.equal(f.app.store.tasks().length,1);
});
test('并发重建仅产生一份新任务，过期旧任务不能恢复成重复监测',async t=>{
  const f=await localApp(t),{task}=await(await f.request('/api/tasks',{})).json(),old=f.app.store.get(task.id);f.app.store.patch(old,{state:'paused'});
  const responses=await Promise.all([f.request('/api/tasks',{replaceTaskId:old.id}),f.request('/api/tasks',{replaceTaskId:old.id})]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[201,409]);assert.equal(f.app.store.tasks().length,2);
  const newer=f.app.store.tasks()[0];f.app.store.patch(old,{state:'expired'});
  const r=await f.request('/api/tasks/'+old.id+'/resume',{});assert.equal(r.status,409);assert.equal((await r.json()).conflict.id,newer.id);assert.equal(old.state,'expired');
});
// 后台版本提示与正常停止：只用临时目录和合成适配器，onStop 为替身，不结束测试进程。
async function serverApp(t, options) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'autodl-http-isolated-'));
  const autodl=Object.assign(new SyntheticAdapter(),{sessionStatus:()=>({state:'ready',browserOpen:true})});
  const app=createApplication({runtimeDir:dir,adapters:{autodl},startEngine:false,...options});
  t.after(async()=>{await app.close();const resolved=path.resolve(dir);if(!resolved.startsWith(path.resolve(os.tmpdir())+path.sep)||!path.basename(resolved).startsWith('autodl-http-isolated-'))throw Error('invalid test cleanup target');fs.rmSync(resolved,{recursive:true,force:true});});
  await listenForFetch(app.server);
  const base=`http://127.0.0.1:${app.server.address().port}`;
  const request=(url,data,token=app.token)=>fetch(base+url,{method:data===undefined?'GET':'POST',headers:{'X-Local-Token':token,...(data===undefined?{}:{'Content-Type':'application/json'})},...(data===undefined?{}:{body:JSON.stringify(data)})});
  return {app,dir,request};
}
test('状态接口报告后台启动后磁盘代码是否已变化',async t=>{
  let code='synthetic-code-a';const originalNow=Date.now;let now=originalNow();Date.now=()=>now;
  try{
    const f=await serverApp(t,{fingerprint:()=>code});
    let state=await (await f.request('/api/state')).json();assert.equal(state.server.codeChanged,false);assert.equal(state.server.canStop,false);assert.ok(state.server.startedAt>0);
    code='synthetic-code-b';state=await (await f.request('/api/state')).json();assert.equal(state.server.codeChanged,false,'5秒内沿用上次结果');
    now+=5001;state=await (await f.request('/api/state')).json();assert.equal(state.server.codeChanged,true);
  }finally{Date.now=originalNow;}
});
test('正常停止接口需要本地令牌与明确确认，确认后才调用停止回调',async t=>{
  let stops=0;const f=await serverApp(t,{onStop:()=>{stops++;}});
  assert.equal((await f.request('/api/server/stop',{confirm:true},'invalid')).status,403);
  assert.equal((await f.request('/api/server/stop',{})).status,400);assert.equal(stops,0);
  const response=await f.request('/api/server/stop',{confirm:true});assert.equal(response.status,202);assert.equal(response.headers.get('connection'),'close');
  await new Promise(resolve=>setImmediate(resolve));assert.equal(stops,1);
  assert.equal((await (await f.request('/api/state')).json()).server.canStop,true);
  const plain=await serverApp(t,{});assert.equal((await plain.request('/api/server/stop',{confirm:true})).status,409);
});
test('HTTP重新核对需要明确确认与可用会话；空列表仍阻挡同型号任务',async t=>{
  const f=await localApp(t);const old=f.app.store.create(normalizeConfig(configInput({gpuModel:'RTX 4090'})));
  f.app.store.patch(old,{state:'cancelled',operation:{id:'synthetic-op',stage:'click_started',at:Date.now()-130000,baselineIds:['synthetic-existing']}});
  assert.equal((await f.request('/api/tasks',configInput({gpuModel:'RTX 4090'}))).status,409);
  assert.equal((await f.request(`/api/tasks/${old.id}/recheck`,{})).status,400);assert.ok(old.operation);
  const response=await f.request(`/api/tasks/${old.id}/recheck`,{confirmed:true});assert.equal(response.status,200);
  const body=await response.json();assert.equal(body.result.cleared,false);assert.equal(old.operation.stage,'click_started');
  assert.equal((await f.request('/api/tasks',configInput({gpuModel:'RTX 4090'}))).status,409);
});
test('HTTP 解除提交记录（Issue #3）：需要明确确认、对应的提交记录；列表有新实例时先列出，解除后可新建同型号任务并沿用拒绝证据',async t=>{
  const f=await localApp(t);const old=f.app.store.create(normalizeConfig(configInput({gpuModel:'RTX 4090'})));
  f.app.store.patch(old,{state:'cancelled',operation:{id:'synthetic-op',stage:'click_started',at:Date.now()-130000,baselineIds:['synthetic-existing'],noAutoBind:true}});
  assert.equal((await f.request('/api/tasks',configInput({gpuModel:'RTX 4090'}))).status,409);
  const endpoint=`/api/tasks/${old.id}/release-submission`;
  assert.equal((await f.request(endpoint,{operationId:'synthetic-op'})).status,400);
  assert.equal((await f.request(endpoint,{confirmed:true,operationId:'synthetic-other'})).status,409);
  assert.equal(old.operation.id,'synthetic-op');
  f.app.adapters.autodl.extraInstances=[{id:'synthetic-unknown1',region:'北京B区',gpuModel:'RTX 4090',gpuCount:1}];
  let body=await (await f.request(endpoint,{confirmed:true,operationId:'synthetic-op'})).json();
  assert.equal(body.result.released,false);assert.equal(body.result.extra[0].matchesTask,true);assert.equal(old.operation.id,'synthetic-op');
  body=await (await f.request(endpoint,{confirmed:true,operationId:'synthetic-op',knownIds:['synthetic-unknown1']})).json();
  assert.equal(body.result.released,true);assert.equal(body.task.operation,null);assert.equal(body.task.state,'cancelled');
  const created=await f.request('/api/tasks',configInput({gpuModel:'RTX 4090'}));assert.equal(created.status,201);
  const {task}=await created.json();assert.deepEqual(task.submitRejections.map(r=>r.operationId),['synthetic-op']);
  assert.equal((await f.request(endpoint,{confirmed:true,operationId:'synthetic-op'})).status,400);
});
test('再次启动时识别已在运行的后台：当前、代码已更新、旧版本与无响应，提示中不含令牌',async t=>{
  let code='synthetic-code-a';const originalNow=Date.now;let now=originalNow();Date.now=()=>now;let stops=0;
  try{
    const f=await serverApp(t,{fingerprint:()=>code,onStop:()=>{stops++;}});f.app.store.create(normalizeConfig(configInput({gpuModel:'RTX 4090'})));
    const port=f.app.server.address().port,lockPath=path.join(f.dir,'server.lock');
    const current=await inspectRunningBackend(port);assert.equal(current.kind,'current');assert.equal(current.active,1);
    const currentText=describeRunningBackend(current,{pid:process.pid,port,lockPath});assert.ok(currentText.includes('PID '+process.pid));assert.match(currentText,/关闭网页不会停止后台/);assert.match(currentText,/当前代码/);assert.equal(currentText.includes(f.app.token),false);
    code='synthetic-code-b';now+=5001;
    const outdated=await inspectRunningBackend(port);assert.equal(outdated.kind,'outdated');assert.equal(outdated.canStop,true);
    const outdatedText=describeRunningBackend(outdated,{pid:process.pid,port,lockPath});assert.match(outdatedText,/任务 1 个，尚未核对完成的提交 0 笔/);assert.equal(outdatedText.includes(f.app.token),false);
    assert.equal((await outdated.stop()).status,202);await new Promise(resolve=>setImmediate(resolve));assert.equal(stops,1);
  }finally{Date.now=originalNow;}
  const legacyFetch=async url=>url.endsWith('/api/server/status')?new Response('',{status:404}):new Response('<meta name="local-token" content="abc123">');
  const legacy=await inspectRunningBackend(8787,{fetchImpl:legacyFetch});assert.deepEqual(legacy,{kind:'legacy'});
  const legacyText=describeRunningBackend(legacy,{pid:20524,port:8787});assert.match(legacyText,/无法证明进程归属/);assert.match(legacyText,/Ctrl\+C/);
  const down=await inspectRunningBackend(8787,{fetchImpl:async()=>{throw Error('synthetic refused');}});assert.equal(down.kind,'unreachable');
  assert.match(describeRunningBackend(down,{pid:7,port:8787}),/无法确认端口/);
});
test('重启检查计入已暂停和已停止的待核对提交，忽略未点击意图和完成记录', async t => {
  const f = await serverApp(t, {});
  const config = normalizeConfig(configInput());
  for (const [state, stage] of [['paused', 'click_started'], ['cancelled', 'accepted'], ['submitting', 'intent'], ['completed', 'accepted']]) {
    const task = f.app.store.create(config);
    f.app.store.patch(task, { state, operation: { stage, at: Date.now() } });
  }
  const port = f.app.server.address().port;
  const info = await inspectRunningBackend(port);
  assert.equal(info.active, 1);
  assert.equal(info.pendingSubmissions, 2);
  assert.match(describeRunningBackend({ ...info, kind: 'outdated' }, { pid: process.pid, port, lockPath: path.join(f.dir, 'server.lock') }), /任务 1 个，尚未核对完成的提交 2 笔/);
});
test('重启时停止旧后台：先发完回复再停止，真实关闭后释放运行锁',async t=>{
  let code='synthetic-code-a';const originalNow=Date.now;let now=originalNow();Date.now=()=>now;
  try{
    const f=await serverApp(t,{fingerprint:()=>code,onStop:()=>{void f.app.close();}});
    const port=f.app.server.address().port,lockPath=path.join(f.dir,'server.lock');
    code='synthetic-code-b';now+=5001;
    const info=await inspectRunningBackend(port);assert.equal(info.kind,'outdated');
    const logs=[];
    assert.equal(await stopRunningBackend(info,{pid:process.pid,port,lockPath,waitSeconds:20,log:m=>logs.push(m),warn:m=>logs.push(m)}),true);
    assert.match(logs[0],/任务 0 个，尚未核对完成的提交 0 笔/);assert.match(logs[1],/已请求旧后台正常停止/);assert.equal(logs.length,2);assert.equal(fs.existsSync(lockPath),false);
  }finally{Date.now=originalNow;}
});
test('停止旧后台：回复丢失时重新核对进程和启动时间，身份变化时不再发请求',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'autodl-stop-isolated-'));
  const lockPath=path.join(dir,'server.lock');fs.writeFileSync(lockPath,'4242');
  const runtimeId=createHash('sha256').update(fs.realpathSync.native(dir)).digest('hex');
  t.after(()=>{fs.unlinkSync(lockPath);fs.rmdirSync(dir);});
  const run=async({replies,releaseAt=Infinity,changedAfterLoss=false,downAfterLoss=false,pid=4242,waitSeconds=40})=>{
    const logs=[],warns=[];let sends=0,checks=0;
    const fetchImpl=async (url,{method}={})=>{
      if(method==='POST'){
        const reply=replies[Math.min(sends++,replies.length-1)];
        if(reply==='lost')throw Object.assign(new TypeError('fetch failed'),{cause:{code:'UND_ERR_SOCKET'}});
        return new Response('{}',{status:reply});
      }
      if(sends&&downAfterLoss)throw Error('synthetic unavailable');
      if(url.endsWith('/api/server/status'))return Response.json({pid,runtimeId,startedAt:sends&&changedAfterLoss?2:1,canStop:true});
      return new Response('<meta name="local-token" content="abc123">');
    };
    const ok=await stopRunningBackend({pid:4242,runtimeId,startedAt:1},{pid:4242,port:8787,lockPath,waitSeconds,sleep:async()=>{},
      released:()=>++checks>=releaseAt,fetchImpl,log:m=>logs.push(m),warn:m=>warns.push(m)});
    return {ok,logs,warns,sends};
  };
  let r=await run({replies:[202],releaseAt:3});
  assert.equal(r.ok,true);assert.equal(r.sends,1);assert.match(r.logs[1],/已请求旧后台正常停止/);
  r=await run({replies:[403]});assert.equal(r.ok,false);assert.equal(r.sends,1);assert.match(r.warns[0],/HTTP 403/);
  r=await run({replies:['lost'],releaseAt:2});assert.equal(r.ok,true);assert.equal(r.sends,1);assert.match(r.logs[1],/UND_ERR_SOCKET/);
  r=await run({replies:['lost',202],releaseAt:9});assert.equal(r.ok,true);assert.equal(r.sends,2);assert.match(r.logs[3],/重新发送停止请求并收到确认/);
  r=await run({replies:['lost'],downAfterLoss:true});assert.equal(r.ok,false);assert.equal(r.sends,1);
  r=await run({replies:['lost'],changedAfterLoss:true});assert.equal(r.ok,false);assert.equal(r.sends,1);assert.match(r.warns[0],/后台进程已变化/);
  r=await run({replies:[202],pid:1212});assert.equal(r.ok,false);assert.equal(r.sends,0);
});
test('停止前核对运行目录，即使对应的锁记录了同一个 PID 也不能跨目录停止', async t => {
  let stops = 0;
  const a = await serverApp(t, { onStop: () => { stops++; } });
  const b = await serverApp(t, { onStop: () => { stops++; } });
  const port = a.app.server.address().port;
  const lockPath = path.join(b.dir, 'server.lock');
  const info = await inspectRunningBackend(port);
  assert.equal(info.pid, process.pid);
  assert.equal(fs.readFileSync(lockPath, 'utf8'), String(process.pid));
  assert.notEqual(info.runtimeId, (await inspectRunningBackend(b.app.server.address().port)).runtimeId);
  assert.match(describeRunningBackend(info, { pid: process.pid, port, lockPath }), /无法确认端口/);
  const warnings = [];
  assert.equal(await stopRunningBackend(info, { pid: process.pid, port, lockPath, warn: msg => warnings.push(msg) }), false);
  assert.match(warnings[0], /无法确认运行锁/);
  assert.equal(stops, 0);
});
test('运行锁释放判断：文件不在、换了进程或记录的进程已退出都算释放；本进程持有时不算',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'autodl-http-isolated-'));
  t.after(()=>{const resolved=path.resolve(dir);if(!resolved.startsWith(path.resolve(os.tmpdir())+path.sep)||!path.basename(resolved).startsWith('autodl-http-isolated-'))throw Error('invalid test cleanup target');fs.rmSync(resolved,{recursive:true,force:true});});
  const lockPath=path.join(dir,'server.lock');
  assert.equal(lockReleased(lockPath,process.pid),true);
  fs.writeFileSync(lockPath,String(process.pid));assert.equal(lockReleased(lockPath,process.pid),false);
  assert.equal(lockReleased(lockPath,process.pid+1),true);
  const exited=spawnSync(process.execPath,['-e','0']).pid;fs.writeFileSync(lockPath,String(exited));
  assert.equal(lockReleased(lockPath,exited),true);
});
// ---- 环境与选卡规划接口：合成目录与合成镜像菜单，不连接平台、不调用真实模型 ----
const PLAN_TEXT = 'pip install torch==2.1.0+cu121\nVicuna-7B requires around 14GB of GPU memory. Vicuna-13B requires around 28GB of GPU memory.';
test('规划接口需要本地令牌；只用规则时不调用模型、不创建任务，返回约束、型号结论与草稿',async t=>{
  let calls=0;const f=await localApp(t,{fetchImpl:async()=>{calls++;throw Error('不应调用');}});seedGpuCatalog(f.app.store);
  assert.equal((await fetch(f.base+'/api/plan',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({projectText:PLAN_TEXT})})).status,403);
  assert.equal((await f.request('/api/plan',{})).status,400);
  const r=await f.request('/api/plan',{projectText:PLAN_TEXT});assert.equal(r.status,200);const plan=await r.json();
  assert.equal(plan.model,undefined);assert.equal(calls,0);assert.equal(f.app.store.tasks().length,0);assert.equal(plan.automaticExecution,false);
  assert.ok(plan.constraints.some(row=>row.key==='vramGB'&&row.ambiguous));
  // 资料中有 14GB 与 28GB 两个显存数字：按最大的 28GB 判断，24GB 的卡不满足；满足的卡中 L20 空闲最多
  assert.equal(plan.vramNeed.basis,'max');assert.equal(plan.vramNeed.gb,28);assert.match(plan.notices[0],/最大的 28GB/);
  assert.equal(plan.draft.gpuModel,'L20');assert.deepEqual(plan.draft.regions,['北京B区','重庆A区']);assert.equal(plan.draft.imageHint.cuda,'==12.1');
  assert.equal(plan.gpus.find(g=>g.model==='RTX 4090').status,'excluded');
  const unknown=await (await f.request('/api/plan',{projectText:'pip install torch==2.1.0+cu121'})).json();
  assert.equal(unknown.draft,null);assert.match(unknown.notices[0],/没有读出显存要求/);assert.ok(unknown.gpus.every(g=>g.status!=='ok'));
  const sized=await (await f.request('/api/plan',{request:'部署27b模型',projectText:''})).json();
  assert.equal(sized.vramNeed.gb,65);assert.equal(sized.gpus.find(g=>g.model==='A100 80GB').status,'ok');assert.equal(sized.gpus.find(g=>g.model==='L20').status,'excluded');
  // 旧版“让 AI 补充”的参数已移除：规则估算从不调用模型
  const legacy=await (await f.request('/api/plan',{projectText:PLAN_TEXT,useModel:true,consent:true})).json();
  assert.equal(legacy.model,undefined);assert.ok(legacy.gpus.length>0);assert.equal(calls,0);
});
test('AI 选卡接口：模型追问时返回问题；回答后给出结论，程序按知识库把显存不够的型号改为不满足',async t=>{
  const replies=[{status:'need_info',questions:[{question:'你要跑哪个大小的模型？',options:['7B','13B']}],summary:'资料里有两个模型'},
    {status:'ok',summary:'13B 推理约需 28GB',understanding:{model:'Vicuna-13B',paramsB:13,task:'infer',precision:'FP16',vramGB:28,vramBasis:'stated',evidence:[{field:'vramGB',quote:'Vicuna-13B requires around 28GB of GPU memory.'}]},
      gpus:[{model:'RTX 4090',verdict:'ok',reason:'模型误判'},{model:'L20',verdict:'ok',reason:'48GB'},{model:'A100 80GB',verdict:'ok',reason:'80GB'}],recommendation:{model:'RTX 4090',why:'便宜'}}];
  const sent=[];const f=await localApp(t,{fetchImpl:async(url,options)=>{assert.equal(url,'https://api.deepseek.com/chat/completions');assert.equal(options.headers.Authorization,'Bearer '+AI_TEST_KEY);
    sent.push(JSON.parse(options.body));return new Response(JSON.stringify({choices:[{message:{content:JSON.stringify(replies[sent.length-1])},finish_reason:'stop'}]}));}});seedGpuCatalog(f.app.store);
  await f.request('/api/ai/settings',{enabled:true,apiKey:AI_TEST_KEY});
  const ask=await (await f.request('/api/plan/advise',{projectText:PLAN_TEXT,consent:true})).json();
  assert.equal(ask.status,'need_info');assert.deepEqual(ask.questions[0].options,['7B','13B']);
  const plan=await (await f.request('/api/plan/advise',{projectText:PLAN_TEXT,consent:true,round:1,answers:[{question:'你要跑哪个大小的模型？',answer:'13B'}]})).json();
  assert.match(sent[1].messages[1].content,/问：你要跑哪个大小的模型？\n答：13B/);
  const status=Object.fromEntries(plan.gpus.map(g=>[g.model,g.verdict]));
  assert.equal(status['RTX 4090'],'excluded');assert.equal(status['L20'],'ok');assert.equal(status['A100'],'check');
  assert.equal(plan.recommendation.model,'L20');assert.equal(plan.recommendation.by,'program');assert.equal(f.app.store.tasks().length,0);
});
test('规划镜像接口只读官方菜单并逐级选择，会话不可用时拒绝',async t=>{
  const f=await localApp(t);
  const r=await f.request('/api/plan/image',{hint:{framework:'PyTorch',torch:'==2.1.0',cuda:'==12.1',minCuda:'11.3'}});assert.equal(r.status,200);
  const body=await r.json();assert.deepEqual(body.path,['PyTorch','2.1.0','3.10(ubuntu22.04)','12.1']);assert.equal(body.complete,true);assert.equal(body.levels.length,4);
  const stuck=await (await f.request('/api/plan/image',{hint:{framework:'PyTorch',torch:'==2.1.0',minTorch:'2.7'}})).json();
  assert.equal(stuck.complete,false);assert.match(stuck.levels[1].reason,/Miniconda/);
  assert.equal((await f.request('/api/plan/image',{hint:{torch:'rm -rf'}})).status,400);
  f.app.adapters.autodl.sessionStatus=()=>({state:'expired',browserOpen:true});
  assert.equal((await f.request('/api/plan/image',{hint:{}})).status,409);assert.equal(f.app.store.tasks().length,0);
});
test('控制台响应带 Cross-Origin-Opener-Policy；接管失效运行锁时锁文件已被别的进程改写就退出',async t=>{
  const f=await localApp(t);const home=await fetch(f.base);assert.equal(home.headers.get('cross-origin-opener-policy'),'same-origin');await home.text();
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'autodl-lock-isolated-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const lockPath=path.join(dir,'server.lock');fs.writeFileSync(lockPath,'999999');
  const original=fs.readFileSync;let reads=0;
  fs.readFileSync=function(p,...rest){if(String(p)===lockPath&&++reads===2)return '424242';return original.call(this,p,...rest);};
  try{assert.throws(()=>createApplication({runtimeDir:dir,startEngine:false}),/运行锁归属已变/);}finally{fs.readFileSync=original;}
  assert.equal(original(lockPath,'utf8'),'999999');
});

test('接管旧锁的进程中断后可再次接管，多名启动者中仍只有一名取得主锁', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-http-isolated-'));
  const isolatedRoot = path.resolve(os.tmpdir()) + path.sep;
  t.after(() => {
    const resolved = path.resolve(dir);
    if (!resolved.startsWith(isolatedRoot) || !path.basename(resolved).startsWith('autodl-http-isolated-'))
      throw Error('invalid test cleanup target');
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const lockPath = path.join(dir, 'server.lock');
  const exited = spawnSync(process.execPath, ['-e', '0']).pid;
  fs.writeFileSync(lockPath, String(exited));
  fs.writeFileSync(lockPath + '.takeover', String(exited));
  fs.writeFileSync(lockPath + '.takeover.1', String(exited));
  const rename = fs.renameSync;
  let competingAttempts = 0;
  const fake = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === lockPath) {
      competingAttempts++;
      assert.throws(() => createApplication({ runtimeDir: dir, startEngine: false }), /正在接管运行锁/);
    }
    return rename(from, to);
  });
  const app = createApplication({ runtimeDir: dir, startEngine: false });
  fake.mock.restore();
  try {
    assert.equal(competingAttempts, 1);
    assert.equal(fs.readFileSync(lockPath, 'utf8'), String(process.pid));
    assert.deepEqual(fs.readdirSync(dir), ['server.lock']);
    assert.throws(() => createApplication({ runtimeDir: dir, startEngine: false }), /已有服务/);
  } finally { await app.close(); }
});

test('后台初始化在读取状态后失败时，下次启动不被自己留下的锁阻塞', async t => {
  const f = await localApp(t);
  const task = f.app.store.create(normalizeConfig(configInput()));
  f.app.store.patch(task, { state: 'submitting', operation: { stage: 'click_started', at: Date.now() } });
  await f.app.close();
  const lockPath = path.join(f.dir, 'server.lock');
  assert.throws(() => createApplication({ runtimeDir: f.dir, startEngine: false, fingerprint() { throw Error('synthetic startup failure'); } }), /startup failure/);
  assert.equal(fs.existsSync(lockPath), false);
  const next = createApplication({ runtimeDir: f.dir, startEngine: false });
  try { assert.equal(next.store.get(task.id).operation.stage, 'click_started'); }
  finally { await next.close(); }
});

test('型号目录保存失败时，内存和磁盘都保留上次目录', async t => {
  const f = await localApp(t);
  const { store, adapters } = f.app;
  seedGpuCatalog(store);
  const previous = store.data.gpuCatalog, disk = fs.readFileSync(store.file, 'utf8');
  adapters.autodl.gpuCatalog = async () => ({ ...previous, checkedAt: previous.checkedAt + 1 });
  const save = t.mock.method(store, 'save', () => { throw Error('synthetic storage failure'); });
  try {
    const sync = await f.request('/api/autodl/gpus', {});
    assert.equal(sync.status, 500);
    assert.match((await sync.json()).message, /storage failure/);
    assert.equal(store.data.gpuCatalog, previous);
    assert.equal(fs.readFileSync(store.file, 'utf8'), disk);
  } finally { save.mock.restore(); }
});

test('站内通知已读保存失败时，保留原来的已读与未读状态', async t => {
  const f = await localApp(t);
  const { store } = f.app;
  const task = store.create(normalizeConfig(configInput()));
  store.enqueueNotification(task, 'attention', '合成未读消息');
  const save = t.mock.method(store, 'save', () => { throw Error('synthetic storage failure'); });
  try {
    assert.equal((await f.request('/api/notifications/read', {})).status, 500);
    assert.equal(store.data.notifications[0].read, false);
  } finally { save.mock.restore(); }
});

test('首选镜像分支缺少兼容 CUDA 时，遍历其他符合条件的官方分支', async t => {
  const f = await localApp(t);
  const menus = new Map([
    ['', ['PyTorch']],
    ['PyTorch', ['2.8.0', '2.7.0']],
    ['PyTorch/2.8.0', ['3.12(ubuntu22.04)', '3.11(ubuntu22.04)']],
    ['PyTorch/2.8.0/3.12(ubuntu22.04)', ['12.6']],
    ['PyTorch/2.8.0/3.11(ubuntu22.04)', ['12.4']],
    ['PyTorch/2.7.0', ['3.11(ubuntu22.04)']],
    ['PyTorch/2.7.0/3.11(ubuntu22.04)', ['12.8']],
  ]);
  const reads = [];
  f.app.adapters.autodl.imageOptions = async prefix => {
    const key = prefix.join('/'); reads.push(key);
    return { options: menus.get(key).map(label => ({ label, disabled: false })), checkedAt: 123 };
  };
  const response = await f.request('/api/plan/image', { hint: { framework: 'PyTorch', torch: '>=2.7', minCuda: '12.8' } });
  assert.equal(response.status, 200);
  const plan = await response.json();
  assert.equal(plan.complete, true);
  assert.deepEqual(plan.path, ['PyTorch', '2.7.0', '3.11(ubuntu22.04)', '12.8']);
  assert.deepEqual(reads, [...menus.keys()]);
  assert.deepEqual(plan.levels.map(level => level.label), plan.path);
  assert.equal(f.app.store.tasks().length, 0);
});

test('GPU 单价按首选地区先同步，分区落盘，部分失败保留旧价和时间，重启仍可读取', async t => {
  const f = await localApp(t);
  const endpoint = '/api/pricing/unit-prices';
  const preferred = { preferredRegions: ['西北B区'] };
  const firstAt = 1767000000000;
  const makesPrice = (region, checkedAt, unit) => ({ region, checkedAt, models: [{ model: 'RTX 4090', min: unit, max: unit }] });
  const { autodl } = f.app.adapters;
  autodl.gpuUnitPrices = async (regions, { runStep, onRegion }) => {
    assert.deepEqual(regions, ['西北B区', ...REGIONS.filter(region => region !== '西北B区')]);
    for (const region of regions) {
      const row = await runStep(() => {
        assert.equal(f.app.engine.busy, true);
        return makesPrice(region, firstAt, 2);
      });
      assert.equal(f.app.engine.busy, false);
      onRegion(row);
    }
  };
  assert.equal((await f.request(endpoint, preferred)).status, 200);
  const firstDone = gate(), finish = gate();
  autodl.gpuUnitPrices = async (regions, { runStep, onRegion }) => {
    onRegion(await runStep(() => makesPrice(regions[0], firstAt + 1000, 2.5)));
    firstDone.resolve();
    await finish.promise;
    for (const region of regions.slice(1)) onRegion(await runStep(() => ({ region, error: '合成地区暂不可读' })));
  };
  const refreshing = f.request(endpoint, preferred);
  let refreshed;
  try {
    await Promise.race([firstDone.promise, refreshing.then(() => assert.fail('同步在报告进度前已经结束'))]);
    const during = await (await f.request('/api/state')).json();
    assert.deepEqual(during.gpuPriceSync, { done: 1, total: REGIONS.length, region: '北京B区' });
    assert.equal(during.gpuUnitPrices.regions.find(row => row.region === '西北B区').models[0].min, 2.5);
    const duplicate = await f.request(endpoint, preferred);
    assert.equal(duplicate.status, 409);
    assert.equal((await duplicate.json()).error, 'BUSY');
  } finally {
    finish.resolve();
    refreshed = await refreshing;
  }
  const data = await refreshed.json();
  assert.equal(refreshed.status, 200, JSON.stringify(data));
  assert.deepEqual(data.updated, ['西北B区']);
  assert.equal(data.failed.length, REGIONS.length - 1);
  assert.ok(data.elapsedMs >= 0);
  assert.equal(data.cache.regions.find(row => row.region === '北京B区').checkedAt, firstAt);
  assert.equal(data.cache.regions.find(row => row.region === '北京B区').models[0].min, 2);
  assert.equal((await (await f.request('/api/state')).json()).gpuPriceSync, null);
  await f.app.close();
  const reopened = createApplication({ runtimeDir: f.dir, adapters: { autodl }, startEngine: false, secretProtector: testSecretProtector() });
  try {
    await listenForFetch(reopened.server);
    const base = `http://127.0.0.1:${reopened.server.address().port}`;
    const snapshot = await (await fetch(base + '/api/state', { headers: { 'X-Local-Token': reopened.token } })).json();
    assert.deepEqual(snapshot.gpuUnitPrices, data.cache);
    assert.equal(snapshot.gpuPriceSync, null);
  } finally {
    await reopened.close();
  }
});

test('只有列表单价的缓存不能通过余额预检，缓存同步遵守本地令牌和登录检查', async t => {
  const f = await localApp(t);
  const endpoint = '/api/pricing/unit-prices';
  const { autodl } = f.app.adapters;
  const ready = autodl.sessionStatus;
  let called = 0;
  autodl.gpuUnitPrices = async (regions, { runStep, onRegion }) => {
    called++;
    onRegion(await runStep(() => ({ region: regions[0], checkedAt: Date.now(), models: [{ model: 'RTX 4090', min: 1, max: 2 }] })));
  };
  assert.equal((await fetch(f.base + endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);
  assert.equal((await f.request(endpoint, { preferredRegions: ['合成未知地区'] })).status, 400);
  autodl.sessionStatus = () => ({ state: 'expired', browserOpen: true });
  const unavailable = await f.request(endpoint, {});
  assert.equal((await unavailable.json()).error, 'LOGIN_CHECK_REQUIRED');
  assert.equal(called, 0);
  autodl.sessionStatus = ready;
  assert.equal((await f.request(endpoint, {})).status, 200);
  const preflight = await f.request('/api/wallet/preflight', configInput({ pricePolicy: 'official' }));
  assert.equal(preflight.status, 409);
  assert.equal((await preflight.json()).error, 'PRICE_REQUIRED');
});

test('GPU 单价同步发现会话切换后结束，先前完成的地区仍然可用', async t => {
  const f = await localApp(t);
  const { autodl } = f.app.adapters;
  let readySince = 1;
  autodl.sessionStatus = () => ({ state: 'ready', browserOpen: true, readySince });
  autodl.gpuUnitPrices = async (regions, { runStep, onRegion }) => {
    onRegion(await runStep(() => ({ region: regions[0], checkedAt: Date.now(), models: [{ model: 'RTX 4090', min: 1, max: 2 }] })));
    readySince++;
    await runStep(() => assert.fail('会话切换后不应读取下一地区'));
  };
  const response = await f.request('/api/pricing/unit-prices', { preferredRegions: ['重庆A区'] });
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.deepEqual(data.updated, ['重庆A区']);
  assert.deepEqual(data.failed, []);
  assert.match(data.interrupted, /会话已切换/);
  assert.deepEqual(data.cache.regions.map(row => row.region), ['重庆A区']);
  assert.equal(f.app.engine.busy, false);
});
