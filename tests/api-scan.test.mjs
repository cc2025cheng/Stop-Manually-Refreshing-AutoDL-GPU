import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { MACHINE_LIST, REGION_LIST, CREATE_PATH, hostRoute, machineQuery } from '../src/adapters/autodl-api.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { testConfig } from './fixtures/config.mjs';
import { AppError } from '../src/errors.mjs';
import { candidateReasons, selectCandidate } from '../src/matching.mjs';
// 快速扫描（接口）：页面替身只返回合成主机列表，不连接 AutoDL。
const GB = 1024 ** 3;
const machine = (id, idle, extra = {}) => ({ machine_id: id, machine_alias: id + '机', region_sign: 'bj-B1', gpu_name: 'RTX 5090', gpu_idle_num: idle, gpu_number: 8,
  on_line: 1, max_instance_num: 8, binding_instance_num: 0, driver_version: '580.76.05', highest_cuda_version: '13.0', chip_corp: 'nvidia',
  max_data_disk_expand_size: 500 * GB, machine_sku_info: [{ current_price: 3240 }], ...extra });
const config = (extra = {}) => testConfig({ gpuModel: 'RTX 5090', cuda: '12.8', imagePath: ['PyTorch', '2.8.0', '3.12(ubuntu22.04)', '12.8'],
  pricePolicy: 'official', regions: ['北京B区'], scanMethod: 'api', ...extra });
const REGION_ROWS = [{ region_name: '北京B区', region_sign: 'bj-B1' }, { region_name: '北京B区', region_sign: 'bj-B2' }, { region_name: '西北B区', region_sign: 'west-B' }];

function fastAdapter(machines, { sortWorks = true, fail = () => false, regions = REGION_ROWS } = {}) {
  const adapter = new AutoDLBrowserAdapter('unused-isolated-api-scan-profile');
  const calls = [], pageCalls = [];
  adapter.apiGapMs = 0;
  adapter.page = { url: () => 'https://www.autodl.com/create', isClosed: () => false, evaluate: async (fn, args) => {
    calls.push(args);
    if (fail(args, calls)) return { ok: false, error: 'HTTP', status: 502, ms: 3 };
    if (args.path === REGION_LIST) return { ok: true, ms: 2, data: regions };
    assert.equal(args.path, MACHINE_LIST); assert.equal(args.method, 'POST');
    const { page_index, page_size, gpu_idle_type, region_sign_list, gpu_type_name } = args.body;
    let list = machines.filter(row => region_sign_list.includes(row.region_sign) && gpu_type_name.includes(row.gpu_name));
    if (gpu_idle_type === 'desc' && sortWorks) list = [...list].sort((a, b) => b.gpu_idle_num - a.gpu_idle_num);
    return { ok: true, ms: 5, data: { list: list.slice((page_index - 1) * page_size, page_index * page_size), result_total: list.length } };
  } };
  adapter.goto = async () => { throw Error('页面已在 AutoDL，不应重新打开'); };
  adapter.probeRound = async (t, options) => { pageCalls.push(options); return { source: null, hosts: [], summary: '页面扫描（替身）', scope: options.scope, complete: true, timing: {} }; };
  return { adapter, calls, pageCalls, listCalls: () => calls.filter(call => call.path === MACHINE_LIST) };
}
const busy = count => Array.from({ length: count }, (_, i) => machine('h' + i, 0));
// 迁移克隆：源实例在北京B区的 src1机，克隆页地址给出源数据盘 200 GB、源环境 CUDA 12.8（合成数据）。
const SOURCE = { id: 'synthetic-source', region: '北京B区', hostNumber: 'src1机', gpuModel: 'RTX 4090', gpuCount: 1, stopped: true, running: false };
const CLONE_SOURCE = { ...SOURCE, extraDiskGB: 200, sourceCuda: '12.8' };
const cloneUrl = ({ id = 'synthetic-source', copy = true, expandGB = 200, cuda = '12.8' } = {}) => 'https://www.autodl.com/cloneInstance?'
  + new URLSearchParams({ id, copy_data_disk: copy ? '1' : '', expand_size: String(expandGB * GB), use_address: '', image_cuda: cuda });
const cloneTask = (extra = {}) => ({ id: 'synthetic-task', config: config({ mode: 'clone', copyDataDisk: true, ...extra }) });
// cache 为 null 时内存中没有克隆页地址；openClone 替身只记录调用，代替实例列表 → 更多 → 克隆实例 → 继续。
function cloneAdapter(machines, { cache = {}, ...options } = {}) {
  const harness = fastAdapter(machines, options), opened = [];
  harness.adapter.openClone = async t => { opened.push(t.id); return { ...CLONE_SOURCE }; };
  if (cache) harness.adapter.cloneCache = { key: 'synthetic-task|synthetic-source|true', url: cloneUrl(), info: SOURCE, at: Date.now(), ...cache };
  return { ...harness, opened };
}

test('扫描方式：新建与迁移克隆表单可选快速扫描；未指定时保持读页面', () => {
  assert.equal(testConfig({}).scanMethod, 'page');
  assert.equal(config().scanMethod, 'api');
  assert.equal(testConfig({ mode: 'clone', scanMethod: 'api' }).scanMethod, 'api');
  assert.equal(testConfig({ mode: 'clone' }).scanMethod, 'page');
  assert.throws(() => config({ scanMethod: 'fast' }), /扫描方式无效/);
});
test('快速检查：按空闲从多到少只读第一页 100 台，不记作完整检查；地区列表缓存，之后每轮 1 次请求', async () => {
  const { adapter, calls, pageCalls, listCalls } = fastAdapter(busy(314));
  const observation = await adapter.probe({ config: config() }, { scope: 'first-page' });
  assert.equal(pageCalls.length, 0); assert.equal(observation.method, 'api');
  assert.deepEqual(calls.map(call => call.path), [REGION_LIST, MACHINE_LIST]);
  const body = listCalls()[0].body;
  assert.deepEqual(body.region_sign_list, ['bj-B1', 'bj-B2']); assert.deepEqual(body.gpu_type_name, ['RTX 5090']);
  assert.equal(body.gpu_idle_type, 'desc'); assert.equal(body.default_order, false); assert.equal(body.page_size, 100); assert.equal(body.gpu_idle_num, 1);
  assert.equal(observation.hosts.length, 100); assert.equal(observation.complete, false);
  // 第一轮另有 1 次地区列表请求。
  assert.match(observation.summary, /快速检查（接口，按空闲排序读前 100 台）.*2 次请求.*其余主机在完整检查时读取/);
  // 只读了一部分主机：只写读到的主机数，不写卡数，免得和型号菜单的总卡数对不上。
  assert.match(observation.summary, /北京B区（100 台主机），/); assert.doesNotMatch(observation.summary, /张卡/);
  // 地区列表缓存 10 分钟，下一轮只请求主机列表。
  await adapter.probe({ config: config() }, { scope: 'first-page' });
  assert.equal(calls.filter(call => call.path === REGION_LIST).length, 1);
});
test('快速检查找到空闲够数且条件符合的主机：返回带地区代码的候选；单台主机地址只校验格式，准备时不打开', async () => {
  const machines = [...busy(150), machine('free1', 2, { region_sign: 'bj-B2' }), machine('oldcuda', 3, { highest_cuda_version: '12.4' })];
  const { adapter } = fastAdapter(machines);
  const observation = await adapter.probe({ config: config() }, { scope: 'first-page' });
  const free = observation.hosts.find(host => host.id === 'free1');
  assert.equal(free.region, '北京B区'); assert.equal(free.sign, 'bj-B2'); assert.equal(free.available, 2);
  assert.match(observation.summary, /找到合格候选/);
  assert.equal(hostRoute(free, 1), '/create/bj-B2/free1/1/payg'); assert.ok(CREATE_PATH.test(hostRoute(free, 1)));
  assert.ok(CREATE_PATH.test('/create') && CREATE_PATH.test('/create/'));
  for (const path of ['/create/bj-B2/free1/1/daily', '/create/../x/1/payg', '/console/instance/list', '/create/bj-B2/free1/1/payg/extra'])
    assert.equal(CREATE_PATH.test(path), false, path);
  assert.equal(hostRoute({ sign: 'bj B2', id: 'free1' }, 1), null); assert.equal(hostRoute({ sign: 'bj-B2', id: 'free1' }, '1'), null);
  // 最近被拒绝的主机不算命中。
  const cooled = await fastAdapter(machines).adapter.probe({ config: config() }, { scope: 'first-page', skip: host => host.id === 'free1' });
  assert.doesNotMatch(cooled.summary, /找到合格候选/);
});
test('完整检查：按默认顺序读完全部主机（每页 100 台）；服务器没有真正按空闲排序时，快速轮次漏掉的主机由完整检查读到', async () => {
  const full = fastAdapter(busy(314));
  const observation = await full.adapter.probe({ config: config() }, { scope: 'full' });
  assert.equal(full.listCalls().length, 4); assert.equal(observation.hosts.length, 314); assert.equal(observation.complete, true);
  assert.ok(full.listCalls().every(call => call.body.default_order === true && call.body.gpu_idle_type === ''));
  assert.match(observation.summary, /完整检查（接口）.*5 次请求.*均已读取/);
  // 读完全部主机时写出卡数（314 台 × 8 卡），可与 AutoDL 型号菜单括号里的总卡数对照。
  assert.match(observation.summary, /北京B区（314 台主机，2512 张卡）/);
  // 服务器没有真正按空闲排序：快速轮次只读第一页 100 台、不记作完整检查，后页的空闲主机由完整检查读到。
  const unsorted = fastAdapter([machine('first', 0), machine('second', 0), ...busy(120), machine('late', 2)], { sortWorks: false });
  const result = await unsorted.adapter.probe({ config: config() }, { scope: 'first-page' });
  assert.equal(result.hosts.length, 100); assert.equal(result.complete, false);
  assert.equal(result.hosts.some(host => host.id === 'late'), false); assert.match(result.summary, /其余主机在完整检查时读取/);
  const later = await unsorted.adapter.probe({ config: config() }, { scope: 'full' });
  assert.ok(later.hosts.some(host => host.id === 'late')); assert.match(later.summary, /找到合格候选/);
  // 顺序碰巧看起来是从多到少（服务器其实没排序）：快速轮次只看到第一批，不记作完整检查，交给定期的完整检查。
  const lucky = fastAdapter([...busy(130), machine('late', 2)], { sortWorks: false });
  const quick = await lucky.adapter.probe({ config: config() }, { scope: 'first-page' });
  assert.equal(quick.hosts.some(host => host.id === 'late'), false); assert.equal(quick.complete, false);
  const fullRound = await lucky.adapter.probe({ config: config() }, { scope: 'full' });
  assert.equal(fullRound.hosts.some(host => host.id === 'late'), true);
  // 按页面显示的空闲数判断（离线、实例数已满按 0）：离线主机原值虽大也不算候选，空闲够数的主机照常命中。
  const shown = fastAdapter([machine('free', 2), machine('offline', 5, { on_line: 4 }), ...busy(40)], { sortWorks: false });
  const shownRound = await shown.adapter.probe({ config: config() }, { scope: 'first-page' });
  assert.doesNotMatch(shownRound.summary, /顺序不对/); assert.match(shownRound.summary, /找到合格候选/);
  // 一批读到了全部主机，但找到候选的一轮不记作完整检查，摘要也不这样写。
  assert.match(shownRound.summary, /^快速检查（接口）已读到全部主机：/); assert.equal(shownRound.complete, false);
});
test('快速检查一批就读到全部主机（不超过 100 台）：写明记作完整检查，并写出卡数；有主机读不出总卡数时不写卡数', async () => {
  const { adapter } = fastAdapter([...busy(57), machine('four', 0, { gpu_number: 4 })]);
  const observation = await adapter.probe({ config: config() }, { scope: 'first-page' });
  assert.equal(observation.hosts.length, 58); assert.equal(observation.complete, true);
  assert.match(observation.summary, /^快速检查（接口）已读到全部主机，记作完整检查：RTX 5090 × 1，北京B区（58 台主机，460 张卡），共读取 58 台主机，2 次请求/);
  assert.match(observation.summary, /；所选地区的主机均已读取，未找到符合条件的主机$/);
  // 卡数按各主机的 GPU 数相加；有一台读不出时这一组不写卡数，免得少算。
  const unknown = fastAdapter([...busy(3), machine('blank', 0, { gpu_number: '' })]);
  const blank = await unknown.adapter.probe({ config: config() }, { scope: 'full' });
  assert.match(blank.summary, /^完整检查（接口）：.*北京B区（4 台主机），/); assert.doesNotMatch(blank.summary, /张卡/);
});
test('接口出错时本轮不改读页面：报出原因，引擎按出错退避后下一轮照常用接口读，不会暂停快速扫描', async () => {
  const { adapter, pageCalls, listCalls } = fastAdapter(busy(10), { fail: args => args.path === MACHINE_LIST });
  for (let round = 1; round <= 4; round++) {
    // 可重试且不限次数：引擎记一次出错、按次数退避，不转为需要处理。
    await assert.rejects(adapter.probe({ config: config() }, { scope: 'first-page' }), error => error.code === 'API_SCAN_FAILED' && error.retryable === true
      && error.maxRetries === undefined && error.message === '快速扫描本轮没读出主机列表（接口返回 HTTP 502），不改读页面；下一轮继续用接口读');
    assert.equal(listCalls().length, round);
  }
  assert.equal(pageCalls.length, 0);
  // 地区列表缺少所选地区：同样本轮不扫描，不读页面。
  const missing = fastAdapter(busy(3), { regions: [{ region_name: '西北B区', region_sign: 'west-B' }] });
  await assert.rejects(missing.adapter.probe({ config: config() }, { scope: 'full' }), /快速扫描本轮没读出主机列表（接口地区列表里没有 北京B区）/);
  assert.equal(missing.pageCalls.length, 0);
});
test('有价格上限而读页面的快速扫描任务按引擎给的页面范围（每轮完整检查的任务平时只读首页）；接口出错时不读页面；接口正常时照常读完全部主机', async () => {
  const failing = fastAdapter(busy(10), { fail: args => args.path === MACHINE_LIST });
  await assert.rejects(failing.adapter.probe({ config: config() }, { scope: 'full', pageScope: 'first-page' }), { code: 'API_SCAN_FAILED' });
  assert.equal(failing.pageCalls.length, 0);
  // 有价格上限的快速扫描任务读页面：按页面范围只读首页，不翻完全部页。
  const limits = fastAdapter(busy(3));
  await limits.adapter.probe({ config: config({ pricePolicy: 'limits' }) }, { scope: 'full', pageScope: 'first-page' });
  assert.equal(limits.calls.length, 0); assert.equal(limits.pageCalls[0].scope, 'first-page');
  // 只读页面的任务按扫描范围（引擎给的两个范围本来相同，这里故意不同）。
  const page = fastAdapter(busy(3));
  await page.adapter.probe({ config: config({ scanMethod: 'page' }) }, { scope: 'full', pageScope: 'first-page' });
  assert.equal(page.calls.length, 0); assert.equal(page.pageCalls[0].scope, 'full');
  // 接口正常：每轮完整检查读完全部主机，记作完整检查。
  const ok = fastAdapter(busy(150));
  const observation = await ok.adapter.probe({ config: config() }, { scope: 'full', pageScope: 'first-page' });
  assert.equal(ok.pageCalls.length, 0); assert.equal(observation.hosts.length, 150); assert.equal(observation.complete, true);
  assert.match(observation.summary, /^完整检查（接口）：/);
});
test('读页面的任务、未指定扫描方式的旧迁移克隆任务不调用接口', async () => {
  const page = fastAdapter(busy(3));
  await page.adapter.probe({ config: config({ scanMethod: 'page' }) }, { scope: 'full' });
  const clone = fastAdapter(busy(3));
  await clone.adapter.probe({ id: 'synthetic-task', config: testConfig({ mode: 'clone', pricePolicy: 'official' }) }, { scope: 'full' });
  assert.equal(page.calls.length + clone.calls.length, 0); assert.equal(page.pageCalls.length + clone.pageCalls.length, 2);
});
test('多地区、多型号一次请求：按地区代码归类主机，型号列表一起查询', async () => {
  const machines = [machine('a', 0), machine('b', 0, { region_sign: 'west-B' }), machine('c', 1, { region_sign: 'west-B', gpu_name: 'RTX 4090', gpu_number: 4 })];
  const { adapter, listCalls } = fastAdapter(machines);
  const observation = await adapter.probe({ config: config({ regions: ['北京B区', '西北B区'], gpuModels: ['RTX 5090', 'RTX 4090'] }) }, { scope: 'full' });
  assert.equal(listCalls().length, 1);
  assert.deepEqual(listCalls()[0].body.region_sign_list, ['bj-B1', 'bj-B2', 'west-B']); assert.deepEqual(listCalls()[0].body.gpu_type_name, ['RTX 5090', 'RTX 4090']);
  assert.deepEqual(observation.hosts.map(host => [host.id, host.region]), [['a', '北京B区'], ['b', '西北B区'], ['c', '西北B区']]);
  assert.match(observation.summary, /北京B区 \/ RTX 5090（1 台主机，8 张卡）、北京B区 \/ RTX 4090（0 台主机，0 张卡）、西北B区 \/ RTX 5090（1 台主机，8 张卡）、西北B区 \/ RTX 4090（1 台主机，4 张卡）/);
  assert.equal(machineQuery({ signs: ['x'], model: 'M', gpuCount: 2 }).gpu_type_name[0], 'M');
});
test('快速扫描的候选也打开普通创建页准备提交：只列一台主机的地址会隐藏地区、型号和卡数筛选', async () => {
  const adapter = new AutoDLBrowserAdapter('unused-isolated-api-scan-profile'), opened = [];
  adapter.startBaseline = async () => ({ navigatedAt: Date.now(), collect: async () => [], close: async () => {} });
  adapter.page = { url: () => 'https://www.autodl.com/create', isClosed: () => false };
  adapter.goto = async url => { opened.push(url); throw Error('合成：只记录打开的地址'); };
  const candidate = { id: 'free1', sign: 'bj-B2', region: '北京B区', gpuModel: 'RTX 5090' };
  await assert.rejects(adapter.prepare({ id: 'synthetic-task', config: config() }, candidate, null), /只记录打开的地址/);
  assert.deepEqual(opened, ['https://www.autodl.com/create']);
  // 迁移克隆的候选照常打开克隆页（有效期内的克隆页地址或实例列表的克隆菜单），不打开新建页。
  const clone = new AutoDLBrowserAdapter('unused-isolated-api-scan-profile'), steps = [];
  clone.startBaseline = adapter.startBaseline; clone.page = adapter.page;
  clone.goto = async url => { steps.push(url); throw Error('不应打开新建页'); };
  clone.openClone = async () => { steps.push('openClone'); throw Error('合成：只记录打开克隆页'); };
  await assert.rejects(clone.prepare(cloneTask(), { ...candidate, number: 'free1机' }, CLONE_SOURCE), /只记录打开克隆页/);
  assert.deepEqual(steps, ['openClone']);
});

test('接口字段缺失或改名：本轮报出原因、不读页面，不当作“无合格主机”', async () => {
  for (const extra of [{ machine_sku_info: [] }, { max_instance_num: undefined }, { driver_version: undefined }, { highest_cuda_version: undefined }, { gpu_idle_num: undefined }]) {
    const { adapter, pageCalls } = fastAdapter(busy(5).map(row => ({ ...row, ...extra })));
    await assert.rejects(adapter.probe({ config: config() }, { scope: 'full' }),
      error => error.code === 'API_SCAN_FAILED' && /^快速扫描本轮没读出主机列表（接口返回的主机缺少/.test(error.message), JSON.stringify(extra));
    assert.equal(pageCalls.length, 0, JSON.stringify(extra));
  }
});
test('有价格上限的任务读页面：接口价格未含会员折扣', async () => {
  const { adapter, calls, pageCalls } = fastAdapter(busy(3));
  await adapter.probe({ config: config({ pricePolicy: 'limits' }) }, { scope: 'full' });
  assert.equal(calls.length, 0); assert.equal(pageCalls.length, 1);
  // 迁移克隆同样读页面，也不另读源实例（读页面的一轮自己打开克隆页）。
  const clone = cloneAdapter(busy(3));
  await clone.adapter.probe(cloneTask({ pricePolicy: 'limits' }), { scope: 'full' });
  assert.equal(clone.calls.length, 0); assert.equal(clone.pageCalls.length, 1); assert.deepEqual(clone.opened, []);
});
test('任务的地区不在接口地区列表里：每轮报出原因并重新读地区列表，不读页面', async () => {
  const { adapter, pageCalls, calls } = fastAdapter(busy(3), { regions: [{ region_name: '西北B区', region_sign: 'west-B' }] });
  for (let i = 0; i < 3; i++) await assert.rejects(adapter.probe({ config: config() }, { scope: 'first-page' }), { code: 'API_SCAN_FAILED' });
  assert.equal(pageCalls.length, 0);
  assert.equal(calls.filter(call => call.path === REGION_LIST).length, 3); assert.equal(calls.filter(call => call.path === MACHINE_LIST).length, 0);
});
test('请求途中页面跳转：本轮报出原因，不读页面', async () => {
  const { adapter, pageCalls } = fastAdapter(busy(3), { fail: args => {
    if (args.path === MACHINE_LIST) throw Error('page.evaluate: Execution context was destroyed, most likely because of a navigation');
    return false; } });
  await assert.rejects(adapter.probe({ config: config() }, { scope: 'full' }),
    error => error.code === 'API_SCAN_FAILED' && /^快速扫描本轮没读出主机列表（请求时页面跳转或刷新）/.test(error.message));
  assert.equal(pageCalls.length, 0);
});
test('接口没有返回总数：读到空页才算读完，快速轮次不记作完整检查', async () => {
  const { adapter, listCalls } = fastAdapter(busy(150));
  const evaluate = adapter.page.evaluate;
  adapter.page.evaluate = async (fn, args) => {
    const result = await evaluate(fn, args);
    if (result?.data && !Array.isArray(result.data)) delete result.data.result_total;
    return result;
  };
  const full = await adapter.probe({ config: config() }, { scope: 'full' });
  assert.equal(full.hosts.length, 150); assert.equal(full.complete, true); assert.equal(listCalls().length, 3);
  const quick = await adapter.probe({ config: config() }, { scope: 'first-page' });
  assert.equal(quick.complete, false);
});
test('完整轮次读到的台数少于接口报的总数（翻页途中列表有变动）：照常用读到的主机找候选和接口下单，写明读到多少台，不记作完整检查', async () => {
  // 166 台分两页读；读完第一页后最前面多上架一台：第二页从原来的第 100 台开始（与第一页重复一台），接口报 167 台，去重后读到 166 台。
  const shifted = idle => {
    const machines = Array.from({ length: 166 }, (_, i) => machine('h' + i, i === 120 ? idle : 0));
    const harness = fastAdapter(machines), evaluate = harness.adapter.page.evaluate;
    harness.adapter.page.evaluate = async (fn, args) => {
      const result = await evaluate(fn, args);
      if (args.path === MACHINE_LIST && args.body.page_index === 1) machines.unshift(machine('new0', 0));
      return result;
    };
    return harness;
  };
  const hit = shifted(2), t = { id: 'synthetic-task', config: config({ action: 'execute', paidConsent: true }) };
  const observation = await hit.adapter.probe(t, { scope: 'full' });
  assert.equal(hit.pageCalls.length, 0); assert.equal(observation.method, 'api'); assert.equal(observation.complete, false);
  assert.equal(observation.hosts.length, 166); assert.equal(selectCandidate(observation.hosts, t.config, null)?.id, 'h120');
  assert.match(observation.summary, /^完整检查（接口，读到 166 \/ 167 台）：RTX 5090 × 1，北京B区（166 台主机），共读取 166 台主机，3 次请求，.*；找到合格候选，立即核验配置报价$/);
  // 接口下单照常可用：这一轮读到的主机数据留给下单准备。
  assert.equal(hit.adapter.apiRows.taskId, t.id); assert.equal(hit.adapter.apiRows.rows.size, 166);
  // 没找到候选：写明下一轮重新读取；读到的不是全部，不写卡数。
  const miss = shifted(0), empty = await miss.adapter.probe({ config: config() }, { scope: 'full' });
  assert.equal(empty.complete, false); assert.equal(miss.pageCalls.length, 0); assert.doesNotMatch(empty.summary, /张卡/);
  assert.match(empty.summary, /^完整检查（接口，读到 166 \/ 167 台）：.*；读到的主机里没有符合条件的，下一轮重新读取$/);
  // 主机太多、读到单轮请求上限（地区列表 1 次 + 主机列表 19 页）：同样用读到的 1900 台。
  const many = fastAdapter(busy(2000)), capped = await many.adapter.probe({ config: config() }, { scope: 'full' });
  assert.equal(capped.hosts.length, 1900); assert.equal(capped.complete, false); assert.equal(many.pageCalls.length, 0);
  assert.match(capped.summary, /^完整检查（接口，达到单轮请求上限，读到 1900 \/ 2000 台）：/);
});
test('专用浏览器还没打开 AutoDL 页面（例如刚启动）：先打开新建页（同时核对登录），不读页面上的主机，接着用接口读', async () => {
  const { adapter, calls, pageCalls } = fastAdapter(busy(3)), opened = [];
  let url = 'about:blank';
  adapter.page.url = () => url;
  adapter.goto = async target => { opened.push(target); await new Promise(resolve => setTimeout(resolve, 120)); url = target; };
  const observation = await adapter.probe({ config: config() }, { scope: 'full' });
  assert.deepEqual(opened, ['https://www.autodl.com/create']); assert.equal(pageCalls.length, 0);
  assert.equal(observation.method, 'api'); assert.equal(calls.length, 2); assert.equal(observation.complete, true);
  // 打开页面的时间单独写出，不算进接口用时。
  assert.match(observation.summary, /（另用 0\.[1-9] 秒打开 AutoDL 新建页）/); assert.ok(observation.timing.openMs >= 100 && observation.timing.scanMs < observation.timing.openMs);
  // 打开时登录已失效或要人工验证：照常报给用户（引擎转为需要处理），不调用接口。
  const expired = fastAdapter(busy(3));
  expired.adapter.page.url = () => 'about:blank';
  expired.adapter.goto = async () => { throw new AppError('LOGIN_REQUIRED', '合成：AutoDL 登录已失效'); };
  await assert.rejects(expired.adapter.probe({ config: config() }, { scope: 'full' }), { code: 'LOGIN_REQUIRED' });
  assert.equal(expired.calls.length + expired.pageCalls.length, 0);
});
test('接口说没有登录信息或登录已失效：打开新建页按页面核对登录；页面要登录时照常报给用户，页面正常时只算本轮没读出', async () => {
  for (const [path, reply, reason] of [[REGION_LIST, { ok: false, error: 'NO_TOKEN', ms: 0 }, '地区列表：专用浏览器里没有 AutoDL 登录信息'],
    [MACHINE_LIST, { ok: false, error: 'CODE', code: 'AuthorizeFailed', msg: '', ms: 3 }, 'AutoDL 登录已失效']]) {
    const { adapter, pageCalls } = fastAdapter(busy(3)), opened = [], evaluate = adapter.page.evaluate;
    adapter.page.evaluate = async (fn, args) => args.path === path ? reply : evaluate(fn, args);
    adapter.goto = async target => { opened.push(target); throw new AppError('LOGIN_REQUIRED', '合成：请登录 AutoDL'); };
    await assert.rejects(adapter.probe({ config: config() }, { scope: 'full' }), { code: 'LOGIN_REQUIRED' }, path);
    assert.deepEqual(opened, ['https://www.autodl.com/create'], path); assert.equal(pageCalls.length, 0, path);
    adapter.goto = async target => { opened.push(target); };
    await assert.rejects(adapter.probe({ config: config() }, { scope: 'full' }),
      error => error.code === 'API_SCAN_FAILED' && error.message === '快速扫描本轮没读出主机列表（' + reason + '），不改读页面；下一轮继续用接口读', path);
    assert.equal(opened.length, 2, path); assert.equal(pageCalls.length, 0, path);
  }
  // 其他接口错误不打开页面（替身的 goto 会报错）。
  const other = fastAdapter(busy(3), { fail: args => args.path === MACHINE_LIST });
  await assert.rejects(other.adapter.probe({ config: config() }, { scope: 'full' }), { code: 'API_SCAN_FAILED' });
});

test('迁移克隆的快速扫描：克隆页地址有效时直接读地址里的源实例信息，不打开页面；只查源地区，排除源主机，按数据盘容量和源环境 CUDA 筛选', async () => {
  const machines = [machine('src1', 4), machine('small', 4, { max_data_disk_expand_size: 100 * GB }), machine('oldcuda', 4, { highest_cuda_version: '12.4' }),
    machine('noalias', 4, { machine_alias: '' }), machine('other', 4, { region_sign: 'west-B' }), machine('good', 2, { region_sign: 'bj-B2' })];
  const { adapter, pageCalls, listCalls, opened } = cloneAdapter(machines);
  const t = cloneTask(), observation = await adapter.probe(t, { scope: 'full' });
  assert.equal(pageCalls.length, 0); assert.deepEqual(opened, []); assert.equal(observation.method, 'api');
  assert.deepEqual(observation.source, CLONE_SOURCE);
  assert.deepEqual(listCalls()[0].body.region_sign_list, ['bj-B1', 'bj-B2']); assert.deepEqual(listCalls()[0].body.gpu_type_name, ['RTX 5090']);
  assert.equal(observation.hosts.some(host => host.id === 'other'), false);
  assert.equal(selectCandidate(observation.hosts, t.config, observation.source)?.id, 'good');
  for (const [id, reason] of [['src1', '源主机'], ['small', '数据盘容量不足'], ['oldcuda', '驱动/CUDA 不兼容或未知'], ['noalias', '主机号未知，无法确认不是源主机']])
    assert.ok(candidateReasons(observation.hosts.find(host => host.id === id), t.config, observation.source).includes(reason), id);
  assert.match(observation.summary, /完整检查（接口）.*找到合格候选/);
  assert.doesNotMatch(observation.summary, /打开克隆页/);
  // 只剩源主机等不合格主机：读完全部主机，记作完整检查，不当作命中。
  const none = cloneAdapter(machines.filter(row => row.machine_id !== 'good'));
  const empty = await none.adapter.probe(cloneTask(), { scope: 'full' });
  assert.doesNotMatch(empty.summary, /找到合格候选/); assert.equal(empty.complete, true);
});
test('迁移克隆：内存中没有克隆页地址、已过期或与任务不符时，照常走克隆菜单打开克隆页读取源实例，再用接口扫描', async () => {
  // 复制数据盘时 1 分钟到 10 分钟之间先用实例列表接口核对源数据盘（见 api-clone-order.test.mjs），超过 10 分钟才重开。
  for (const [label, cache, extra] of [['没有缓存', null, {}], ['超过 10 分钟', { at: Date.now() - 11 * 60000 }, {}],
    ['地址里的源实例不同', { url: cloneUrl({ id: 'other-source' }) }, {}], ['数据盘选项不同', {}, { copyDataDisk: false }]]) {
    const { adapter, pageCalls, opened } = cloneAdapter([machine('good', 2)], { cache });
    const observation = await adapter.probe(cloneTask(extra), { scope: 'full' });
    assert.deepEqual(opened, ['synthetic-task'], label); assert.equal(pageCalls.length, 0, label);
    assert.deepEqual(observation.source, CLONE_SOURCE, label); assert.equal(observation.method, 'api', label);
  }
  // 不复制数据盘时克隆页地址沿用约 10 分钟：2 分钟前读到的地址直接使用。
  const kept = cloneAdapter([machine('good', 2)], { cache: { key: 'synthetic-task|synthetic-source|false', url: cloneUrl({ copy: false }), at: Date.now() - 2 * 60000 } });
  const observation = await kept.adapter.probe(cloneTask({ copyDataDisk: false }), { scope: 'full' });
  assert.deepEqual(kept.opened, []); assert.equal(observation.source.sourceCuda, '12.8');
});
test('迁移克隆读源实例出错照常报告：不调用接口，也不读页面', async () => {
  const cases = [['源实例未关机', new AppError('SOURCE_UNAVAILABLE', '克隆要求源实例已关机'), 'SOURCE_UNAVAILABLE'],
    ['打开克隆页超时', Object.assign(new Error('Timeout 30000ms exceeded'), { name: 'TimeoutError' }), 'PAGE_TIMEOUT']];
  for (const [label, error, code] of cases) {
    const { adapter, calls, pageCalls } = cloneAdapter([machine('good', 2)], { cache: null });
    adapter.openClone = async () => { throw error; };
    await assert.rejects(adapter.probe(cloneTask(), { scope: 'full' }), e => e.code === code, label);
    assert.equal(calls.length + pageCalls.length, 0, label);
  }
  // 克隆页地址里没有源环境 CUDA：与读页面相同，报告原因，不当作接口失败。
  const { adapter } = cloneAdapter([machine('good', 2)], { cache: { url: cloneUrl({ cuda: '' }) } });
  await assert.rejects(adapter.probe(cloneTask(), { scope: 'full' }), e => e.code === 'CUDA_SOURCE');
});
test('迁移克隆：源环境 CUDA 低于 12.8 时不查询 Blackwell 型号，摘要写明已跳过；所选型号都不兼容时报环境 CUDA 不兼容', async () => {
  const machines = [machine('b1', 2), machine('a1', 2, { gpu_name: 'RTX 4090' })];
  const { adapter, listCalls } = cloneAdapter(machines, { cache: { url: cloneUrl({ cuda: '12.1' }) } });
  const t = cloneTask({ gpuModels: ['RTX 5090', 'RTX 4090'] }), observation = await adapter.probe(t, { scope: 'full' });
  assert.deepEqual(listCalls()[0].body.gpu_type_name, ['RTX 4090']);
  assert.deepEqual(observation.hosts.map(host => host.id), ['a1']);
  assert.match(observation.summary, /北京B区 \/ RTX 5090（与源环境 CUDA 不兼容，已跳过）、北京B区 \/ RTX 4090（1 台主机，8 张卡）/);
  assert.equal(selectCandidate(observation.hosts, t.config, observation.source)?.id, 'a1');
  // 只选了 Blackwell 型号：读源实例时就报环境 CUDA 不兼容（与读页面相同，引擎转为需要处理），不调用主机列表接口，也不读页面。
  const blackwell = cloneAdapter(machines, { cache: { url: cloneUrl({ cuda: '12.1' }) } });
  await assert.rejects(blackwell.adapter.probe(cloneTask(), { scope: 'full' }), error => error.code === 'CUDA_ARCH' && error.retryable !== true);
  assert.equal(blackwell.calls.length + blackwell.pageCalls.length, 0);
  // 接口扫描直接拿到不兼容的源实例时也报 CUDA_ARCH，不当作接口没读出。
  await assert.rejects(blackwell.adapter.apiProbe(cloneTask(), { source: { ...CLONE_SOURCE, sourceCuda: '12.1' } }),
    error => error.code === 'CUDA_ARCH' && /^所选型号（RTX 5090）都与源环境 CUDA 12\.1 不兼容/.test(error.message));
  assert.equal(blackwell.calls.length, 0);
});
test('迁移克隆接口出错：本轮报出原因，不读页面；重新打开克隆页时摘要写明耗时', async () => {
  const { adapter, pageCalls } = cloneAdapter(busy(3), { fail: args => args.path === MACHINE_LIST });
  await assert.rejects(adapter.probe(cloneTask(), { scope: 'first-page' }),
    error => error.code === 'API_SCAN_FAILED' && /^快速扫描本轮没读出主机列表（接口返回 HTTP 502），不改读页面/.test(error.message));
  assert.equal(pageCalls.length, 0);
  // 克隆菜单走了约 0.2 秒（替身）：接口用时之外单独写出，不算进接口用时。
  const slow = cloneAdapter([machine('good', 2)], { cache: null });
  slow.adapter.openClone = async () => { await new Promise(resolve => setTimeout(resolve, 200)); return { ...CLONE_SOURCE }; };
  const opened = await slow.adapter.probe(cloneTask(), { scope: 'full' });
  assert.match(opened.summary, /（另用 0\.[2-9] 秒打开克隆页读取源实例）/); assert.ok(opened.timing.openMs >= 150 && opened.timing.totalMs >= opened.timing.openMs);
});
// 新建页预热的替身：只记录打开页面和选筛选的步骤；文档编号变了表示页面被刷新或跳走过。
function warmAdapter(machines, { sortable = true } = {}) {
  const harness = fastAdapter(machines), steps = [], page = harness.adapter.page;
  let documentAt = 1;
  Object.assign(harness.adapter, {
    goto: async url => { steps.push('goto ' + url); documentAt++; },
    captureResourceForm: async () => ({ page, url: page.url(), documentAt }),
    radio: async name => { steps.push('radio ' + name); },
    selectModel: async model => { steps.push('model ' + model); },
    idleSortable: async () => sortable,
  });
  return { ...harness, steps, refresh: () => { documentAt++; } };
}
const warmTask = (extra = {}) => ({ id: 'synthetic-task', config: config({ action: 'execute', paidConsent: true, regions: ['北京B区', '西北B区'], ...extra }) });
const watchRound = { scope: 'full', prewarm: true };
test('新建页预热：自动创建任务本轮没找到卡时打开新建页、选好第一个地区和型号，之后沿用；页面关闭、跳走、刷新，表头不能排序或出错时 10 分钟内不再预热', async () => {
  const { adapter, steps, refresh } = warmAdapter(busy(3)), task = warmTask();
  const first = await adapter.probe(task, watchRound);
  assert.deepEqual(steps, ['goto https://www.autodl.com/create', 'radio 按量计费', 'radio 北京B区', 'model RTX 5090', 'radio 1']);
  assert.match(first.summary, /未找到符合条件的主机；已预热新建页（用时 \d+\.\d 秒）：找到卡后直接在这页核对并提交$/);
  assert.equal(adapter.warm.taskId, task.id); assert.equal(first.complete, true);
  // 之后没找到卡的轮次直接沿用：不再打开页面，日志也不再写。
  const second = await adapter.probe(task, watchRound);
  assert.equal(steps.length, 5); assert.doesNotMatch(second.summary, /预热/);
  // 页面刷新或跳走过（别的任务在用、手动操作）：不再沿用，10 分钟内不再预热。
  refresh();
  assert.match((await adapter.probe(task, watchRound)).summary, /；预热的新建页已关闭、跳走或刷新，10 分钟内不再预热$/);
  assert.equal(adapter.warm, null);
  await adapter.probe(task, watchRound); assert.equal(steps.length, 5);
  const unsortable = warmAdapter(busy(3), { sortable: false });
  assert.match((await unsortable.adapter.probe(task, watchRound)).summary, /；新建页上没有可排序的「空闲GPU」表头，没有预热，10 分钟内不再预热$/);
  const failing = warmAdapter(busy(3));
  failing.adapter.goto = async () => { throw new AppError('NETWORK', '合成：AutoDL 页面暂时无法加载', { retryable: true }); };
  const failed = await failing.adapter.probe(task, watchRound);
  assert.match(failed.summary, /；新建页预热未完成（合成：AutoDL 页面暂时无法加载），10 分钟内不再预热$/); assert.equal(failed.hosts.length, 3);
  for (const harness of [unsortable, failing]) { assert.equal(harness.adapter.warm, null); assert.ok(harness.adapter.warmPausedUntil > Date.now() + 9 * 60000); }
  // 没有库存时页面可能不给选这个卡数：照常预热，找到卡后核对时再选。
  const noCount = warmAdapter(busy(3));
  noCount.adapter.radio = async name => { noCount.steps.push('radio ' + name); if (name === '1') throw new AppError('OPTION_DISABLED', '合成：卡数选项不可用'); };
  assert.match((await noCount.adapter.probe(task, watchRound)).summary, /；已预热新建页（用时 \d+\.\d 秒）/); assert.equal(noCount.adapter.warm.taskId, task.id);
  // 登录失效等会话问题照常上报，交给引擎处理，不当作预热失败。
  const expired = warmAdapter(busy(3));
  expired.adapter.goto = async () => { throw new AppError('LOGIN_REQUIRED', '合成：AutoDL 登录已失效'); };
  await assert.rejects(expired.adapter.probe(task, watchRound), { code: 'LOGIN_REQUIRED' });
  assert.equal(expired.adapter.warm, undefined); assert.equal(expired.adapter.warmPausedUntil, undefined);
});
test('新建页预热只在快速扫描的自动创建任务、引擎监测的轮次没找到卡时做；别的任务 2 分钟内还在用的预热页面不抢', async () => {
  for (const [name, machines, task, options] of [['找到卡', [...busy(3), machine('free1', 2)], warmTask(), watchRound],
    ['仅监测', busy(3), { id: 'synthetic-task', config: config({ regions: ['北京B区', '西北B区'] }) }, watchRound],
    ['价格预览等其他调用', busy(3), warmTask(), { scope: 'full' }]]) {
    const { adapter, steps } = warmAdapter(machines), observation = await adapter.probe(task, options);
    assert.deepEqual(steps, [], name); assert.doesNotMatch(observation.summary, /预热/, name); assert.equal(adapter.warm, undefined, name);
  }
  const clone = cloneAdapter(busy(3)), cloned = await clone.adapter.probe(cloneTask({ action: 'execute', paidConsent: true }), watchRound);
  assert.doesNotMatch(cloned.summary, /预热/); assert.equal(clone.adapter.warm, undefined); assert.equal(clone.adapter.warmPausedUntil, undefined);
  const shared = warmAdapter(busy(3)), page = shared.adapter.page;
  shared.adapter.warm = { taskId: 'other-task', page, url: page.url(), documentAt: 1, seenAt: Date.now() - 60000 };
  await shared.adapter.probe(warmTask(), watchRound);
  assert.deepEqual(shared.steps, []); assert.equal(shared.adapter.warm.taskId, 'other-task');
  // 那个任务 2 分钟没来看（已暂停或结束）：由本任务重新预热。
  shared.adapter.warm.seenAt = Date.now() - 3 * 60000;
  await shared.adapter.probe(warmTask(), watchRound);
  assert.equal(shared.steps[0], 'goto https://www.autodl.com/create'); assert.equal(shared.adapter.warm.taskId, 'synthetic-task');
});
test('读页面的一轮要重开页面：清掉本任务的预热记录，不算被别处打开、不暂停预热；别的任务的预热记录不动', async () => {
  for (const [owner, kept] of [['synthetic-task', false], ['other-task', true]]) {
    const { adapter } = fastAdapter(busy(3)), page = adapter.page;
    const record = { taskId: owner, page, url: page.url(), documentAt: 1, seenAt: Date.now() };
    adapter.warm = record;
    // fastAdapter 的打开页面替身直接报错：真实的读页面流程走到重开新建页这一步就停下。
    await assert.rejects(AutoDLBrowserAdapter.prototype.probeRound.call(adapter, warmTask(), { scope: 'full' }), /不应重新打开/);
    assert.equal(adapter.warm, kept ? record : null, owner); assert.equal(adapter.warmPausedUntil, undefined, owner);
  }
});
