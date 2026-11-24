import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeConfig } from '../src/config.mjs';
import { imageRefKey, describeImage, normalizeCustomImageRequest } from '../src/images.mjs';
import { pricingKey } from '../src/pricing.mjs';
import { verifyQuote } from '../src/matching.mjs';
import { parsePrivateImageRow, privateImageCuda, communityVersionCuda, parseCommunityVersion, checkPrivateImage, summarizePrivateImages, IMAGE_SOURCE_RADIOS, COMMUNITY_OPEN_TEXT } from '../src/adapters/autodl-images.mjs';
import { configInput } from './fixtures/config.mjs';
import { instanceRow } from './fixtures/instance-row.mjs';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { AppError } from '../src/errors.mjs';
import { fakeCheckbox, fakeLabels } from './fixtures/fake-checkbox.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApplication } from '../src/server.mjs';
import { SyntheticAdapter } from './fixtures/synthetic-adapter.mjs';
import { syntheticImageOptions } from './fixtures/images.mjs';
import { testSecretProtector } from './fixtures/secret-protector.mjs';

// 我的镜像、社区镜像：全部为合成配置与合成表格行，不访问 AutoDL、不租卡。
const PRIVATE = { name: '合成训练环境', id: 'image-synthetic01' };
const COMMUNITY = { name: 'synthetic/yolo-demo', version: 'v1.2' };
const create = input => normalizeConfig(configInput({ mode: 'create', imagePath: undefined, ...input }));
const privateRow = (fields = {}) => instanceRow({ 镜像UUID: PRIVATE.id, 镜像名称: PRIVATE.name, 大小: '12.30GB', 状态: '就绪', 共享信息: '私有镜像', 来源: 'AutoDL',
  缓存地区: '北京区', 原基础镜像信息: 'PyTorch 2.1.0\nPython 3.10\nCUDA 12.1', 创建时间: '2026-11-01 10:00:00', 操作: '编辑共享', ...fields });

test('新建默认仍是官方基础镜像，旧任务与克隆不受镜像来源字段影响', () => {
  const official = normalizeConfig(configInput({ mode: 'create' }));
  assert.equal(official.imageSource, 'official'); assert.equal(official.imageRef, null); assert.equal(official.imagePath.length, 4);
  const clone = normalizeConfig(configInput({ mode: 'clone', imageSource: 'private', imageRef: PRIVATE, cuda: '12.1' }));
  assert.equal(clone.imageSource, null); assert.equal(clone.imageRef, null); assert.deepEqual(clone.imagePath, []); assert.equal(clone.cuda, '');
  assert.equal(describeImage(official), 'PyTorch / 2.1.0 / 3.10(ubuntu22.04) / 12.1'); assert.equal(describeImage(clone), '继承源实例系统盘');
});
test('我的镜像、社区镜像必须有完整身份和明确 CUDA，不套用官方默认值', () => {
  const mine = create({ imageSource: 'private', imageRef: { ...PRIVATE, extra: 'x' }, cuda: '12.1' });
  assert.deepEqual(mine.imageRef, PRIVATE); assert.deepEqual(mine.imagePath, []); assert.equal(mine.cuda, '12.1');
  const shared = create({ imageSource: 'community', imageRef: COMMUNITY, cuda: '11.8' });
  assert.deepEqual(shared.imageRef, COMMUNITY); assert.equal(describeImage(shared), '社区镜像 synthetic/yolo-demo:v1.2');
  assert.equal(describeImage(mine), '我的镜像 合成训练环境（UUID image-synthetic01）');
  for (const [input, pattern] of [
    [{ imageSource: 'private', imageRef: PRIVATE }, /CUDA 未确认/],
    [{ imageSource: 'private', imageRef: PRIVATE, cuda: 'CUDA 12.1' }, /CUDA 未确认/],
    [{ imageSource: 'private', imageRef: { name: PRIVATE.name }, cuda: '12.1' }, /UUID/],
    [{ imageSource: 'private', imageRef: { name: PRIVATE.name, id: 'bad id' }, cuda: '12.1' }, /UUID/],
    [{ imageSource: 'private', imageRef: { name: ' 有空格 ', id: PRIVATE.id }, cuda: '12.1' }, /UUID/],
    [{ imageSource: 'community', imageRef: { name: 'a:b', version: 'v1' }, cuda: '12.1' }, /具体版本/],
    [{ imageSource: 'community', imageRef: { name: COMMUNITY.name, version: '1.2' }, cuda: '12.1' }, /具体版本/],
    [{ imageSource: 'community', cuda: '12.1' }, /选择镜像/],
    [{ imageSource: 'other', imageRef: PRIVATE, cuda: '12.1' }, /镜像来源无效/],
  ]) assert.throws(() => create(input), pattern, JSON.stringify(input));
  // 架构约束同样适用：Blackwell 配 CUDA 12.1 的镜像在建任务时就拒绝。
  assert.throws(() => create({ gpuModel: 'RTX 5090', imageSource: 'private', imageRef: PRIVATE, cuda: '12.1' }), /Blackwell/);
});
test('报价缓存与报价核验都绑定镜像来源、身份和 CUDA', () => {
  const mine = create({ imageSource: 'private', imageRef: PRIVATE, cuda: '12.1' });
  const renamed = create({ imageSource: 'private', imageRef: { ...PRIVATE, id: 'image-synthetic02' }, cuda: '12.1' });
  const shared = create({ imageSource: 'community', imageRef: COMMUNITY, cuda: '12.1' });
  const official = normalizeConfig(configInput({ mode: 'create' }));
  assert.equal(new Set([mine, renamed, shared, official].map(pricingKey)).size, 4);
  const host = { id: 'synthetic-host', number: '922机', region: '北京B区', gpuModel: 'RTX 4090', available: 2, driver: '570.1', maxCuda: '12.8', price: 1.98, expandableGB: 500 };
  const quote = { host, gpuCount: 1, hourly: 1.98, storageDaily: 0, extraDiskGB: 0, imageVerified: true, imageKey: imageRefKey('private', PRIVATE, '12.1') };
  assert.deepEqual(verifyQuote(quote, mine, null), []);
  for (const imageKey of [undefined, imageRefKey('private', { ...PRIVATE, id: 'image-synthetic02' }, '12.1'), imageRefKey('private', PRIVATE, '11.8'), imageRefKey('community', COMMUNITY, '12.1')])
    assert.ok(verifyQuote({ ...quote, imageKey }, mine, null).includes('报价镜像与任务不一致'), String(imageKey));
  assert.deepEqual(verifyQuote({ ...quote, imageKey: imageRefKey('community', COMMUNITY, '12.1') }, shared, null), []);
});
test('镜像读取请求只接受两种来源；社区镜像名称不含版本', () => {
  assert.deepEqual(normalizeCustomImageRequest({ source: 'private', name: '忽略' }), { source: 'private' });
  assert.deepEqual(normalizeCustomImageRequest({ source: 'community', name: ' ' + COMMUNITY.name + ' ' }), { source: 'community', name: COMMUNITY.name });
  for (const data of [{}, { source: 'official' }, { source: 'community' }, { source: 'community', name: 'demo:v1' }, { source: 'community', name: 'x'.repeat(161) }, { source: 'community', name: 'a\nb' }])
    assert.throws(() => normalizeCustomImageRequest(data), error => ['IMAGE_SOURCE', 'IMAGE_NAME'].includes(error.code), JSON.stringify(data));
});
test('“我的镜像”表格行：按表头读取 UUID、名称、状态与原基础镜像里的 CUDA；缺列或 UUID 不合格时不猜', () => {
  const ready = parsePrivateImageRow(privateRow());
  assert.deepEqual({ id: ready.id, name: ready.name, status: ready.status, ready: ready.ready, cuda: ready.cuda, python: ready.python, framework: ready.framework },
    { id: PRIVATE.id, name: PRIVATE.name, status: '就绪', ready: true, cuda: '12.1', python: '3.10', framework: 'PyTorch 2.1.0' });
  assert.equal(parsePrivateImageRow(privateRow({ 状态: '保存中 35%' })).ready, false);
  assert.equal(parsePrivateImageRow(privateRow({ 状态: '保存中 35%' })).status, '保存中');
  assert.equal(parsePrivateImageRow(privateRow({ 状态: '保存失败\n重试' })).status, '保存失败');
  for (const fields of [{ 镜像UUID: '' }, { 镜像UUID: 'image with space' }, { 镜像名称: '' }, { 状态: '' }])
    assert.equal(parsePrivateImageRow(privateRow(fields)), null, JSON.stringify(fields));
  const missing = privateRow(); missing.cells = missing.cells.filter(cell => cell.header !== '原基础镜像信息');
  assert.equal(parsePrivateImageRow(missing), null);
  assert.deepEqual(privateImageCuda('TensorFlow 2.9\nPython 3.8\nCUDA 11.2'), { cuda: '11.2', cudaNote: '' });
  for (const [text, note] of [['MindSpore 2.2\nPython 3.9\nCANN 8.0', /CANN/], ['PyTorch 2.1\nPython 3.10', /没有写明/], ['CUDA -', /没有写明/], ['CUDA 12.1.1', /无法识别/], ['CUDA 12.1\nCUDA 11.8', /多条/]])
    { const result = privateImageCuda(text); assert.equal(result.cuda, null, text); assert.match(result.cudaNote, note, text); }
});
test('提交前目录核对：UUID 与名称一致且名称唯一、就绪、CUDA 一致；否则停止且不换镜像', () => {
  const base = parsePrivateImageRow(privateRow()), other = { ...base, id: 'image-synthetic02', name: '另一个环境' };
  assert.equal(checkPrivateImage([base, other], PRIVATE, '12.1'), base);
  for (const [images, code] of [
    [[other], 'IMAGE_MISSING'],
    [[{ ...base, name: '改过名' }], 'IMAGE_CHANGED'],
    [[base, { ...other, name: PRIVATE.name }], 'IMAGE_AMBIGUOUS'],
    [[{ ...base, ready: false, status: '保存中' }], 'IMAGE_NOT_READY'],
    [[{ ...base, cuda: null, cudaNote: '页面没有写明 CUDA 版本' }], 'IMAGE_CUDA'],
    [[{ ...base, cuda: '11.8' }], 'IMAGE_CUDA'],
    [[base, base], 'DOM_CHANGED'],
  ]) assert.throws(() => checkPrivateImage(images, PRIVATE, '12.1'), error => error.code === code, code);
  const listed = summarizePrivateImages([base, { ...other, name: PRIVATE.name }, { ...other, id: 'image-synthetic03', name: '保存中镜像', ready: false, status: '保存中' }]);
  assert.deepEqual(listed.map(image => image.selectable), [false, false, false]);
  assert.match(listed[0].problem, /重名/); assert.match(listed[2].problem, /保存中/);
  assert.deepEqual(summarizePrivateImages([base]).map(image => [image.selectable, image.problem]), [[true, '']]);
});
test('社区镜像版本：版本号必须是 v 开头的完整写法，CUDA 只认“CUDA版本：”一行', () => {
  assert.deepEqual(parseCommunityVersion({ ver: ' v1.2 ', config: '框架：PyTorch:2.1.0\nCUDA版本：12.1\n镜像大小：8.1GB\n2026-10-01', active: true }),
    { version: 'v1.2', framework: 'PyTorch:2.1.0', active: true, cuda: '12.1', cudaNote: '' });
  assert.equal(parseCommunityVersion({ ver: '1.2', config: 'CUDA版本：12.1' }), null);
  assert.equal(parseCommunityVersion({ ver: 'v', config: 'CUDA版本：12.1' }), null);
  assert.match(communityVersionCuda('框架：-:-\nCUDA版本：-').cudaNote, /没有写明/);
  assert.match(communityVersionCuda('CANN版本：8.0').cudaNote, /CANN/);
  assert.equal(communityVersionCuda('CUDA版本:11.8').cuda, '11.8');
});
test('镜像来源按钮只认 AutoDL 的三个固定值与名称；社区镜像只接受已知的 hot 角标', () => {
  assert.deepEqual(Object.values(IMAGE_SOURCE_RADIOS).map(option => [option.value, option.label, [...option.tags]]),
    [['basicImage', '基础镜像', []], ['customImage', '我的镜像', []], ['CodeWithGPU', '社区镜像', ['hot']]]);
  assert.deepEqual([...COMMUNITY_OPEN_TEXT], ['搜索镜像', '重新选择']);
  assert.ok(Object.isFrozen(IMAGE_SOURCE_RADIOS) && Object.isFrozen(IMAGE_SOURCE_RADIOS.community.tags));
});

// ---- 准备与提交的编排：页面动作全部是内存替身，只记录调用顺序 ----
const host = { id: 'synthetic-host', number: '922机', region: '北京B区', gpuModel: 'RTX 4090', available: 2, total: 8, driver: '570.1', maxCuda: '12.8', price: 2.18, expandableGB: 500, disabled: false };
const customConfig = (source, extra = {}) => normalizeConfig(configInput({ mode: 'create', imagePath: undefined, imageSource: source, imageRef: source === 'private' ? PRIVATE : COMMUNITY,
  cuda: '12.1', action: 'execute', paidConsent: true, pricePolicy: 'official', ...extra }));
function customPrepare(source, { check, picked } = {}) {
  const config = source === 'official' ? normalizeConfig(configInput({ mode: 'create', action: 'execute', paidConsent: true, pricePolicy: 'official' })) : customConfig(source);
  const task = { id: 'synthetic-task', config }, calls = [];
  const page = { url: () => 'https://www.autodl.com/create', isClosed: () => false,
    locator: selector => { if (selector === 'body') return { innerText: async () => '配置费用：￥2.18/时\n日常费用：￥0/日' };
      if (selector === 'label.el-checkbox') return { filter: () => ({}) }; throw Error('unexpected synthetic locator: ' + selector); },
    getByRole: () => ({ count: async () => 1, isEnabled: async () => true }) };
  const adapter = new AutoDLBrowserAdapter('unused-isolated-custom-prepare-profile');
  adapter.page = page;
  const record = name => async () => { calls.push(name); };
  Object.assign(adapter, { goto: record('goto'), radio: record('radio'), checkGpuCountKept: record('checkGpuCountKept'), selectModel: record('selectModel'),
    readHosts: async () => [host], locateHost: record('locateHost'), checkbox: record('checkbox'), settle: record('settle'),
    selectImage: async () => { calls.push('selectOfficial'); return config.imagePath.join(' / '); },
    selectPrivateImage: async name => { calls.push('selectPrivate'); return name; },
    selectCommunityImage: async (ref, cuda) => { calls.push('selectCommunity'); return picked || { name: ref.name, version: ref.version, cuda, image: ref.name + ':' + ref.version }; },
    startPrivateImageCheck: async () => { calls.push('imageCheck:start');
      return { result: async () => { calls.push('imageCheck:result'); if (check instanceof Error) throw check; return check || { id: PRIVATE.id, name: PRIVATE.name, cuda: '12.1', ready: true }; },
        close: async () => { calls.push('imageCheck:close'); } }; },
    scanHosts: async (region, { untilId }) => { calls.push('scanHosts'); return { hosts: untilId === host.id ? [host] : [], pages: 1, exhausted: true, stalled: false, found: true }; },
    startBaseline: async () => { calls.push('baseline:start'); return { navigatedAt: Date.now(), collect: async () => { calls.push('baseline:collect'); return []; }, close: async () => { calls.push('baseline:close'); } }; } });
  return { adapter, task, calls };
}
test('我的镜像：准备时并行重读目录，选中主机后按名称选镜像，报价身份取自核对过的目录行', async () => {
  const { adapter, task, calls } = customPrepare('private');
  const quote = await adapter.prepare(task, host, null);
  assert.equal(quote.image, PRIVATE.name); assert.equal(quote.imageKey, imageRefKey('private', PRIVATE, '12.1'));
  assert.deepEqual(calls.slice(0, 2), ['baseline:start', 'imageCheck:start']);
  assert.ok(calls.indexOf('selectPrivate') > calls.indexOf('checkbox') && calls.indexOf('imageCheck:result') > calls.indexOf('selectPrivate'));
  assert.equal(calls.includes('selectOfficial'), false); assert.deepEqual(calls.slice(-2), ['baseline:close', 'imageCheck:close']);
  assert.equal(adapter.prepared.quote, quote);
  // 目录核对失败（改名、删除、重名、未就绪、CUDA 不符）时不生成报价；两个标签页都关闭。
  const changed = customPrepare('private', { check: new AppError('IMAGE_CHANGED', '合成：镜像已改名') });
  await assert.rejects(() => changed.adapter.prepare(changed.task, host, null), { code: 'IMAGE_CHANGED' });
  assert.equal(changed.adapter.prepared, null); assert.deepEqual(changed.calls.slice(-2), ['baseline:close', 'imageCheck:close']);
  const other = customPrepare('private', { check: { id: PRIVATE.id, name: '另一个名字', cuda: '12.1', ready: true } });
  await assert.rejects(() => other.adapter.prepare(other.task, host, null), { code: 'IMAGE_VERIFY' });
});
test('社区镜像：报价身份用页面实际读到的名称、版本与 CUDA；与任务不一致时不能生成报价', async () => {
  const { adapter, task, calls } = customPrepare('community');
  const quote = await adapter.prepare(task, host, null);
  assert.equal(quote.image, 'synthetic/yolo-demo:v1.2'); assert.equal(quote.imageKey, imageRefKey('community', COMMUNITY, '12.1'));
  assert.equal(calls.includes('imageCheck:start'), false); assert.equal(calls.includes('selectOfficial'), false);
  for (const picked of [{ ...COMMUNITY, cuda: '11.8', image: 'synthetic/yolo-demo:v1.2' }, { ...COMMUNITY, version: 'v1.3', cuda: '12.1', image: 'synthetic/yolo-demo:v1.3' }]) {
    const f = customPrepare('community', { picked });
    await assert.rejects(() => f.adapter.prepare(f.task, host, null), error => error.code === 'QUOTE' && error.message.includes('报价镜像与任务不一致'));
    assert.equal(f.adapter.prepared, null);
  }
  const official = customPrepare('official');
  const plain = await official.adapter.prepare(official.task, host, null);
  assert.equal(plain.imageKey, undefined); assert.equal(official.calls.includes('imageCheck:start'), false); assert.ok(official.calls.includes('selectOfficial'));
});
function customSubmission(source) {
  const config = customConfig(source), ref = config.imageRef;
  const quote = { host: { ...host, price: 1.98 }, gpuCount: 1, hourly: 1.98, storageDaily: 0, extraDiskGB: 0, copyDataDisk: false, imageVerified: true,
    image: source === 'private' ? ref.name : ref.name + ':' + ref.version, imageKey: imageRefKey(source, ref, '12.1'), baselineIds: [], preparedAt: Date.now() };
  const task = { id: 'synthetic-task', config, deadlineAt: quote.preparedAt + 600000, operation: { stage: 'intent', quote, baselineIds: [] } };
  const view = { url: 'https://www.autodl.com/create', events: [], checks: 0, imageProblem: null };
  const adapter = new AutoDLBrowserAdapter('unused-synthetic-custom-submit-profile');
  Object.assign(adapter, { clickOutcomeMs: 300, clickLoadingMs: 600, clickPollMs: 10, rejectGraceMs: 30, rejectRecheckMs: 10 });
  adapter.checkPage = async () => {};
  adapter.radioLabel = () => ({ count: async () => 1, locator: () => ({ isChecked: async () => true, isEnabled: async () => true, evaluateAll: async () => true }) });
  adapter.readHosts = async () => [quote.host];
  adapter.scanInstances = async () => [{ id: 'synthetic-newtarget', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1, hostNumber: '922机' }];
  adapter.verifyCustomImage = async (c, q) => { view.checks++; if (view.imageProblem) throw view.imageProblem; assert.equal(q, quote); assert.equal(c, config); };
  adapter.page = {
    url: () => view.url,
    evaluate: async (fn, [mode] = []) => mode === 'mark' ? null : { toasts: [], dialogs: [], others: [], path: new URL(view.url).pathname, button: { disabled: false, loading: false } },
    locator(selector) {
      if (selector === 'body') return { innerText: async () => '配置费用：￥1.98/时\n日常费用：￥0/日' };
      if (selector === 'label.el-checkbox') return { filter: () => fakeLabels([fakeCheckbox('需要扩容')]) };
      throw Error('unexpected synthetic locator: ' + selector);
    },
    getByRole(role) {
      if (role !== 'button') throw Error('unexpected synthetic role: ' + role);
      return { count: async () => 1, isEnabled: async () => true, click: async () => { view.events.push('click'); view.url = 'https://www.autodl.com/console/instance/list'; } };
    },
  };
  adapter.prepared = { taskId: task.id, quote, source: null };
  return { adapter, task, quote, view, submit: () => adapter.submit(task, quote, () => { view.events.push('mark'); task.operation.stage = 'click_started'; }) };
}
test('点击前两轮核验都复核我的镜像/社区镜像的来源与选择；变化时不落点击标记、不点击', async () => {
  for (const source of ['private', 'community']) {
    const ok = customSubmission(source), receipt = await ok.submit();
    assert.equal(receipt.instanceId, 'synthetic-newtarget'); assert.deepEqual(ok.view.events, ['mark', 'click']); assert.equal(ok.view.checks, 2, source);
    const changed = customSubmission(source); changed.view.imageProblem = new AppError('IMAGE_CHANGED', '合成：镜像来源已改变');
    await assert.rejects(changed.submit, { code: 'IMAGE_CHANGED' }); assert.deepEqual(changed.view.events, [], source);
    // 报价里的镜像身份与任务不符（例如准备后换了镜像）：按点击前变化处理，重新监测，不点击。
    const stale = customSubmission(source); stale.quote.imageKey = imageRefKey(source, stale.task.config.imageRef, '11.8');
    await assert.rejects(stale.submit, { code: 'QUOTE_CHANGED' }); assert.deepEqual(stale.view.events, [], source);
  }
});
// ---- 服务器：镜像读取接口与建任务核对；内存合成会话，监听本机随机端口，不连接平台 ----
async function customApp(t, answer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-custom-images-isolated-')), calls = [];
  let session = { state: 'ready', label: '会话可用', message: '合成会话', checkedAt: 1, browserOpen: true, readySince: 1 };
  const autodl = Object.assign(new SyntheticAdapter(), { imageOptions: syntheticImageOptions, sessionStatus: () => session,
    checkLogin: async () => ({ message: '合成检查', session }), customImages: async request => { calls.push(request); return answer(request); } });
  const app = createApplication({ runtimeDir: dir, adapters: { autodl }, startEngine: false, secretProtector: testSecretProtector() });
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  t.after(async () => {
    await app.close();
    const resolved = path.resolve(dir);
    if (!resolved.startsWith(path.resolve(os.tmpdir()) + path.sep) || !path.basename(resolved).startsWith('autodl-custom-images-isolated-')) throw Error('invalid test cleanup target');
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  const request = async (url, data) => { const response = await fetch(base + url, { method: 'POST', headers: { 'X-Local-Token': app.token, 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    return { status: response.status, body: await response.json() }; };
  return { app, calls, request, setSession: value => { session = value; } };
}
const directory = images => ({ source: 'private', images, from: '合成我的镜像列表', checkedAt: Date.now() });
const listedImage = (extra = {}) => ({ ...PRIVATE, status: '就绪', ready: true, cuda: '12.1', selectable: true, problem: '', ...extra });
const versions = list => ({ source: 'community', name: COMMUNITY.name, versions: list, from: '合成社区镜像搜索', checkedAt: Date.now() });
const taskData = (source, extra = {}) => configInput({ mode: 'create', action: 'observe', imagePath: undefined, imageSource: source, imageRef: source === 'private' ? PRIVATE : COMMUNITY, cuda: '12.1', ...extra });
test('镜像读取接口：按来源分支、校验输入并要求会话可用；官方菜单接口不变', async t => {
  const f = await customApp(t, request => request.source === 'private' ? directory([listedImage()]) : versions([{ version: 'v1.2', cuda: '12.1', selectable: true, problem: '' }]));
  const mine = await f.request('/api/autodl/images', { source: 'private' });
  assert.equal(mine.status, 200); assert.equal(mine.body.images[0].id, PRIVATE.id);
  const shared = await f.request('/api/autodl/images', { source: 'community', name: ' ' + COMMUNITY.name + ' ' });
  assert.equal(shared.status, 200); assert.deepEqual(f.calls, [{ source: 'private' }, { source: 'community', name: COMMUNITY.name }]);
  for (const data of [{ source: 'other' }, { source: 'community', name: 'demo:v1' }, { source: 'community' }])
    assert.equal((await f.request('/api/autodl/images', data)).status, 400, JSON.stringify(data));
  const official = await f.request('/api/autodl/images', { prefix: [] });
  assert.equal(official.status, 200); assert.deepEqual(official.body.options.map(item => item.label), ['PyTorch', 'Miniconda']);
  f.setSession({ state: 'expired', label: '登录已失效', message: '合成失效', checkedAt: 2, browserOpen: true });
  const expired = await f.request('/api/autodl/images', { source: 'private' });
  assert.equal(expired.status, 409); assert.equal(expired.body.error, 'LOGIN_CHECK_REQUIRED'); assert.equal(f.calls.length, 2);
});
test('建任务时所选我的镜像必须来自本会话的同步结果，且名称、可选状态与 CUDA 一致；重新检查登录后需再同步', async t => {
  let images = [listedImage()];
  const f = await customApp(t, () => directory(images));
  const before = await f.request('/api/tasks', taskData('private'));
  assert.equal(before.status, 409); assert.equal(before.body.error, 'IMAGE_SYNC');
  assert.equal((await f.request('/api/autodl/images', { source: 'private' })).status, 200);
  const created = await f.request('/api/tasks', taskData('private'));
  assert.equal(created.status, 201); assert.deepEqual(created.body.task.config.imageRef, PRIVATE); assert.equal(created.body.task.config.imageSource, 'private');
  for (const extra of [{ gpuModel: 'L20', cuda: '11.8' }, { gpuModel: 'L20', imageRef: { ...PRIVATE, name: '别的名字' } }, { gpuModel: 'L20', imageRef: { ...PRIVATE, id: 'image-synthetic09' } }])
    assert.equal((await f.request('/api/tasks', taskData('private', extra))).status, 409, JSON.stringify(extra));
  images = [listedImage({ selectable: false, problem: '与其他镜像重名，创建页只显示名称，无法区分' })];
  assert.equal((await f.request('/api/autodl/images', { source: 'private' })).status, 200);
  assert.equal((await f.request('/api/tasks', taskData('private', { gpuModel: 'L20' }))).status, 409);
  images = [listedImage()];
  assert.equal((await f.request('/api/autodl/images', { source: 'private' })).status, 200);
  assert.equal((await f.request('/api/browser/check', {})).status, 200);
  const cleared = await f.request('/api/tasks', taskData('private', { gpuModel: 'L20' }));
  assert.equal(cleared.status, 409); assert.equal(cleared.body.error, 'IMAGE_SYNC');
  assert.equal(f.app.store.tasks().length, 1);
});
test('建任务时社区镜像版本必须来自本会话的搜索结果，版本与 CUDA 一致；官方镜像任务不受影响', async t => {
  const f = await customApp(t, () => versions([{ version: 'v1.2', cuda: '12.1', selectable: true, problem: '' }, { version: 'v1.3', cuda: null, selectable: false, problem: '页面没有写明 CUDA 版本' }]));
  assert.equal((await f.request('/api/tasks', taskData('community'))).status, 409);
  assert.equal((await f.request('/api/autodl/images', { source: 'community', name: COMMUNITY.name })).status, 200);
  for (const extra of [{ cuda: '11.8' }, { imageRef: { ...COMMUNITY, version: 'v1.3' } }, { imageRef: { ...COMMUNITY, version: 'v9' } }, { imageRef: { name: 'synthetic/other', version: 'v1.2' } }])
    assert.equal((await f.request('/api/tasks', taskData('community', extra))).status, 409, JSON.stringify(extra));
  const created = await f.request('/api/tasks', taskData('community'));
  assert.equal(created.status, 201); assert.deepEqual(created.body.task.config.imageRef, COMMUNITY);
  const official = await f.request('/api/tasks', configInput({ mode: 'create', action: 'observe', gpuModel: 'L20' }));
  assert.equal(official.status, 201); assert.equal(official.body.task.config.imageSource, 'official');
  assert.equal(f.calls.length, 1);
});
