import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AiAssistant, normalizeAiSettings, redactAiText } from '../src/ai.mjs';
import { Store } from '../src/store.mjs';
import { testSecretProtector } from './fixtures/secret-protector.mjs';
import { SYNTHETIC_GPU_CATALOG } from './fixtures/gpu-catalog.mjs';
import { fixture, gate } from './helpers.mjs';

// 模型均为内存替身（fetchImpl），不连接 DeepSeek。
const SECRET = 'sk-synthetic-only-not-a-real-key-123456';
const CATALOG = SYNTHETIC_GPU_CATALOG;
const INPUT = { request: '推理 Qwen2.5-7B', projectText: 'pip install torch==2.1.0+cu121', gpuCount: 1, consent: true };
const ADVICE = { status: 'ok', summary: '7B 推理，24GB 的卡即可',
  understanding: { model: 'Qwen2.5-7B', paramsB: 7, task: 'infer', precision: 'BF16', framework: 'PyTorch', torch: '==2.1.0', cuda: '12.1', features: [], gpuCountNeeded: 1, vramGB: 17, vramBasis: 'estimated',
    vramNote: '7B × 2 × 1.2', evidence: [{ field: 'torch', quote: 'torch==2.1.0+cu121' }] },
  gpus: [{ model: 'RTX 4090', verdict: 'ok', reason: '24GB 够用' }], recommendation: { model: 'RTX 4090', why: '可用且有空闲' }, assumptions: [], warnings: [] };
function response(result = ADVICE, extra = {}) {
  return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 }, ...extra }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}
function setup(t, options = {}) {
  const secretProtector = testSecretProtector();
  const f = fixture(t, {}, { secretProtector });
  const ai = new AiAssistant(f.store, options);
  t.after(() => ai.close());
  return Object.assign(f, { ai, secretProtector });
}
function enable(ai, input = {}) { return ai.saveSettings({ enabled: true, apiKey: SECRET, ...input }); }
const advise = (ai, input = INPUT) => ai.advise(input, CATALOG);

test('AI默认关闭且无Key，不请求模型，新建和克隆仍完成并产生完成通知', async t => {
  for (const mode of ['create', 'clone']) {
    const f = fixture(t, { mode }); let calls = 0;
    const ai = new AiAssistant(f.store, { fetchImpl: async () => { calls++; throw Error('不应调用'); } });
    assert.equal(ai.publicState().enabled, false); assert.equal(ai.publicState().hasKey, false);
    await assert.rejects(advise(ai), { code: 'AI_DISABLED' });
    await f.engine.tick(); await f.due(80000);
    assert.equal(f.task.state, 'completed'); assert.equal(f.submissions, 1);
    assert.equal(f.store.data.notifications.some(n => n.event === 'completed'), true); assert.equal(calls, 0); ai.close();
  }
});
test('保存AI配置不会调用模型，Key默认仅保存在内存，公共状态和文件无Key', t => {
  let calls = 0; const f = setup(t, { fetchImpl: async () => { calls++; } }); enable(f.ai);
  assert.equal(f.ai.publicState().ready, true); assert.equal(calls, 0);
  assert.equal(JSON.stringify(f.ai.publicState()).includes(SECRET), false);
  assert.equal(JSON.stringify(f.store.publicState()).includes(SECRET), false);
  assert.equal(fs.readFileSync(f.store.file, 'utf8').includes(SECRET), false);
  const restarted = new AiAssistant(new Store(f.dir, { secretProtector: f.secretProtector })); assert.equal(restarted.publicState().ready, false);
  assert.equal(restarted.publicState().enabled, true); restarted.close();
});
test('用户选择记住Key后可重启恢复，取消记住移除磁盘Key且当前运行仍可使用', t => {
  const f = setup(t); enable(f.ai, { rememberKey: true });
  assert.equal(fs.readFileSync(f.store.file, 'utf8').includes(SECRET), false);
  const restored = new AiAssistant(new Store(f.dir, { secretProtector: f.secretProtector })); assert.equal(restored.publicState().ready, true); restored.close();
  assert.equal(JSON.stringify(f.store.publicState()).includes(SECRET), false);
  f.ai.saveSettings({ rememberKey: false }); assert.equal(f.ai.publicState().ready, true);
  assert.equal(fs.readFileSync(f.store.file, 'utf8').includes(SECRET), false);
});
test('清除Key同时停用，不能从本机配置重启恢复', t => {
  const f = setup(t); enable(f.ai, { rememberKey: true }); f.ai.clearKey();
  assert.equal(f.ai.publicState().ready, false); assert.equal(f.ai.publicState().hasKey, false);
  assert.equal(fs.readFileSync(f.store.file, 'utf8').includes(SECRET), false);
  const restored = new AiAssistant(new Store(f.dir, { secretProtector: f.secretProtector })); assert.equal(restored.publicState().hasKey, false); restored.close();
});
test('拒绝自定义地址并保留原有 DeepSeek 配置', t => {
  const f = setup(t); enable(f.ai, { rememberKey: true });
  const original = f.ai.publicState(), saved = fs.readFileSync(f.store.file, 'utf8');
  assert.throws(() => f.ai.saveSettings({ baseUrl: 'https://another.example.test/v1', apiKey: SECRET }), { code: 'AI_CONFIG' });
  assert.deepEqual(f.ai.publicState(), original);
  assert.equal(f.ai.publicState().ready, true);
  assert.equal(fs.readFileSync(f.store.file, 'utf8'), saved);
  for (const provider of ['dashscope', 'custom', 'ollama']) assert.throws(() => normalizeAiSettings({ provider }), { code: 'AI_CONFIG' });
});
test('模型连接拒绝不安全URL和无效范围，完整chat/completions地址会规范化', () => {
  for (const baseUrl of ['http://api.deepseek.com', 'https://u:p@api.deepseek.com', 'https://api.deepseek.com?key=secret', 'https://api.deepseek.com/#secret', 'https://api.deepseek.com/other', 'https://api.deepseek.com.example.test'])
    assert.throws(() => normalizeAiSettings({ baseUrl }), { code: 'AI_CONFIG' });
  for (const input of [{ timeoutSeconds: 1 }, { timeoutSeconds: 181 }, { maxTokens: 9000 }, { model: 'invalid model' }])
    assert.throws(() => normalizeAiSettings(input));
  assert.equal(normalizeAiSettings({ baseUrl: 'https://api.deepseek.com/v1/chat/completions/' }).baseUrl, 'https://api.deepseek.com');
  assert.equal(normalizeAiSettings({}).model, 'deepseek-flash');
});
test('AI 选卡：未同意外发、资料为空或型号目录未同步时均不请求模型', async t => {
  let calls = 0; const f = setup(t, { fetchImpl: async () => { calls++; return response(); } }); enable(f.ai);
  await assert.rejects(advise(f.ai, { ...INPUT, consent: false }), { code: 'AI_CONSENT' });
  await assert.rejects(advise(f.ai, { request: '', projectText: '', consent: true }), { code: 'AI_INPUT' });
  await assert.rejects(advise(f.ai, { ...INPUT, gpuCount: 13 }), { code: 'AI_INPUT' });
  await assert.rejects(f.ai.advise(INPUT, null), { code: 'PLAN_CATALOG' });
  await assert.rejects(f.ai.advise(INPUT, { checkedAt: 1, regions: [{ region: '北京B区', models: [] }] }), { code: 'PLAN_CATALOG' });
  assert.equal(calls, 0);
});
test('AI 选卡请求 DeepSeek：服务端 Key、非流式、关闭思考、JSON 输出、拒绝重定向，提示词含知识库与型号目录', async t => {
  let call;
  const f = setup(t, { fetchImpl: async (url, options) => { call = { url, options }; return response(); } }); enable(f.ai);
  f.store.data.settings.wechatToken = 'synthetic-autodl-private-token';
  const before = JSON.stringify(f.task), out = await advise(f.ai);
  assert.equal(call.url, 'https://api.deepseek.com/chat/completions');
  assert.equal(call.options.headers.Authorization, 'Bearer ' + SECRET); assert.equal(call.options.redirect, 'error');
  const sent = JSON.parse(call.options.body);
  assert.equal(sent.model, 'deepseek-flash'); assert.equal(sent.stream, false); assert.equal(sent.thinking.type, 'disabled');
  assert.equal(sent.response_format.type, 'json_object'); assert.match(sent.messages[0].content, /json/);
  const user = sent.messages[1].content;
  assert.match(user, /GPU 知识库/); assert.match(user, /Blackwell（sm_120） CUDA ≥ 12\.8、PyTorch ≥ 2\.7/);
  assert.match(user, /RTX 4090｜Ada sm_89｜单卡 24GB｜北京B区 2\/8/); assert.match(user, /A100｜Ampere sm_80｜单卡显存未知/);
  assert.match(user, /torch==2\.1\.0\+cu121/); assert.match(user, /是否允许追问】允许/);
  for (const secret of [SECRET, 'synthetic-autodl-private-token', f.task.id]) assert.equal(call.options.body.includes(secret), false);
  assert.equal(JSON.stringify(f.task), before); assert.equal(f.store.tasks().length, 1);
  assert.equal(out.meta.usage.total_tokens, 200); assert.equal(out.meta.automaticExecution, false);
});
test('直接粘贴的需求和资料在发送前也隐藏带前缀的凭据和 YAML 多行值', async t => {
  let payload;
  const f = setup(t, { fetchImpl: async (_url, options) => { payload = options.body; return response(ADVICE); } });
  enable(f.ai);
  await advise(f.ai, { ...INPUT, request: '部署推理服务\nDB_PASSWORD=synthetic-request-password',
    projectText: 'CUDA>=12.8\nAPP_TOKEN: |-\n  synthetic-project-token\nAWS_SECRET_ACCESS_KEY=synthetic-project-access' });
  assert.match(payload, /CUDA>=12\.8/);
  assert.doesNotMatch(payload, /synthetic-(?:request-password|project-token|project-access)/);
});
test('资料与需求先脱敏再发给模型，结果不回显 Key', async t => {
  let payload; const f = setup(t, { fetchImpl: async (_url, options) => { payload = options.body; return response({ ...ADVICE, summary: '不要传播 ' + SECRET }); } }); enable(f.ai);
  const out = await advise(f.ai, { ...INPUT, projectText: 'api_key=' + SECRET + '\nAuthorization: Bearer abc123456789\npassword=hidden-pass\ntorch==2.1.0' });
  for (const secret of [SECRET, 'abc123456789', 'hidden-pass']) assert.equal(payload.includes(secret), false);
  assert.equal(JSON.stringify(out).includes(SECRET), false); assert.match(redactAiText('cookie=private-cookie'), /已隐藏/);
  const redacted = redactAiText('{"api_key":"quoted-private-key","password":"quoted-private-pass","cookie":"first=one; second=two"}\nCookie: session=header-private-session; token=header-private-token');
  for (const value of ['quoted-private-key', 'quoted-private-pass', 'first=one', 'second=two', 'header-private-session', 'header-private-token']) assert.equal(redacted.includes(value), false);
});
test('模型返回空内容、非 JSON、截断或工具调用时报错，不自动重试，也不改动任务', async t => {
  let calls = 0; const f = setup(t, { fetchImpl: async () => { calls++; return new Response('x'.repeat(262145)); } }); enable(f.ai);
  await assert.rejects(advise(f.ai), { code: 'AI_RESULT' }); assert.equal(calls, 1);
  for (const [content, pattern] of [['   ', /空内容/], ['我已经创建实例', /JSON/]]) {
    f.ai.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
    await assert.rejects(advise(f.ai), e => e.code === 'AI_RESULT' && pattern.test(e.message));
  }
  f.ai.fetch = async () => response(ADVICE, { choices: [{ finish_reason: 'length', message: { content: '{' } }] });
  await assert.rejects(advise(f.ai), { code: 'AI_TRUNCATED' });
  f.ai.fetch = async () => response(ADVICE, { choices: [{ message: { content: JSON.stringify(ADVICE), tool_calls: [{}] } }] });
  await assert.rejects(advise(f.ai), { code: 'AI_RESULT' });
  f.ai.fetch = async () => new Response('null', { status: 200 }); await assert.rejects(advise(f.ai), { code: 'AI_RESULT' });
  assert.equal(f.task.state, 'watching'); assert.equal(f.task.operation, null);
});
test('JSON 前有思考或说明文字、或包在代码块里时仍能读取', async t => {
  const content = '<think>先看显存</think>\n结果如下：\n\x60\x60\x60json\n' + JSON.stringify(ADVICE) + '\n\x60\x60\x60';
  const f = setup(t, { fetchImpl: async () => response(undefined, { choices: [{ message: { content }, finish_reason: 'stop' }] }) }); enable(f.ai);
  assert.equal((await advise(f.ai)).recommendation.model, 'RTX 4090');
});
test('鉴权失败、限流与网络异常只影响AI，不泄露上游错误或自动重试', async t => {
  const f = setup(t); enable(f.ai);
  for (const [status, code] of [[401, 'AI_AUTH'], [403, 'AI_AUTH'], [404, 'AI_ENDPOINT'], [429, 'AI_RATE_LIMIT'], [500, 'AI_UPSTREAM']]) {
    let calls = 0; f.ai.fetch = async () => { calls++; return new Response(SECRET, { status }); };
    await assert.rejects(advise(f.ai), error => error.code === code && !error.message.includes(SECRET)); assert.equal(calls, 1);
  }
  f.ai.fetch = async () => { throw new Error('socket error with ' + SECRET); };
  await assert.rejects(advise(f.ai), error => error.code === 'AI_NETWORK' && !error.message.includes(SECRET));
  await f.engine.tick(); await f.due(40000); assert.equal(f.task.state, 'completed');
});
test('上游错误给出可操作的说明：余额不足、欠费、免费额度用完、模型不支持关闭思考；不泄露 Key、不自动重试', async t => {
  const f = setup(t); enable(f.ai);
  const body = (code, message) => JSON.stringify({ error: { code, message: message + ' ' + SECRET } });
  for (const [status, text, code] of [[402, body('invalid_request_error', 'Insufficient Balance'), 'AI_BALANCE'], [400, body('Arrearage', 'Access denied, please make sure your account is in good standing.'), 'AI_BALANCE'],
    [403, body('AllocationQuota.FreeTierOnly', 'The free tier of the model has been exhausted.'), 'AI_QUOTA'], [400, body('InvalidParameter', 'The model does not support thinking'), 'AI_MODEL'],
    [400, body('InvalidParameter', 'Range of max_tokens should be [1, 8192]'), 'AI_UPSTREAM']]) {
    let calls = 0; f.ai.fetch = async () => { calls++; return new Response(text, { status }); };
    await assert.rejects(advise(f.ai), error => error.code === code && !error.message.includes(SECRET) && /服务商返回/.test(error.message)); assert.equal(calls, 1);
  }
});
test('模型长请求期间核心引擎仍完成，重复分析被拒绝，取消只影响AI', async t => {
  const entered = gate();
  const f = setup(t, { fetchImpl: async (_url, { signal }) => { entered.resolve(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); } });
  enable(f.ai); const pending = advise(f.ai); const rejected = assert.rejects(pending, { code: 'AI_CANCELLED' }); await entered.promise;
  await assert.rejects(advise(f.ai), { code: 'AI_BUSY' });
  await f.engine.tick(); await f.due(40000); assert.equal(f.task.state, 'completed'); assert.equal(f.submissions, 1);
  f.ai.cancel(); await rejected; assert.equal(f.ai.publicState().busy, false);
});
test('超时终止请求且释放忙状态，不使用真实等待或调用', async t => {
  let expire; let cleared = false;
  const f = setup(t, { setTimer: callback => { expire = callback; return 'fake-timer'; }, clearTimer: id => { cleared = id === 'fake-timer'; },
    fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })) });
  enable(f.ai); const pending = advise(f.ai); const rejected = assert.rejects(pending, { code: 'AI_TIMEOUT' }); expire(); await rejected;
  assert.equal(cleared, true); assert.equal(f.ai.publicState().busy, false);
});
test('修改连接取消旧分析，旧模型结果不能作为当前连接的分析返回', async t => {
  const entered = gate();
  const f = setup(t, { fetchImpl: async (_url, { signal }) => { entered.resolve(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); } });
  enable(f.ai); const pending = advise(f.ai); const rejected = assert.rejects(pending, { code: 'AI_CANCELLED' }); await entered.promise;
  f.ai.clearKey(); await rejected; assert.equal(f.ai.publicState().enabled, false);
});
test('AI配置损坏仅停用AI，不使已有核心任务状态无法加载；旧版的百炼、自定义接口与本机模型配置都停用', t => {
  for (const settings of [{ provider: 'removed-provider', apiKey: SECRET }, { enabled: true, provider: 'dashscope', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
    { enabled: true, provider: 'ollama', baseUrl: 'http://127.0.0.1:11434', model: 'qwen3:4b' },
    { enabled: true, provider: 'deepseek', baseUrl: 'https://another.example.test/v1', rememberKey: true, apiKey: SECRET }]) {
    const f = fixture(t); f.store.data.aiSettings = settings; f.store.save();
    const loaded = new Store(f.dir, { secretProtector: f.secretProtector }); const ai = new AiAssistant(loaded);
    assert.equal(loaded.tasks().length, 1); assert.equal(ai.publicState().enabled, false); assert.equal(ai.publicState().provider, 'deepseek'); assert.match(ai.publicState().notice, /无效/);
    assert.equal(ai.publicState().hasKey, false);
    assert.throws(() => ai.saveSettings({ enabled: true }), { code: 'AI_KEY' });
    ai.close();
  }
});
