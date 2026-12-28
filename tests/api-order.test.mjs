import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { MACHINE_LIST, REGION_LIST, ORDER_CREATE, OFFICIAL_IMAGES, PRIVATE_IMAGES, INSTANCE_LIST, INSTANCE_EXIST, apiOrderApplies, officialImage,
  privateImage, orderBody, orderOutcome, diskDaily, instanceFromRow, instanceQuery, imageQuery, imageHostProblem } from '../src/adapters/autodl-api.mjs';
import { AppError } from '../src/errors.mjs';
import { MUSA_REGION, imageRefKey } from '../src/images.mjs';
import { selectCandidate, verifyQuote } from '../src/matching.mjs';
import { previewPricing } from '../src/pricing.mjs';
import { testConfig } from './fixtures/config.mjs';
import { fixture } from './helpers.mjs';
// 接口下单：页面替身只返回合成的主机、镜像和实例列表，不连接 AutoDL，不会真实下单。所有 ID 都是合成的。
const GB = 1024 ** 3;
const PATH = ['PyTorch', '2.8.0', '3.12(ubuntu22.04)', '12.8'];
const NEW_ID = 'synthnew01-ab12cd';
const REGION_ROWS = [{ region_name: '北京B区', region_sign: 'bj-B1' }];
const machine = (id, idle, extra = {}) => ({ machine_id: id, machine_alias: id + '机', region_sign: 'bj-B1', gpu_name: 'RTX 5090', gpu_idle_num: idle, gpu_number: 8,
  on_line: 1, max_instance_num: 8, binding_instance_num: 0, driver_version: '580.76.05', highest_cuda_version: '13.0', chip_corp: 'nvidia', cpu_arch: 'x86',
  max_data_disk_expand_size: 500 * GB, data_disk_expand_price: { daily_price: 7 }, machine_sku_info: [{ current_price: 3240 }], ...extra });
const config = (extra = {}) => testConfig({ gpuModel: 'RTX 5090', cuda: '12.8', imagePath: PATH, pricePolicy: 'official', regions: ['北京B区'], scanMethod: 'api',
  action: 'execute', paidConsent: true, ...extra });
const PRIVATE = { imageSource: 'private', imageRef: { name: 'my-env', id: 'synthetic-private-1' }, cuda: '12.8' };
const leaf = (v, uuid, extra = {}) => ({ label: v, label_name: { uuid, v, is_desktop: false, chip_corp: 'nvidia', cpu_arch: 'x86', ...extra } });
const branch = (label, children) => ({ label, label_name: label, children });
const TREE = [branch('PyTorch', [branch('2.8.0', [branch('3.12(ubuntu22.04)', [leaf('12.8', 'synthetic-base-128'), leaf('12.9', 'synthetic-base-129')])])]),
  branch('TensorFlow', [])];
const instance = (uuid, extra = {}) => ({ uuid, region_name: '北京B区', machine_alias: 'old1机', snapshot_gpu_alias_name: 'RTX 4090', req_gpu_amount: 1, ...extra });
const BASELINE = [instance('synthold01-aa11bb'), instance('synthold02-cc22dd', { machine_alias: 'free1机', snapshot_gpu_alias_name: 'RTX 5090' })];
const task = (extra = {}) => ({ id: 'synthetic-task', config: config(), deadlineAt: Date.now() + 3600000, state: 'preparing', submitRejections: [], ...extra });

// order、instances 等按请求返回合成结果；prepareRound 替身代表页面提交（只记录调用）。
function orderAdapter({ machines = [machine('free1', 2)], tree = TREE, privates = [], instances = () => BASELINE, order = () => ({ ok: true, ms: 40, data: NEW_ID }),
  exist = () => ({ ok: true, ms: 5, data: true }), fail = () => false, token = true } = {}) {
  const adapter = new AutoDLBrowserAdapter('unused-isolated-api-order-profile');
  const calls = [], events = [], pageCalls = [];
  adapter.apiGapMs = 0; adapter.rejectRecheckMs = 0; adapter.orderExistGapMs = 0;
  adapter.page = { url: () => 'https://www.autodl.com/create', isClosed: () => false, evaluate: async (fn, args) => {
    // 下单前只在页面里看有没有登录 Token（只返回有或没有）。
    if (args === undefined) return token;
    calls.push(args); events.push(args.path);
    if (fail(args, calls)) return { ok: false, error: 'HTTP', status: 502, ms: 3 };
    if (args.path === REGION_LIST) return { ok: true, ms: 2, data: REGION_ROWS };
    if (args.path === MACHINE_LIST) return { ok: true, ms: 5, data: { list: machines, result_total: machines.length } };
    if (args.path === OFFICIAL_IMAGES) return { ok: true, ms: 5, data: tree };
    if (args.path === PRIVATE_IMAGES) return { ok: true, ms: 5, data: privates };
    if (args.path === INSTANCE_LIST) { const list = instances(calls.filter(call => call.path === INSTANCE_LIST).length); return { ok: true, ms: 5, data: { list, result_total: list.length } }; }
    if (args.path === ORDER_CREATE) return order(args);
    if (args.path.startsWith(INSTANCE_EXIST + '?')) return exist(args);
    throw Error('未预期的请求 ' + args.path);
  } };
  adapter.goto = async () => { throw Error('接口下单不应打开页面'); };
  adapter.prewarm = async () => '';
  adapter.prepareRound = async (t, candidate) => {
    pageCalls.push(candidate.id);
    const quote = { host: candidate, gpuCount: 1, hourly: 3.24, storageDaily: 0, extraDiskGB: 0, baselineIds: [], imageVerified: true, preparedAt: Date.now(), timing: { totalMs: 1000 } };
    adapter.prepared = { taskId: t.id, quote };
    return quote;
  };
  const count = path => calls.filter(call => call.path === path).length;
  return { adapter, calls, events, pageCalls, count, orders: () => calls.filter(call => call.path === ORDER_CREATE) };
}
// 一轮：快速扫描 → 选候选 → 准备（接口下单不开页面）。
async function prepared(harness, t = task()) {
  const observation = await harness.adapter.probe(t, { scope: 'full' });
  const host = selectCandidate(observation.hosts, t.config, null);
  assert.ok(host, '合成数据里应有候选');
  return { t, host, quote: await harness.adapter.prepare(t, host, null) };
}
const submit = (harness, t, quote, { beforeClick = async () => {}, markRejected = () => {} } = {}) => {
  const marks = [];
  const done = harness.adapter.submit(t, quote, () => { marks.push(Date.now()); harness.events.push('mark'); }, async fresh => { harness.events.push('balance'); await beforeClick(fresh); }, { markRejected });
  return { done, marks };
};

test('接口下单的适用范围：自动创建、快速扫描按平台报价；新建另要官方镜像或我的镜像、CUDA 不低于 11.3；迁移克隆也适用；其余照旧在页面提交', () => {
  assert.equal(apiOrderApplies(config()), true);
  assert.equal(apiOrderApplies(config(PRIVATE)), true);
  assert.equal(apiOrderApplies(testConfig({ gpuModel: 'RTX 4090', cuda: '11.8', imagePath: ['PyTorch', '2.0.0', '3.8(ubuntu20.04)', '11.8'], pricePolicy: 'official', scanMethod: 'api', action: 'execute', paidConsent: true })), true);
  for (const extra of [{ action: 'observe', paidConsent: false }, { scanMethod: 'page' }, { pricePolicy: 'limits', maxGpuHourly: 9, maxTotalHourly: 9, maxStorageDaily: 9 },
    { imageSource: 'community', imageRef: { name: 'synthetic/community', version: 'v1' }, cuda: '12.8' }])
    assert.equal(apiOrderApplies(config(extra)), false, JSON.stringify(extra));
  assert.equal(apiOrderApplies(testConfig({ gpuModel: 'RTX 4090', cuda: '11.1', imagePath: ['PyTorch', '1.8.1', '3.8(ubuntu18.04)', '11.1'], pricePolicy: 'official', scanMethod: 'api', action: 'execute', paidConsent: true })), false);
  // 迁移克隆也用接口下单：镜像随源实例，源环境 CUDA 在准备时核对（见 api-clone-order.test.mjs）。
  assert.equal(apiOrderApplies(testConfig({ mode: 'clone', scanMethod: 'api', pricePolicy: 'official', action: 'execute', paidConsent: true })), true);
  // 双保险（正常保存的任务到不了这里：选「自动创建」即授权付费，摩尔线程专区没有 CUDA）：没有付费授权、摩尔线程专区或 MUSA 镜像都不走接口下单。
  for (const extra of [{ paidConsent: false }, { paidConsent: undefined }, { regions: [MUSA_REGION] }, { regions: ['北京B区', MUSA_REGION] }, { musa: 'synthetic-musa' }])
    assert.equal(apiOrderApplies({ ...config(), ...extra }), false, Object.keys(extra).join() + '=' + JSON.stringify(Object.values(extra)));
});

test('请求体与网站新建页一致：按量计费、官方镜像或我的镜像、扩容按字节、不用优惠券', () => {
  assert.deepEqual(orderBody({ machineId: 'free1', gpuCount: 2, extraDiskGB: 50, baseImageUuid: 'synthetic-base-128' }), {
    instance_info: { machine_id: 'free1', charge_type: 'payg', req_gpu_amount: 2, base_image_uuid: 'synthetic-base-128', private_image_uuid: '',
      reproduction_uuid: '', cg_application_uuid: '', cg_application_info: { image_name: '', current_version_id: 0, current_version: '', image_id: 0 },
      instance_name: '', expand_data_disk: 50 * GB, reproduction_id: 0 },
    price_info: { coupon_id_list: [], machine_id: 'free1', charge_type: 'payg', duration: 1, num: 2, expand_data_disk: 50 * GB } });
  const own = orderBody({ machineId: 'free1', gpuCount: 1, privateImageUuid: 'synthetic-private-1' });
  assert.equal(own.instance_info.base_image_uuid, ''); assert.equal(own.instance_info.private_image_uuid, 'synthetic-private-1');
  assert.equal(own.instance_info.expand_data_disk, 0); assert.equal(own.price_info.expand_data_disk, 0);
  assert.deepEqual(imageQuery({ chip_corp: 'nvidia', cpu_arch: 'x86' }), { cpu_arch: ['x86'], chip_corp: ['nvidia'] });
  assert.deepEqual(imageQuery({ chip_corp: 'cpu', cpu_arch: '' }), { cpu_arch: [], chip_corp: [] });
  assert.deepEqual(instanceQuery(2, 100), { page_index: 2, page_size: 100, status: [], charge_type: [], sub_name: '', unbind_sub_user: false });
  assert.deepEqual(instanceFromRow(BASELINE[1]), { id: 'synthold02-cc22dd', region: '北京B区', hostNumber: 'free1机', gpuModel: 'RTX 5090', gpuCount: 1 });
  // 扩容日费：千分之一元/GB/日 × GB，向上取到分；不扩容为 0；读不到单价为 null。
  assert.equal(diskDaily(machine('m', 1), 50), 0.35); assert.equal(diskDaily(machine('m', 1), 0), 0);
  assert.equal(diskDaily(machine('m', 1, { data_disk_expand_price: null }), 50), null);
});

test('官方镜像按网站显示的四级文字唯一匹配，拿到 UUID；没有、不唯一、CUDA 或芯片不符时说明原因', () => {
  const row = { chip_corp: 'nvidia', cpu_arch: 'x86' };
  assert.deepEqual(officialImage(TREE, PATH, '12.8', row), { uuid: 'synthetic-base-128', cuda: '12.8', label: 'PyTorch / 2.8.0 / 3.12(ubuntu22.04) / 12.8' });
  // 页面上的级别标题（如「CUDA版本」）不影响匹配。
  assert.equal(officialImage(TREE, ['PyTorch', '2.8.0', '3.12(ubuntu22.04)', 'CUDA版本12.8'], '12.8', row).uuid, 'synthetic-base-128');
  assert.match(officialImage(TREE, ['PyTorch', '2.7.0', '3.12(ubuntu22.04)', '12.8'], '12.8', row).problem, /官方镜像列表里没有/);
  const twice = [branch('PyTorch', [branch('2.8.0', [branch('3.12(ubuntu22.04)', [leaf('12.8', 'synthetic-a'), leaf('12.8', 'synthetic-b')])])])];
  assert.match(officialImage(twice, PATH, '12.8', row).problem, /有 2 个/);
  const wrongCuda = [branch('PyTorch', [branch('2.8.0', [branch('3.12(ubuntu22.04)', [{ label: '12.8', label_name: { uuid: 'synthetic-x', v: '12.4' } }])])])];
  assert.match(officialImage(wrongCuda, PATH, '12.8', row).problem, /CUDA 为 12\.4/);
  const noUuid = [branch('PyTorch', [branch('2.8.0', [branch('3.12(ubuntu22.04)', [{ label: '12.8', label_name: { v: '12.8' } }])])])];
  assert.match(officialImage(noUuid, PATH, '12.8', row).problem, /UUID/);
  assert.match(officialImage(TREE, PATH, '12.8', { chip_corp: 'nvidia', cpu_arch: 'arm' }).problem, /芯片或 CPU 架构不一致/);
  // 与网站一致：主机有芯片厂商时，镜像缺芯片或架构信息也不用（网站会清空这种所选镜像）；CPU 主机只比架构。
  const bare = [branch('PyTorch', [branch('2.8.0', [branch('3.12(ubuntu22.04)', [{ label: '12.8', label_name: { uuid: 'synthetic-bare', v: '12.8' } }])])])];
  assert.match(officialImage(bare, PATH, '12.8', row).problem, /没有芯片厂商和 CPU 架构信息/);
  assert.equal(imageHostProblem({ chip_corp: 'nvidia', cpu_arch: 'x86' }, row), '');
  assert.match(imageHostProblem({ chip_corp: 'other-vendor', cpu_arch: 'x86' }, row), /不一致/);
  assert.equal(imageHostProblem({ chip_corp: 'nvidia', cpu_arch: 'x86' }, { chip_corp: 'cpu', cpu_arch: 'x86' }), '');
  assert.match(imageHostProblem({ chip_corp: 'nvidia', cpu_arch: 'arm' }, { chip_corp: 'cpu', cpu_arch: 'x86' }), /不一致/);
  assert.match(officialImage(TREE, PATH.slice(0, 3), '12.8', row).problem, /不是四级/);
  assert.match(officialImage(null, PATH, '12.8', row).problem, /没有/);
});

test('我的镜像按 UUID 唯一核对，名称、CUDA、芯片和架构都要与任务和主机一致', () => {
  const ref = PRIVATE.imageRef, host = { chip_corp: 'nvidia', cpu_arch: 'x86' }, row = { image_uuid: ref.id, name: 'my-env', cuda_v: '12.8', ...host };
  assert.deepEqual(privateImage([row, { ...row, image_uuid: 'synthetic-other' }], ref, '12.8', host), { uuid: ref.id, cuda: '12.8', name: 'my-env' });
  assert.match(privateImage([], ref, '12.8', host).problem, /没有「my-env」/);
  assert.match(privateImage([row, row], ref, '12.8', host).problem, /有 2 个/);
  assert.match(privateImage([{ ...row, name: 'renamed' }], ref, '12.8', host).problem, /名称是「renamed」/);
  assert.match(privateImage([{ ...row, cuda_v: '12.4' }], ref, '12.8', host).problem, /CUDA 为 12\.4/);
  assert.match(privateImage([{ ...row, cuda_v: '' }], ref, '12.8', host).problem, /CUDA 为 未知/);
  assert.match(privateImage([{ ...row, cpu_arch: 'arm' }], ref, '12.8', host).problem, /芯片或 CPU 架构不一致/);
  assert.match(privateImage([{ image_uuid: ref.id, name: 'my-env', cuda_v: '12.8' }], ref, '12.8', host).problem, /没有芯片厂商和 CPU 架构信息/);
});

test('下单结果分三类：成功（带新实例 ID）、平台返回失败码、结果不明', () => {
  assert.deepEqual(orderOutcome({ ok: true, data: NEW_ID }), { kind: 'created', id: NEW_ID });
  assert.deepEqual(orderOutcome({ ok: true, data: { uuid: NEW_ID } }), { kind: 'created', id: null });
  assert.deepEqual(orderOutcome({ ok: true, data: 'not an id' }), { kind: 'created', id: null });
  const stock = orderOutcome({ ok: false, error: 'CODE', code: 'MachineGpuNumUpdateFailed', msg: '该主机空闲GPU数量不足，请更换主机' });
  assert.equal(stock.kind, 'rejected'); assert.equal(stock.known.kind, 'stock');
  assert.equal(orderOutcome({ ok: false, error: 'CODE', code: 'TORecharge', msg: '' }).known.kind, 'account');
  assert.equal(orderOutcome({ ok: false, error: 'CODE', code: 'SomethingNew', msg: 'x' }).known, null);
  for (const [result, reason] of [[{ ok: false, error: 'TIMEOUT' }, /接口超时/], [{ ok: false, error: 'HTTP', status: 504 }, /HTTP 504/],
    [{ ok: false, error: 'FORMAT', status: 200, type: 'text/html', size: 900, title: '验证' }, /不是 JSON/], [{ ok: false, error: 'NETWORK', msg: 'Failed to fetch' }, /请求失败/],
    [{ ok: false, error: 'CODE', code: '', msg: '' }, /没有 code/], [undefined, /没有收到结果/]]) {
    const outcome = orderOutcome(result);
    assert.equal(outcome.kind, 'unclear'); assert.match(outcome.reason, reason);
  }
});

test('官方镜像：扫描命中后不开页面，读镜像菜单和实例列表后意图落盘，只发一次下单请求，直接绑定返回的新实例', async () => {
  const harness = orderAdapter();
  const { t, quote } = await prepared(harness);
  assert.equal(quote.method, 'api'); assert.equal(harness.pageCalls.length, 0);
  assert.equal(quote.hourly, 3.24); assert.equal(quote.storageDaily, 0); assert.equal(quote.estimated, true);
  assert.equal(quote.image, 'PyTorch / 2.8.0 / 3.12(ubuntu22.04) / 12.8'); assert.equal(quote.imageUuid, 'synthetic-base-128');
  assert.deepEqual(quote.baselineIds, ['synthold01-aa11bb', 'synthold02-cc22dd']);
  assert.deepEqual(verifyQuote(quote, t.config, null), []);
  assert.equal(quote.timing.api, true); assert.ok(Number.isFinite(quote.timing.totalMs));
  // 镜像按这台主机的芯片和架构查询；实例列表按列表页的默认查询。
  assert.deepEqual(harness.calls.find(call => call.path === OFFICIAL_IMAGES).body, { cpu_arch: ['x86'], chip_corp: ['nvidia'] });
  assert.deepEqual(harness.calls.find(call => call.path === INSTANCE_LIST).body, instanceQuery(1, 100));
  assert.equal(harness.orders().length, 0, '准备阶段不下单');
  const { done, marks } = submit(harness, t, quote);
  const receipt = await done;
  assert.equal(marks.length, 1); assert.equal(harness.orders().length, 1);
  // 余额检查在意图落盘之前，下单请求在意图落盘之后。
  const tail = harness.events.slice(harness.events.indexOf('balance'));
  assert.deepEqual(tail.slice(0, 3), ['balance', 'mark', ORDER_CREATE]);
  const [order] = harness.orders();
  assert.equal(order.method, 'POST'); assert.equal(order.timeoutMs, 30000);
  assert.deepEqual(order.body, orderBody({ machineId: 'free1', gpuCount: 1, baseImageUuid: 'synthetic-base-128' }));
  assert.equal(receipt.instanceId, NEW_ID); assert.equal(receipt.evidence, 'api-order-success-exists'); assert.ok(receipt.acceptedAt > 0);
  assert.equal(harness.calls.at(-1).path, INSTANCE_EXIST + '?instance_uuid=' + NEW_ID);
  // 只发一次：准备记录已用掉，同一报价不能再提交。
  await assert.rejects(harness.adapter.submit(t, quote, () => {}, async () => {}), { code: 'PREPARATION' });
  assert.equal(harness.orders().length, 1);
});

test('我的镜像：按 UUID 核对名称和 CUDA，请求体带我的镜像 UUID；扩容按主机单价估算日费', async () => {
  const privates = [{ image_uuid: 'synthetic-private-1', name: 'my-env', cuda_v: '12.8', chip_corp: 'nvidia', cpu_arch: 'x86' }];
  const harness = orderAdapter({ privates });
  const t = task({ config: config({ ...PRIVATE, extraDiskGB: 50 }) });
  const { quote } = await prepared(harness, t);
  assert.equal(quote.method, 'api'); assert.equal(harness.count(OFFICIAL_IMAGES), 0); assert.equal(harness.count(PRIVATE_IMAGES), 1);
  assert.equal(quote.imageKey, imageRefKey('private', t.config.imageRef, t.config.cuda)); assert.deepEqual(verifyQuote(quote, t.config, null), []);
  assert.equal(quote.storageDaily, 0.35); assert.equal(quote.extraDiskGB, 50);
  await submit(harness, t, quote).done;
  const [order] = harness.orders();
  assert.deepEqual(order.body, orderBody({ machineId: 'free1', gpuCount: 1, extraDiskGB: 50, privateImageUuid: 'synthetic-private-1' }));
});

test('没找到卡的轮次先读好官方镜像菜单（10 分钟内只读一次），找到卡时直接用', async () => {
  const machines = [machine('busy1', 0)];
  const harness = orderAdapter({ machines });
  const t = task();
  await harness.adapter.probe(t, { scope: 'full', prewarm: true });
  await harness.adapter.probe(t, { scope: 'full', prewarm: true });
  assert.equal(harness.count(OFFICIAL_IMAGES), 1);
  machines.push(machine('free1', 2));
  const observation = await harness.adapter.probe(t, { scope: 'full', prewarm: true });
  const quote = await harness.adapter.prepare(t, selectCandidate(observation.hosts, t.config, null), null);
  assert.equal(quote.method, 'api'); assert.equal(harness.count(OFFICIAL_IMAGES), 1);
  // 仅监测的任务不读。
  const watch = orderAdapter({ machines: [machine('busy1', 0)] });
  await watch.adapter.probe(task({ config: config({ action: 'observe', paidConsent: false }) }), { scope: 'full', prewarm: true });
  assert.equal(watch.count(OFFICIAL_IMAGES), 0); assert.equal(watch.adapter.apiRows, null);
});

test('价格预览照旧读页面报价：不走接口下单，不读镜像菜单和实例列表', async () => {
  const harness = orderAdapter();
  const preview = await previewPricing(harness.adapter, config());
  assert.equal(preview.available, true); assert.equal(preview.quote.hostId, 'free1'); assert.deepEqual(harness.pageCalls, ['free1']);
  assert.equal(harness.count(OFFICIAL_IMAGES), 0); assert.equal(harness.count(INSTANCE_LIST), 0); assert.equal(harness.orders().length, 0);
});

test('下单前任何一项对不上（什么都没发出）：本轮照常在页面提交，日志原因写进报价', async () => {
  const cases = [
    [{ tree: [branch('PyTorch', [])] }, /官方镜像列表里没有/],
    [{ fail: args => args.path === OFFICIAL_IMAGES }, /官方镜像列表：接口返回 HTTP 502/],
    [{ fail: args => args.path === INSTANCE_LIST }, /实例列表：接口返回 HTTP 502/],
    [{ instances: () => [instance('bad')] }, /实例 ID 无法识别/],
    [{ instances: () => [{ uuid: 'synthold01-aa11bb' }] }, /缺少地区、型号、卡数字段/],
    [{ machines: [machine('free1', 2, { chip_corp: 'other-vendor' })] }, /不是 NVIDIA/],
    [{ machines: [machine('free1', 2, { data_disk_expand_price: null })], extra: { extraDiskGB: 50 } }, /扩容单价/],
  ];
  for (const [options, reason] of cases) {
    const harness = orderAdapter(options);
    const t = task({ config: config(options.extra) });
    const { quote } = await prepared(harness, t);
    assert.equal(quote.method, undefined, String(reason)); assert.deepEqual(harness.pageCalls, ['free1']);
    assert.match(quote.timing.apiFallback, reason); assert.equal(harness.orders().length, 0);
  }
  // 镜像对不上时丢掉缓存，下次重读。
  const missing = orderAdapter({ tree: [branch('PyTorch', [])] });
  const first = await prepared(missing);
  await missing.adapter.prepare(first.t, first.host, null);
  assert.equal(missing.count(OFFICIAL_IMAGES), 2);
  // 候选不是本轮快速扫描读到的（例如读页面时的候选，没有地区代码），或扫描数据已超过 20 秒。
  const harness = orderAdapter(), t = task();
  const observation = await harness.adapter.probe(t, { scope: 'full' });
  const host = selectCandidate(observation.hosts, t.config, null);
  const { sign, ...pageHost } = host;
  assert.match((await harness.adapter.prepare(t, pageHost, null)).timing.apiFallback, /不是本轮快速扫描/);
  harness.adapter.apiRows.at = Date.now() - 30000;
  assert.match((await harness.adapter.prepare(t, host, null)).timing.apiFallback, /不是本轮快速扫描/);
  assert.equal(harness.orders().length, 0);
  // 候选是同一任务早些时候选的，最新一轮快速扫描里这台主机已不满足条件（例如空闲卡没了）：不读镜像和实例列表，直接改在页面提交。
  const machines = [machine('free1', 2)], stale = orderAdapter({ machines }), st = task();
  const earlier = selectCandidate((await stale.adapter.probe(st, { scope: 'full' })).hosts, st.config, null);
  machines[0] = machine('free1', 0);
  await stale.adapter.probe(st, { scope: 'full' });
  const late = await stale.adapter.prepare(st, earlier, null);
  assert.match(late.timing.apiFallback, /^这台主机已不满足条件：库存不足/); assert.equal(late.method, undefined);
  assert.equal(stale.count(OFFICIAL_IMAGES), 0); assert.equal(stale.count(INSTANCE_LIST), 0); assert.equal(stale.orders().length, 0);
  // 最后一道核对与页面提交相同，是双保险：前面几项都对得上时它不会多拦；用缺了扩容容量的任务设置（旧任务或设置被改坏）确认它确实会拦。
  const broken = orderAdapter();
  const { quote: unchecked } = await prepared(broken, task({ config: { ...config(), extraDiskGB: undefined } }));
  assert.match(unchecked.timing.apiFallback, /^核对未通过：目标扩容小于源数据盘或未知/); assert.equal(unchecked.method, undefined);
  assert.equal(broken.orders().length, 0);
});

test('实例列表按总数读完全部页；读不完、翻页不前进或实例太多时不当作基线', async () => {
  const many = Array.from({ length: 150 }, (_, i) => instance('synthm' + String(i).padStart(4, '0') + '-aa11bb'));
  const reader = (pages, total) => {
    const harness = orderAdapter();
    harness.adapter.page.evaluate = async (fn, args) => {
      harness.calls.push(args);
      const index = args.body.page_index;
      return { ok: true, ms: 1, data: { list: pages(index), ...(total === undefined ? {} : { result_total: total }) } };
    };
    return harness;
  };
  // 每页 100 条：150 个实例读 2 页。
  const paged = reader(index => many.slice((index - 1) * 100, index * 100), 150);
  const all = await paged.adapter.apiInstances(paged.adapter.page);
  assert.equal(all.rows.length, 150); assert.equal(paged.calls.length, 2);
  // 服务器把每页条数调小（每页 10 条）也照样读完。
  const small = reader(index => many.slice((index - 1) * 10, index * 10), 150);
  assert.equal((await small.adapter.apiInstances(small.adapter.page)).rows.length, 150);
  // 不知道总数时读到空页才算读完。
  const unknown = reader(index => many.slice((index - 1) * 100, index * 100), undefined);
  assert.equal((await unknown.adapter.apiInstances(unknown.adapter.page)).rows.length, 150); assert.equal(unknown.calls.length, 3);
  const short = reader(index => index === 1 ? many.slice(0, 20) : [], 150);
  assert.match((await short.adapter.apiInstances(short.adapter.page)).problem, /没有读完（20 \/ 150）/);
  const stuck = reader(() => many.slice(0, 100), undefined);
  assert.match((await stuck.adapter.apiInstances(stuck.adapter.page)).problem, /翻页没有前进/);
  const huge = reader(index => Array.from({ length: 100 }, (_, i) => instance('synthh' + String(index * 100 + i).padStart(5, '0') + '-aa11bb')), undefined);
  assert.match((await huge.adapter.apiInstances(huge.adapter.page)).problem, /读了 30 页仍没读完/);
  const odd = reader(() => ({ rows: [] }), 0);
  assert.match((await odd.adapter.apiInstances(odd.adapter.page)).problem, /格式无法识别/);
  const empty = reader(() => [], 0);
  assert.deepEqual((await empty.adapter.apiInstances(empty.adapter.page)).rows, []);
});

test('此前被拒绝的提交之后又出现相符的新实例（可能是延迟创建）：停止自动提交，不下单', async () => {
  const late = instance('synthlate1-ee33ff', { machine_alias: 'other9机', snapshot_gpu_alias_name: 'RTX 5090' });
  const harness = orderAdapter({ instances: () => [...BASELINE, late] });
  const t = task({ submitRejections: [{ at: Date.now() - 60000, message: '合成拒绝', baselineIds: BASELINE.map(row => row.uuid), hostNumber: 'free1机' }] });
  const observation = await harness.adapter.probe(t, { scope: 'full' });
  await assert.rejects(harness.adapter.prepare(t, selectCandidate(observation.hosts, t.config, null), null), error => error.code === 'SUBMIT_LATE' && error.lateIds.includes('synthlate1-ee33ff'));
  assert.equal(harness.orders().length, 0); assert.equal(harness.pageCalls.length, 0);
});

test('平台返回「空闲GPU数量不足」：保存拒绝标记，两次读实例列表确认没有新实例，按库存变化继续监测', async () => {
  const harness = orderAdapter({ order: () => ({ ok: false, error: 'CODE', status: 200, ms: 50, code: 'MachineGpuNumUpdateFailed', msg: '该主机空闲GPU数量不足，请更换主机' }) });
  const { t, quote } = await prepared(harness);
  let rejected = 0;
  const { done, marks } = submit(harness, t, quote, { markRejected: () => { rejected++; } });
  await assert.rejects(done, error => error.code === 'SUBMIT_REJECTED' && error.notCreated === true && error.race === true
    && /“该主机空闲GPU数量不足，请更换主机”（接口返回 MachineGpuNumUpdateFailed）/.test(error.message) && /两次核对实例列表均无新实例/.test(error.message));
  assert.equal(marks.length, 1); assert.equal(rejected, 1); assert.equal(harness.orders().length, 1);
  assert.equal(harness.count(INSTANCE_LIST), 3, '下单前 1 次基线、拒绝后 2 次核对');
});

test('账户问题和不认识的返回：确认没有新实例后停止自动提交；不认识的码按页面提交的拒绝文字规则判断', async () => {
  for (const [result, check] of [
    [{ code: 'TORecharge', msg: '余额不足' }, error => error.code === 'SUBMIT_REJECTED' && error.notCreated && !error.race && /请处理账户问题/.test(error.message)],
    [{ code: 'OrderUnpaidMoreThanThree', msg: '' }, error => error.code === 'SUBMIT_REJECTED' && !error.race && /3个未支付的订单/.test(error.message)],
    [{ code: 'SomethingNew', msg: '请稍后再试' }, error => error.code === 'API_ORDER_REJECTED' && error.notCreated && !error.race && /本程序不认识这个返回/.test(error.message)],
    [{ code: 'SomethingNew', msg: '该主机已租满，请更换主机重新创建实例' }, error => error.code === 'SUBMIT_REJECTED' && error.race === true],
    [{ code: 'SomethingNew', msg: '账户已冻结' }, error => error.code === 'SUBMIT_REJECTED' && !error.race],
  ]) {
    const harness = orderAdapter({ order: () => ({ ok: false, error: 'CODE', status: 200, ms: 50, ...result }) });
    const { t, quote } = await prepared(harness);
    await assert.rejects(submit(harness, t, quote).done, check, JSON.stringify(result));
    assert.equal(harness.orders().length, 1);
  }
});

test('平台拒绝后实例列表却出现了新实例，或读不出列表：保留提交记录，不自动绑定', async () => {
  const appeared = instance('synthnew02-ff44aa', { machine_alias: 'free1机', snapshot_gpu_alias_name: 'RTX 5090' });
  const reject = () => ({ ok: false, error: 'CODE', status: 200, ms: 50, code: 'MachineGpuNumUpdateFailed', msg: '' });
  const later = orderAdapter({ order: reject, instances: count => count >= 3 ? [...BASELINE, appeared] : BASELINE });
  const one = await prepared(later);
  await assert.rejects(submit(later, one.t, one.quote).done, error => error.code === 'SUBMIT_UNCLEAR' && error.noAutoBind === true && error.message.includes('synthnew02-ff44aa'));
  const broken = orderAdapter({ order: reject, fail: (args, calls) => args.path === INSTANCE_LIST && calls.some(call => call.path === ORDER_CREATE) });
  const two = await prepared(broken);
  await assert.rejects(submit(broken, two.t, two.quote).done, error => error.code === 'SUBMIT_UNCLEAR' && error.noAutoBind === true && /未能完整读取实例列表/.test(error.message));
  // 保存拒绝标记失败：同样保留提交记录。
  const unsaved = orderAdapter({ order: reject });
  const three = await prepared(unsaved);
  await assert.rejects(submit(unsaved, three.t, three.quote, { markRejected: () => { throw Error('合成写入失败'); } }).done, error => error.code === 'SUBMIT_UNCLEAR' && error.noAutoBind === true);
});

test('超时、网络错误、HTTP 错误、返回的不是 JSON 或页面中途跳走：结果不明，保留提交记录，不再发', async () => {
  for (const order of [() => ({ ok: false, error: 'TIMEOUT', ms: 30000 }), () => ({ ok: false, error: 'NETWORK', ms: 3, msg: 'Failed to fetch' }),
    () => ({ ok: false, error: 'HTTP', status: 502, ms: 3 }), () => ({ ok: false, error: 'FORMAT', status: 200, ms: 3, type: 'text/html', size: 120, title: '' }),
    () => { throw Error('Execution context was destroyed, most likely because of a navigation'); }]) {
    const harness = orderAdapter({ order });
    const { t, quote } = await prepared(harness);
    const { done, marks } = submit(harness, t, quote);
    await assert.rejects(done, error => error.code === 'SUBMIT_UNCLEAR' && !error.noAutoBind && !error.notCreated && /任务不会再次创建/.test(error.message));
    assert.equal(marks.length, 1); assert.equal(harness.orders().length, 1);
    assert.equal(harness.count(INSTANCE_LIST), 1, '结果不明时不在这里读列表，约 2 分钟后照常核对');
  }
});

test('意图落盘之前的检查不通过时不下单：余额不足、余额检查时报价过期、没有登录信息、任务已停止或已到时限', async () => {
  const balance = orderAdapter();
  const one = await prepared(balance);
  const low = submit(balance, one.t, one.quote, { beforeClick: async () => { throw new AppError('BALANCE_INSUFFICIENT', '合成余额不足'); } });
  await assert.rejects(low.done, { code: 'BALANCE_INSUFFICIENT' });
  assert.equal(low.marks.length, 0); assert.equal(balance.orders().length, 0);
  const logout = orderAdapter({ token: false });
  const two = await prepared(logout);
  const out = submit(logout, two.t, two.quote);
  await assert.rejects(out.done, error => error.code === 'PREPARATION' && error.retryable === true);
  assert.equal(out.marks.length, 0); assert.equal(logout.orders().length, 0);
  for (const extra of [{ state: 'paused' }, { deadlineAt: Date.now() - 1 }]) {
    const harness = orderAdapter();
    const run = await prepared(harness, task(extra));
    const attempt = submit(harness, run.t, run.quote);
    await assert.rejects(attempt.done, { code: extra.state ? 'CANCELLED' : 'TASK_EXPIRED' });
    assert.equal(attempt.marks.length, 0); assert.equal(harness.orders().length, 0);
  }
  // 余额检查之后再核对一次准备记录：等余额检查时报价过期（把报价时间往前推 61 秒来模拟），或准备记录被换掉，都不下单。
  for (const [during, code] of [[quote => { quote.preparedAt -= 61000; }, 'QUOTE_STALE'], [(quote, adapter) => { adapter.prepared = null; }, 'PREPARATION']]) {
    const harness = orderAdapter();
    const run = await prepared(harness);
    const attempt = submit(harness, run.t, run.quote, { beforeClick: async fresh => during(fresh, harness.adapter) });
    await assert.rejects(attempt.done, { code });
    assert.equal(attempt.marks.length, 0); assert.equal(harness.orders().length, 0);
  }
});

test('成功但读不出新实例 ID（或 ID 已在下单前的列表里）：不绑定，之后按实例列表找；查不到实例存在只影响日志', async () => {
  for (const [data, exist] of [[{ uuid: NEW_ID }, () => ({ ok: true, data: true })], ['synthold02-cc22dd', () => ({ ok: true, data: true })]]) {
    const harness = orderAdapter({ order: () => ({ ok: true, ms: 40, data }), exist });
    const { t, quote } = await prepared(harness);
    const receipt = await submit(harness, t, quote).done;
    assert.equal(receipt.instanceId, null); assert.equal(receipt.evidence, 'api-order-success-without-id');
    assert.equal(harness.calls.some(call => call.path.startsWith(INSTANCE_EXIST)), false);
  }
  const harness = orderAdapter({ exist: () => ({ ok: true, data: false }) });
  const { t, quote } = await prepared(harness);
  const receipt = await submit(harness, t, quote).done;
  assert.equal(receipt.instanceId, NEW_ID); assert.equal(receipt.evidence, 'api-order-success');
  assert.equal(harness.calls.filter(call => call.path.startsWith(INSTANCE_EXIST)).length, 3);
});

test('引擎日志：接口下单写准备用时和「本轮开始到下单」；用不上时写明原因再照常在页面提交；平台拒绝按下单记录', async t => {
  const api = fixture(t, { gpuModel: 'RTX 4090' });
  const prepare = api.adapter.prepare.bind(api.adapter);
  api.adapter.prepare = async (...args) => ({ ...await prepare(...args), method: 'api', timing: { api: true, imageMs: 200, baselineMs: 900, totalMs: 1500 } });
  api.adapter.submit = async (task, quote, mark) => { mark(); return { instanceId: 'synthetic-api-target', acceptedAt: api.clock(), evidence: 'api-order-success-exists' }; };
  await api.engine.tick();
  const logs = api.task.logs.map(l => l.message);
  assert.ok(logs.includes('接口下单准备用时 1.5 秒（镜像 0.2、读实例列表 0.9）；操作意图已落盘，准备一次性提交'), JSON.stringify(logs));
  assert.ok(logs.some(m => /^新建请求已通过接口提交（本轮开始到下单 \d+\.\d 秒）；已找到目标实例 synthetic-api-target（AutoDL 已确认实例存在）$/.test(m)), JSON.stringify(logs));
  const page = fixture(t, { gpuModel: 'RTX 4090' }), pagePrepare = page.adapter.prepare.bind(page.adapter);
  page.adapter.prepare = async (...args) => ({ ...await pagePrepare(...args), timing: { totalMs: 4000, apiFallback: '官方镜像列表里没有「合成」' } });
  await page.engine.tick();
  assert.ok(page.task.logs.some(l => l.message === '接口下单本轮用不上（官方镜像列表里没有「合成」），改在页面提交；配置核验用时 4.0 秒；操作意图已落盘，准备一次性提交'));
  assert.ok(page.task.logs.some(l => /^新建请求已提交（本轮开始到点击 /.test(l.message)));
  const rejected = fixture(t, { gpuModel: 'RTX 4090' }), rejectedPrepare = rejected.adapter.prepare.bind(rejected.adapter);
  rejected.adapter.prepare = async (...args) => ({ ...await rejectedPrepare(...args), method: 'api', timing: { api: true, imageMs: 1, baselineMs: 1, totalMs: 2 } });
  rejected.adapter.submit = async (task, quote, mark, beforeClick, { markRejected }) => {
    mark(); markRejected();
    throw new AppError('SUBMIT_REJECTED', '平台拒绝下单：“该主机空闲GPU数量不足，请更换主机”（接口返回 MachineGpuNumUpdateFailed）；两次核对实例列表均无新实例，未产生实例，继续监测', { notCreated: true, race: true });
  };
  await rejected.engine.tick();
  assert.equal(rejected.task.state, 'watching'); assert.equal(rejected.task.operation, null);
  assert.ok(rejected.task.logs.some(l => /^下单后平台明确拒绝创建（本轮开始到下单 /.test(l.message)));
  assert.equal(rejected.task.hostCooldowns[0].reason, '该主机空闲GPU数量不足，请更换主机');
  assert.equal(rejected.task.submitRejections.length, 1);
});
