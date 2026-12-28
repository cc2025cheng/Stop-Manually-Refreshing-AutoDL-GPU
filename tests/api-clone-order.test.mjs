import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { MACHINE_LIST, REGION_LIST, ORDER_CLONE, OFFICIAL_IMAGES, INSTANCE_LIST, INSTANCE_EXIST, apiOrderApplies, cloneOrderFields, cloneOrderBody,
  sourceRowProblem, instanceQuery } from '../src/adapters/autodl-api.mjs';
import { AppError } from '../src/errors.mjs';
import { selectCandidate, verifyQuote } from '../src/matching.mjs';
import { testConfig } from './fixtures/config.mjs';
import { fixture } from './helpers.mjs';
// 迁移克隆的接口下单：页面替身只返回合成的地区、主机和实例列表，不连接 AutoDL，不会真实克隆。所有 ID 都是合成的。
const GB = 1024 ** 3;
const SOURCE_ID = 'synthetic-source', NEW_ID = 'synthclone1-ab12cd';
const REGION_ROWS = [{ region_name: '北京B区', region_sign: 'bj-B1' }];
const machine = (id, idle, extra = {}) => ({ machine_id: id, machine_alias: id + '机', region_sign: 'bj-B1', gpu_name: 'RTX 5090', gpu_idle_num: idle, gpu_number: 8,
  on_line: 1, max_instance_num: 8, binding_instance_num: 0, driver_version: '580.76.05', highest_cuda_version: '13.0', chip_corp: 'nvidia', cpu_arch: 'x86',
  max_data_disk_expand_size: 500 * GB, data_disk_expand_price: { daily_price: 7 }, machine_sku_info: [{ current_price: 3240 }], ...extra });
const config = (extra = {}) => testConfig({ mode: 'clone', copyDataDisk: true, gpuModel: 'RTX 5090', cuda: '12.8', imagePath: ['PyTorch', '2.8.0', '3.12(ubuntu22.04)', '12.8'],
  pricePolicy: 'official', regions: ['北京B区'], scanMethod: 'api', action: 'execute', paidConsent: true, ...extra });
const task = (extra = {}) => ({ id: 'synthetic-task', config: config(), deadlineAt: Date.now() + 3600000, state: 'preparing', submitRejections: [], ...extra });
// 打开克隆页时从实例列表页读到的源实例（北京B区 src1机，RTX 4090 × 1，已关机）。
const SOURCE = { id: SOURCE_ID, region: '北京B区', hostNumber: 'src1机', gpuModel: 'RTX 4090', gpuCount: 1, stopped: true, running: false };
const CLONE_SOURCE = { ...SOURCE, extraDiskGB: 200, sourceCuda: '12.8' };
const APP_INFO = { image_id: 0, app_name: '', current_version: '', current_version_id: 0 };
// 与网站克隆对话框生成的地址相同的参数（合成值）：源数据盘扩容 200 GB、源环境 CUDA 12.8、源镜像 NVIDIA / x86。
function cloneUrl({ copy = true, expandGB = 200, cuda = '12.8', extra = {}, drop = [] } = {}) {
  const params = { region: 'bj-B1', id: SOURCE_ID, name: 'synthetic', copy_data_disk: copy ? '1' : '', expand_size: String(expandGB * GB), use_address: '',
    base_image_uuid: 'synthetic-base-128', private_image_uuid: '', reproduction_uuid: '', chip_corp: 'nvidia', cpu_arch: 'x86', cg_application_uuid: '',
    cg_application_info: JSON.stringify(APP_INFO), reproduction_id: '0', ft_sparse: '', image_cuda: cuda, gpu_name: 'RTX 4090', ...extra };
  for (const name of drop) delete params[name];
  return 'https://www.autodl.com/cloneInstance?' + new URLSearchParams(params);
}
// 实例列表接口的行：源实例已关机（status 为 shutdown），数据盘扩容 200 GB；另有一个运行中的实例。
const sourceRow = (extra = {}) => ({ uuid: SOURCE_ID, region_name: '北京B区', machine_alias: 'src1机', snapshot_gpu_alias_name: 'RTX 4090', req_gpu_amount: 1,
  status: 'shutdown', expand_data_disk_size: 200 * GB, ...extra });
const OTHER = { uuid: 'synthold01-aa11bb', region_name: '北京B区', machine_alias: 'old1机', snapshot_gpu_alias_name: 'RTX 4090', req_gpu_amount: 1, status: 'running', expand_data_disk_size: 0 };
const body = ({ machineId = 'free1', gpuCount = 1, gb = 200, copy = true } = {}) => ({
  instance_uuid: SOURCE_ID,
  instance_info: { machine_id: machineId, charge_type: 'payg', req_gpu_amount: gpuCount, base_image_uuid: 'synthetic-base-128', instance_name: '',
    private_image_uuid: '', reproduction_uuid: '', cg_application_uuid: '', cg_application_info: APP_INFO, expand_data_disk: gb * GB,
    copy_data_disk_after_clone: copy, keep_src_user_service_address_after_clone: false, reproduction_id: 0, ft_sparse: false },
  price_info: { coupon_id_list: [], machine_id: machineId, charge_type: 'payg', duration: 1, num: gpuCount, expand_data_disk: gb * GB } });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 内存中已有本任务的克隆页地址（cache 为 null 时没有）；openClone 默认不许调用，reopen 为真时代替“更多 → 克隆实例 → 继续”，只记录调用。
function cloneOrderAdapter({ machines = [machine('src1', 4), machine('free1', 2)], instances = () => [sourceRow(), OTHER], order = () => ({ ok: true, ms: 40, data: NEW_ID }),
  exist = () => ({ ok: true, ms: 5, data: true }), fail = () => false, url = cloneUrl(), copy = true, cache = {}, reopen = false, listDelayMs = 0 } = {}) {
  const adapter = new AutoDLBrowserAdapter('unused-isolated-api-clone-order-profile');
  const calls = [], events = [], pageCalls = [], opened = [];
  adapter.apiGapMs = 0; adapter.rejectRecheckMs = 0; adapter.orderExistGapMs = 0;
  adapter.page = { url: () => 'https://www.autodl.com/console/instance/list', isClosed: () => false, evaluate: async (fn, args) => {
    // 下单前只在页面里看有没有登录 Token（只返回有或没有）。
    if (args === undefined) return true;
    calls.push(args); events.push(args.path);
    if (fail(args, calls)) return { ok: false, error: 'HTTP', status: 502, ms: 3 };
    if (args.path === REGION_LIST) return { ok: true, ms: 2, data: REGION_ROWS };
    if (args.path === MACHINE_LIST) return { ok: true, ms: 5, data: { list: machines, result_total: machines.length } };
    if (args.path === INSTANCE_LIST) {
      if (listDelayMs) await sleep(listDelayMs);
      const list = instances(calls.filter(call => call.path === INSTANCE_LIST).length);
      return { ok: true, ms: 5, data: { list, result_total: list.length } };
    }
    if (args.path === ORDER_CLONE) return order(args);
    if (args.path.startsWith(INSTANCE_EXIST + '?')) return exist(args);
    throw Error('未预期的请求 ' + args.path);
  } };
  if (cache) adapter.cloneCache = { key: 'synthetic-task|' + SOURCE_ID + '|' + copy, url, info: SOURCE, at: Date.now(), ...cache };
  adapter.openClone = async t => {
    opened.push(t.id);
    if (!reopen) throw Error('合成：不应重新打开克隆页');
    adapter.cloneCache = { key: 'synthetic-task|' + SOURCE_ID + '|' + copy, url, info: SOURCE, at: Date.now() };
    return { ...CLONE_SOURCE };
  };
  adapter.goto = async () => { throw Error('接口下单不应打开页面'); };
  adapter.prewarm = async () => '';
  // 页面提交的替身：只记录调用，代表本轮改在克隆页上提交。
  adapter.prepareRound = async (t, candidate) => {
    pageCalls.push(candidate.id);
    const quote = { host: candidate, gpuCount: 1, hourly: 3.24, storageDaily: 1.4, extraDiskGB: 200, copyDataDisk: true, baselineIds: [], imageVerified: true,
      preparedAt: Date.now(), timing: { totalMs: 1000 } };
    adapter.prepared = { taskId: t.id, quote };
    return quote;
  };
  const count = path => calls.filter(call => call.path === path).length;
  return { adapter, calls, events, pageCalls, opened, count, orders: () => calls.filter(call => call.path === ORDER_CLONE) };
}
// 一轮：快速扫描（源实例取自内存中的克隆页地址）→ 选候选 → 准备（接口下单不开页面）。
async function prepared(harness, t = task()) {
  const observation = await harness.adapter.probe(t, { scope: 'full' });
  const host = selectCandidate(observation.hosts, t.config, observation.source);
  assert.ok(host, '合成数据里应有候选');
  return { t, host, observation, quote: await harness.adapter.prepare(t, host, observation.source) };
}
const submit = (harness, t, quote, { beforeClick = async () => {}, markRejected = () => {} } = {}) => {
  const marks = [];
  const done = harness.adapter.submit(t, quote, () => { marks.push(Date.now()); harness.events.push('mark'); }, async fresh => { harness.events.push('balance'); await beforeClick(fresh); }, { markRejected });
  return { done, marks };
};

test('迁移克隆也走接口下单：自动执行、快速扫描按平台报价；仅监测、读页面、按价格上限的任务照旧在页面提交', () => {
  assert.equal(apiOrderApplies(config()), true);
  assert.equal(apiOrderApplies(config({ copyDataDisk: false })), true);
  for (const extra of [{ action: 'observe', paidConsent: false }, { scanMethod: 'page' }, { pricePolicy: 'limits', maxGpuHourly: 9, maxTotalHourly: 9, maxStorageDaily: 9 }])
    assert.equal(apiOrderApplies(config(extra)), false, JSON.stringify(extra));
  assert.equal(apiOrderApplies({ ...config(), paidConsent: false }), false);
});

test('克隆页地址里的源实例字段：都在且像网站生成的值才用；cg_application_info 没有时与网站一样按 {}', () => {
  const ok = cloneOrderFields(new URL(cloneUrl()));
  assert.deepEqual(ok.fields, { baseImageUuid: 'synthetic-base-128', privateImageUuid: '', reproductionUuid: '', cgApplicationUuid: '',
    cgApplicationInfo: APP_INFO, reproductionId: 0, copyDataDisk: true, ftSparse: false });
  assert.deepEqual(ok.chip, { chip_corp: 'nvidia', cpu_arch: 'x86' });
  assert.deepEqual(cloneOrderFields(new URL(cloneUrl({ drop: ['cg_application_info'] }))).fields.cgApplicationInfo, {});
  assert.equal(cloneOrderFields(new URL(cloneUrl({ extra: { ft_sparse: '1' } }))).fields.ftSparse, true);
  assert.equal(cloneOrderFields(new URL(cloneUrl({ copy: false }))).fields.copyDataDisk, false);
  assert.equal(cloneOrderFields(new URL(cloneUrl({ drop: ['reproduction_id', 'cg_application_uuid'] }))).problem, '克隆页地址缺少 cg_application_uuid、reproduction_id');
  for (const [extra, name] of [[{ base_image_uuid: 'has space' }, 'base_image_uuid'], [{ private_image_uuid: 'a/b' }, 'private_image_uuid'],
    [{ reproduction_id: 'x1' }, 'reproduction_id'], [{ cg_application_info: '[1]' }, 'cg_application_info'], [{ cg_application_info: '{bad' }, 'cg_application_info']])
    assert.equal(cloneOrderFields(new URL(cloneUrl({ extra }))).problem, '克隆页地址里的 ' + name + ' 无法识别', name);
});

test('请求体与网站克隆页一致：instance_uuid 为源实例，源实例字段原样带上，扩容按字节，不用优惠券，不转自定义服务地址', () => {
  const { fields } = cloneOrderFields(new URL(cloneUrl()));
  assert.deepEqual(cloneOrderBody({ sourceId: SOURCE_ID, machineId: 'free1', gpuCount: 2, extraDiskGB: 200, fields }), body({ gpuCount: 2 }));
  const system = cloneOrderFields(new URL(cloneUrl({ copy: false }))).fields;
  assert.deepEqual(cloneOrderBody({ sourceId: SOURCE_ID, machineId: 'free1', gpuCount: 1, fields: system }), body({ gb: 0, copy: false }));
  // 源实例带复现和应用字段（不是默认的空值和 0）时，也按克隆页地址原样带上。
  const app = { image_id: 7, app_name: 'synthetic-app', current_version: 'v2', current_version_id: 3 };
  const reproduced = cloneOrderFields(new URL(cloneUrl({ extra: { reproduction_id: '1234', reproduction_uuid: 'synthetic-repro', cg_application_uuid: 'synthetic-app',
    cg_application_info: JSON.stringify(app) } }))).fields;
  const sent = cloneOrderBody({ sourceId: SOURCE_ID, machineId: 'free1', gpuCount: 1, extraDiskGB: 200, fields: reproduced }).instance_info;
  assert.deepEqual([sent.reproduction_id, sent.reproduction_uuid, sent.cg_application_uuid, sent.cg_application_info], [1234, 'synthetic-repro', 'synthetic-app', app]);
});

test('实例列表接口里的源实例：仍在、已关机、地区和规格没变；复制数据盘时数据盘扩容容量也没变', () => {
  const c = config();
  assert.equal(sourceRowProblem(sourceRow(), c, SOURCE, 200 * GB), '');
  assert.equal(sourceRowProblem(sourceRow({ expand_data_disk_size: 300 * GB }), c, SOURCE, null), '', '不复制数据盘时不看数据盘');
  for (const [row, reason] of [[undefined, /没有源实例/], [sourceRow({ status: 'running' }), /状态为「running」，不是已关机/],
    [sourceRow({ status: 'shutdown_by_running_error' }), /不是已关机/], [sourceRow({ status: undefined }), /状态为「未知」/],
    [sourceRow({ region_name: '西北B区' }), /地区为「西北B区」/], [sourceRow({ snapshot_gpu_alias_name: 'RTX 3090' }), /GPU 规格/],
    [sourceRow({ req_gpu_amount: 2 }), /GPU 规格/], [sourceRow({ expand_data_disk_size: 300 * GB }), /数据盘扩容容量已改变/],
    [sourceRow({ expand_data_disk_size: undefined }), /没有给出源实例的数据盘扩容容量/]])
    assert.match(sourceRowProblem(row, c, SOURCE, 200 * GB), reason, JSON.stringify(row));
  assert.match(sourceRowProblem(sourceRow(), c, null, null), /GPU 规格/);
});

test('迁移克隆：扫描命中后不开克隆页，读实例列表并核对源实例后意图落盘，只发一次克隆下单请求，直接绑定返回的新实例', async () => {
  const harness = cloneOrderAdapter();
  const { t, quote, observation } = await prepared(harness);
  assert.deepEqual(observation.source, CLONE_SOURCE); assert.deepEqual(harness.opened, []);
  assert.equal(quote.method, 'api'); assert.equal(harness.pageCalls.length, 0);
  assert.equal(quote.host.id, 'free1'); assert.equal(quote.hourly, 3.24); assert.equal(quote.storageDaily, 1.4); assert.equal(quote.estimated, true);
  assert.equal(quote.extraDiskGB, 200); assert.equal(quote.copyDataDisk, true); assert.equal(quote.image, '继承源实例系统盘'); assert.equal(quote.imageUuid, undefined);
  assert.deepEqual(quote.baselineIds, [SOURCE_ID, 'synthold01-aa11bb']);
  assert.deepEqual(verifyQuote(quote, t.config, observation.source), []);
  // 克隆不读镜像列表；实例列表只在准备时读一次（扫描时克隆页地址刚读到，不用核对）。
  assert.equal(quote.timing.api, true); assert.equal(quote.timing.imageMs, undefined); assert.ok(Number.isFinite(quote.timing.baselineMs));
  assert.equal(harness.count(OFFICIAL_IMAGES), 0); assert.equal(harness.count(INSTANCE_LIST), 1);
  assert.deepEqual(harness.calls.find(call => call.path === INSTANCE_LIST).body, instanceQuery(1, 100));
  assert.equal(harness.orders().length, 0, '准备阶段不下单');
  const { done, marks } = submit(harness, t, quote);
  const receipt = await done;
  assert.equal(marks.length, 1); assert.equal(harness.orders().length, 1);
  // 余额检查在意图落盘之前，下单请求在意图落盘之后。
  const tail = harness.events.slice(harness.events.indexOf('balance'));
  assert.deepEqual(tail.slice(0, 3), ['balance', 'mark', ORDER_CLONE]);
  const [sent] = harness.orders();
  assert.equal(sent.method, 'POST'); assert.equal(sent.timeoutMs, 30000);
  assert.deepEqual(sent.body, body());
  assert.equal(receipt.instanceId, NEW_ID); assert.equal(receipt.evidence, 'api-order-success-exists');
  assert.equal(harness.calls.at(-1).path, INSTANCE_EXIST + '?instance_uuid=' + NEW_ID);
  await assert.rejects(harness.adapter.submit(t, quote, () => {}, async () => {}), { code: 'PREPARATION' });
  assert.equal(harness.orders().length, 1);
});

test('迁移克隆不复制数据盘：请求体不复制数据盘、不扩容；源实例的数据盘容量不影响下单', async () => {
  const harness = cloneOrderAdapter({ url: cloneUrl({ copy: false, expandGB: 0 }), copy: false, instances: () => [sourceRow({ expand_data_disk_size: 80 * GB })] });
  const t = task({ config: config({ copyDataDisk: false }) });
  const { quote } = await prepared(harness, t);
  assert.equal(quote.method, 'api'); assert.equal(quote.copyDataDisk, false); assert.equal(quote.extraDiskGB, 0); assert.equal(quote.storageDaily, 0);
  await submit(harness, t, quote).done;
  assert.deepEqual(harness.orders()[0].body, body({ gb: 0, copy: false }));
});

test('迁移克隆下单前任何一项对不上（什么都没发出）：本轮照常在克隆页提交，日志原因写进报价', async () => {
  const cases = [
    [{ url: cloneUrl({ drop: ['reproduction_id'] }) }, /^克隆页地址缺少 reproduction_id$/, 0],
    [{ url: cloneUrl({ extra: { base_image_uuid: 'has space' } }) }, /^克隆页地址里的 base_image_uuid 无法识别$/, 0],
    [{ url: cloneUrl({ drop: ['chip_corp', 'cpu_arch'] }) }, /^源实例的镜像没有芯片厂商和 CPU 架构信息/, 0],
    [{ url: cloneUrl({ extra: { cpu_arch: 'arm' } }) }, /^源实例的镜像与这台主机的芯片或 CPU 架构不一致$/, 0],
    [{ instances: () => [OTHER] }, /^实例列表接口里没有源实例$/, 1],
    [{ instances: () => [sourceRow({ status: 'running' }), OTHER] }, /^源实例状态为「running」，不是已关机$/, 1],
    [{ instances: () => [sourceRow({ expand_data_disk_size: 300 * GB }), OTHER] }, /^源实例的数据盘扩容容量已改变$/, 1],
    [{ instances: () => [sourceRow({ snapshot_gpu_alias_name: 'RTX 3090' }), OTHER] }, /GPU 规格/, 1],
    [{ fail: args => args.path === INSTANCE_LIST }, /^实例列表：接口返回 HTTP 502$/, 1],
  ];
  for (const [options, reason, reads] of cases) {
    const harness = cloneOrderAdapter(options);
    const { quote } = await prepared(harness);
    assert.equal(quote.method, undefined, String(reason)); assert.deepEqual(harness.pageCalls, ['free1'], String(reason));
    assert.match(quote.timing.apiFallback, reason); assert.equal(harness.orders().length, 0);
    assert.equal(harness.count(INSTANCE_LIST), reads, String(reason));
  }
  // 源环境 CUDA 低于 11.3：网站会在克隆页上提示 GPU 架构要求，照旧在页面提交。
  const old = cloneOrderAdapter({ url: cloneUrl({ cuda: '11.1' }), machines: [machine('free1', 2, { gpu_name: 'RTX 4090' })] });
  const oldTask = task({ config: config({ gpuModel: 'RTX 4090' }) });
  const { quote: low } = await prepared(old, oldTask);
  assert.match(low.timing.apiFallback, /^源环境 CUDA 11\.1 低于 11\.3/); assert.equal(old.orders().length, 0); assert.equal(old.count(INSTANCE_LIST), 0);
  // 扫描之后克隆页地址没了（例如被清掉）：不知道源实例字段，照旧在页面提交。
  const gone = cloneOrderAdapter(), round = await gone.adapter.probe(task(), { scope: 'full' });
  gone.adapter.cloneCache = null;
  const lost = await gone.adapter.prepare(task(), selectCandidate(round.hosts, task().config, round.source), round.source);
  assert.match(lost.timing.apiFallback, /^内存中没有本任务仍有效的克隆页地址/); assert.equal(gone.orders().length, 0);
  // 克隆页地址已超过 10 分钟，或不是本任务（本源实例、本数据盘选项）的：同样不用。
  for (const change of [{ at: Date.now() - 11 * 60000 }, { key: 'other-task|' + SOURCE_ID + '|true' }]) {
    const stale = cloneOrderAdapter(), seen = await stale.adapter.probe(task(), { scope: 'full' });
    Object.assign(stale.adapter.cloneCache, change);
    const late = await stale.adapter.prepare(task(), selectCandidate(seen.hosts, task().config, seen.source), seen.source);
    assert.match(late.timing.apiFallback, /^内存中没有本任务仍有效的克隆页地址/, JSON.stringify(change)); assert.equal(stale.orders().length, 0);
  }
  // 扫描之后内存中的克隆页地址换了（例如克隆页被重新打开），地址里的源环境 CUDA 或数据盘容量与本轮读到的源实例不同：不用。
  for (const url of [cloneUrl({ cuda: '13.0' }), cloneUrl({ expandGB: 300 })]) {
    const moved = cloneOrderAdapter(), seen = await moved.adapter.probe(task(), { scope: 'full' });
    moved.adapter.cloneCache.url = url;
    const other = await moved.adapter.prepare(task(), selectCandidate(seen.hosts, task().config, seen.source), seen.source);
    assert.match(other.timing.apiFallback, /^克隆页地址与本轮读到的源实例不一致$/, url);
    assert.equal(moved.orders().length, 0); assert.equal(moved.count(INSTANCE_LIST), 0, url);
  }
});

test('迁移克隆下单被拒：「GPU库存发生变更」这类返回按库存变化处理，两次核对实例列表没有新实例后继续监测；结果不明时保留提交记录', async () => {
  const stock = cloneOrderAdapter({ order: () => ({ ok: false, error: 'CODE', status: 200, ms: 50, code: 'SomethingNew', msg: 'GPU库存发生变更，请刷新后重新选择' }) });
  const one = await prepared(stock);
  let rejected = 0;
  await assert.rejects(submit(stock, one.t, one.quote, { markRejected: () => { rejected++; } }).done,
    error => error.code === 'SUBMIT_REJECTED' && error.notCreated === true && error.race === true && /两次核对实例列表均无新实例/.test(error.message));
  assert.equal(rejected, 1); assert.equal(stock.orders().length, 1); assert.equal(stock.count(INSTANCE_LIST), 3, '下单前 1 次基线、拒绝后 2 次核对');
  const unclear = cloneOrderAdapter({ order: () => ({ ok: false, error: 'TIMEOUT', ms: 30000 }) });
  const two = await prepared(unclear);
  const attempt = submit(unclear, two.t, two.quote);
  await assert.rejects(attempt.done, error => error.code === 'SUBMIT_UNCLEAR' && !error.notCreated && /任务不会再次创建/.test(error.message));
  assert.equal(attempt.marks.length, 1); assert.equal(unclear.orders().length, 1);
});

test('迁移克隆：源实例核对已超过 15 秒（例如余额检查等了很久）就不下单，下一轮重新核对', async () => {
  const harness = cloneOrderAdapter();
  const { t, quote } = await prepared(harness);
  const attempt = submit(harness, t, quote, { beforeClick: async () => { harness.adapter.prepared.sourceCheckedAt -= 16000; } });
  await assert.rejects(attempt.done, error => error.code === 'SOURCE_STALE' && error.race === true);
  assert.equal(attempt.marks.length, 0); assert.equal(harness.orders().length, 0);
});

test('复制数据盘的快速扫描：源数据盘超过 1 分钟没核对时用实例列表接口核对，对得上就接着用克隆页地址，不重开克隆页', async () => {
  const harness = cloneOrderAdapter({ cache: { at: Date.now() - 5 * 60000 }, listDelayMs: 120 });
  const t = task(), first = await harness.adapter.probe(t, { scope: 'full' });
  assert.deepEqual(harness.opened, []); assert.equal(harness.count(INSTANCE_LIST), 1); assert.deepEqual(first.source, CLONE_SOURCE);
  assert.match(first.summary, /（另用 \d+\.\d 秒用实例列表接口核对源实例数据盘）/); assert.doesNotMatch(first.summary, /打开克隆页/);
  assert.ok(Date.now() - harness.adapter.cloneCache.diskAt < 5000);
  // 刚核对过：1 分钟内不再核对。
  await harness.adapter.probe(t, { scope: 'full' });
  assert.equal(harness.count(INSTANCE_LIST), 1); assert.deepEqual(harness.opened, []);
  // 不复制数据盘时不核对数据盘（克隆页地址照旧沿用约 10 分钟）。
  const system = cloneOrderAdapter({ url: cloneUrl({ copy: false }), copy: false, cache: { at: Date.now() - 5 * 60000 } });
  await system.adapter.probe(task({ config: config({ copyDataDisk: false }) }), { scope: 'full' });
  assert.equal(system.count(INSTANCE_LIST), 0); assert.deepEqual(system.opened, []);
});

test('复制数据盘的快速扫描：接口核对不上或出错时照旧重新打开克隆页，摘要写明原因；克隆页地址超过 10 分钟时直接重开', async () => {
  for (const [options, reason] of [[{ instances: () => [sourceRow({ expand_data_disk_size: 300 * GB })] }, '源实例的数据盘扩容容量已改变'],
    [{ instances: () => [sourceRow({ status: 'running' })] }, '源实例状态为「running」，不是已关机'],
    [{ fail: args => args.path === INSTANCE_LIST }, '实例列表：接口返回 HTTP 502']]) {
    const harness = cloneOrderAdapter({ ...options, cache: { at: Date.now() - 2 * 60000 }, reopen: true });
    const observation = await harness.adapter.probe(task(), { scope: 'full' });
    assert.deepEqual(harness.opened, ['synthetic-task'], reason); assert.equal(harness.count(INSTANCE_LIST), 1, reason);
    assert.ok(observation.summary.includes('（实例列表接口核对源实例没对上：' + reason + '；另用 '), observation.summary);
    assert.match(observation.summary, /秒重新打开克隆页读取源实例）/);
  }
  const expired = cloneOrderAdapter({ cache: { at: Date.now() - 11 * 60000 }, reopen: true });
  await expired.adapter.probe(task(), { scope: 'full' });
  assert.deepEqual(expired.opened, ['synthetic-task']); assert.equal(expired.count(INSTANCE_LIST), 0);
});

test('迁移克隆没找到卡的轮次不读官方镜像菜单（克隆不选镜像）', async () => {
  const harness = cloneOrderAdapter({ machines: [machine('busy1', 0)] });
  await harness.adapter.probe(task(), { scope: 'full', prewarm: true });
  assert.equal(harness.count(OFFICIAL_IMAGES), 0); assert.equal(harness.adapter.apiRows?.taskId, 'synthetic-task');
});

test('引擎日志：迁移克隆的接口下单只写读实例列表用时，提交写「克隆请求已通过接口提交」，并提醒复制完成前不要写目标数据盘', async t => {
  const api = fixture(t, { mode: 'clone' });
  const prepare = api.adapter.prepare.bind(api.adapter);
  api.adapter.prepare = async (...args) => ({ ...await prepare(...args), method: 'api', timing: { api: true, baselineMs: 300, totalMs: 400 } });
  api.adapter.submit = async (task, quote, mark) => { mark(); return { instanceId: 'synthetic-api-target', acceptedAt: api.clock(), evidence: 'api-order-success-exists' }; };
  await api.engine.tick();
  const logs = api.task.logs.map(l => l.message);
  assert.ok(logs.includes('接口下单准备用时 0.4 秒（读实例列表 0.3）；操作意图已落盘，准备一次性提交'), JSON.stringify(logs));
  assert.ok(logs.some(m => /^克隆请求已通过接口提交（本轮开始到下单 \d+\.\d 秒）；已找到目标实例 synthetic-api-target（AutoDL 已确认实例存在）$/.test(m)), JSON.stringify(logs));
  const submitted = api.store.data.notifications.filter(n => n.taskId === api.task.id && n.event === 'submitted');
  assert.equal(submitted.length, 1); assert.match(submitted[0].message, /请勿在复制完成前写入目标数据盘/);
});

test('接口下单之外的错误照常抛出：克隆页地址里的源环境 CUDA 读不出时报告原因，不下单', async () => {
  const harness = cloneOrderAdapter({ url: cloneUrl({ cuda: '' }) });
  await assert.rejects(harness.adapter.probe(task(), { scope: 'full' }), error => error instanceof AppError && error.code === 'CUDA_SOURCE');
  assert.equal(harness.orders().length, 0); assert.equal(harness.calls.length, 0);
});
