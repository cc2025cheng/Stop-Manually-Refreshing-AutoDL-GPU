import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { AppError } from '../src/errors.mjs';
import { previewPricing } from '../src/pricing.mjs';
import { testConfig } from './fixtures/config.mjs';
import { fakeResourceForm, rawResourceRow, syntheticFormIdentity } from './fixtures/resource-form.mjs';
// 提交前准备的编排：所有页面动作均为内存替身，只记录调用顺序，不启动浏览器、不访问 AutoDL。
const host = { id: 'synthetic-host', number: '922机', region: '北京B区', gpuModel: 'RTX 4090', available: 2, total: 8,
  driver: '570.1', maxCuda: '12.8', price: 2.18, expandableGB: 500, disabled: false };
const cloneUrl = 'https://www.autodl.com/cloneInstance?id=synthetic-source&copy_data_disk=1&expand_size=0';
function prepareAdapter({ mode = 'create', baseline = [], sourceRow = null } = {}) {
  const config = testConfig({ mode, gpuModel: 'RTX 4090', cuda: '12.8', imagePath: ['PyTorch', '2.8.0', '3.12(ubuntu22.04)', '12.8'],
    sourceId: 'synthetic-source', action: 'execute', paidConsent: true, pricePolicy: 'official' });
  const task = { id: 'synthetic-task', config };
  const calls = [], page = { closed: false, url: () => mode === 'clone' ? cloneUrl : 'https://www.autodl.com/create', isClosed: () => false,
    locator: selector => { if (selector === 'body') return { innerText: async () => '配置费用：￥2.18/时\n日常费用：￥0/日' };
      if (selector === 'label.el-checkbox') return { filter: () => ({}) }; throw Error('unexpected synthetic locator: ' + selector); },
    getByRole: () => ({ count: async () => 1, isEnabled: async () => true, evaluate: async () => false }) };
  const adapter = new AutoDLBrowserAdapter('unused-isolated-prepare-profile');
  adapter.page = page;
  const view = { rows: [rawResourceRow(host)] };
  fakeResourceForm(page, () => ({ config, ...view }));
  const record = name => async (...args) => { calls.push(name); return args; };
  Object.assign(adapter, { goto: record('goto'), openClone: async () => { calls.push('openClone'); return source; }, radio: record('radio'),
    checkPage: async () => {},
    selectModel: record('selectModel'),
    locateHost: record('locateHost'), checkbox: record('checkbox'), settle: record('settle'),
    selectImage: async () => { calls.push('selectImage'); return config.imagePath.join(' / '); },
    scanHosts: async (region, { untilId }) => { calls.push('scanHosts'); return { hosts: untilId === host.id ? [host] : [], pages: 1, exhausted: true, stalled: false, found: true }; },
    startBaseline: async () => { calls.push('baseline:start'); return { navigatedAt: Date.now(), collect: async () => { calls.push('baseline:collect'); return [...baseline, ...(sourceRow ? [sourceRow] : [])]; }, close: async () => { calls.push('baseline:close'); } }; } });
  const source = mode === 'clone' ? { id: 'synthetic-source', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1, extraDiskGB: 0, stopped: true, sourceCuda: '12.8' } : null;
  return { adapter, task, calls, page, source, view };
}
const probed = (adapter, task, extra = {}) => { adapter.probed = { taskId: task.id, region: '北京B区', model: host.gpuModel, page: adapter.page, ...syntheticFormIdentity(adapter.page.url()), at: Date.now(), ...extra }; };

test('官网创建按钮禁用时可预览完整费用，实际准备仍被拦截', async () => {
  const { adapter, task, page } = prepareAdapter();
  let clicks = 0;
  page.getByRole = () => ({
    count: async () => 1,
    isEnabled: async () => false,
    click: async () => { clicks++; },
  });
  adapter.probe = async priceTask => {
    probed(adapter, priceTask);
    return { hosts: [host], source: null };
  };

  const config = { ...task.config, action: 'observe', paidConsent: false };
  const preview = await previewPricing(adapter, config);
  assert.equal(preview.quote.hourly, 2.18);
  assert.equal(preview.quote.storageDaily, 0);
  assert.equal(adapter.prepared, null);

  await assert.rejects(() => adapter.prepare(task, host, null), { code: 'SUBMIT_DISABLED' });
  assert.equal(adapter.prepared, null);
  assert.equal(clicks, 0);
});
test('探测命中后同一轮复用当前表单：不重新打开页面，实例基线并行读取后才生成报价', async () => {
  const { adapter, task, calls } = prepareAdapter({ baseline: [{ id: 'synthetic-existing01' }] });
  probed(adapter, task);
  const quote = await adapter.prepare(task, host, null);
  assert.equal(calls.includes('goto'), false); assert.equal(quote.timing.reused, true);
  assert.equal(calls[0], 'baseline:start'); assert.ok(calls.indexOf('baseline:collect') > calls.indexOf('selectImage'));
  assert.equal(calls.at(-1), 'baseline:close'); assert.deepEqual(quote.baselineIds, ['synthetic-existing01']);
  assert.equal(adapter.prepared.quote, quote); assert.equal(adapter.probed, null);
});
test('探测记录不属于本任务、地区、命中型号、页面或已过期时，重新打开创建页', async () => {
  for (const extra of [{ taskId: 'other-task' }, { region: '西北B区' }, { model: 'RTX 5090' }, { url: 'https://www.autodl.com/console/instance/list' }, { at: Date.now() - 31000 }]) {
    const { adapter, task, calls } = prepareAdapter();
    probed(adapter, task, extra);
    const quote = await adapter.prepare(task, host, null);
    assert.equal(calls.filter(c => c === 'goto').length, 1, JSON.stringify(extra)); assert.equal(quote.timing.reused, false);
  }
  const { adapter, task, calls } = prepareAdapter();
  await adapter.prepare(task, host, null); assert.equal(calls.filter(c => c === 'goto').length, 1);
});
test('准备流程记下各步用时：各步相加等于总用时，慢的一步能看出来', async () => {
  const { adapter, task } = prepareAdapter();
  const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
  const scanHosts = adapter.scanHosts, startBaseline = adapter.startBaseline;
  // 替身：打开创建页约 60 毫秒，在列表里找主机约 150 毫秒，读实例列表约 80 毫秒。
  adapter.goto = async () => { await wait(60); };
  adapter.scanHosts = async (...args) => { await wait(150); return scanHosts(...args); };
  adapter.startBaseline = async (...args) => { const baseline = await startBaseline(...args);
    return { ...baseline, collect: async () => { await wait(80); return baseline.collect(); } }; };
  const { timing } = await adapter.prepare(task, host, null);
  const steps = ['openMs', 'filterMs', 'hostMs', 'setupMs', 'baselineMs', 'checkMs'];
  assert.ok(steps.every(key => Number.isInteger(timing[key]) && timing[key] >= 0), JSON.stringify(timing));
  assert.equal(steps.reduce((sum, key) => sum + timing[key], 0), timing.totalMs);
  assert.equal(timing.openMs + timing.filterMs + timing.hostMs + timing.setupMs, timing.formMs);
  assert.ok(timing.openMs >= 50 && timing.hostMs >= 130 && timing.baselineMs >= 65, JSON.stringify(timing)); assert.equal(timing.reused, false);
});
test('准备时找不到原候选且没有同表证据：按主机不可核实处理，不记缺货', async () => {
  const { adapter, task, calls } = prepareAdapter(); probed(adapter, task);
  await assert.rejects(() => adapter.prepare(task, { ...host, id: 'gone-host' }, null), error => error.code === 'HOST_UNVERIFIED' && error.race !== true && error.retryable === true);
  assert.equal(calls.at(-1), 'baseline:close'); assert.equal(adapter.prepared, null);
});
test('快速扫描的候选：选好筛选后先按「空闲GPU」排序再找主机；列表里没有时按库存变化换主机，并写明是否已排序', async () => {
  const steps = calls => calls.filter(name => ['selectModel', 'sortByIdle', 'scanHosts', 'locateHost'].includes(name));
  // 读页面得到的候选没有地区代码，不排序；快速扫描（接口）的候选先排序再找，找到后照常选中这台主机。
  for (const [candidate, expected] of [[host, ['selectModel', 'scanHosts', 'locateHost']],
    [{ ...host, sign: 'syn-r0' }, ['selectModel', 'sortByIdle', 'scanHosts', 'locateHost']]]) {
    const { adapter, task, calls } = prepareAdapter();
    adapter.sortByIdle = async () => { calls.push('sortByIdle'); return true; };
    await adapter.prepare(task, candidate, null);
    assert.deepEqual(steps(calls), expected);
  }
  // 排序后（或没能排序）列表里仍没有这台主机：多半刚被租走，按库存变化处理，不点主机，关闭基线页。
  for (const sorted of [true, false]) {
    const { adapter, task, calls } = prepareAdapter();
    adapter.sortByIdle = async () => { calls.push('sortByIdle'); return sorted; };
    adapter.scanHosts = async () => { calls.push('scanHosts'); return { hosts: [{ id: 'synthetic-other' }, { id: 'synthetic-peer' }], pages: 1, exhausted: true, stalled: false }; };
    await assert.rejects(() => adapter.prepare(task, { ...host, sign: 'syn-r0' }, null), error => error.code === 'RESOURCE_GONE' && error.race === true && error.hostProblem === true
      && error.message === '快速扫描找到的 922机 不在页面列表中（' + (sorted ? '已按空闲排序，' : '') + '读了 2 台），可能刚被租走；未提交，继续监测');
    assert.deepEqual(steps(calls), ['selectModel', 'sortByIdle', 'scanHosts']);
    assert.equal(calls.at(-1), 'baseline:close'); assert.equal(adapter.prepared, null);
  }
});
// 本任务预热好的新建页（prewarm 留下的记录），地址和文档与替身页面一致；快速扫描的候选带地区代码。
const warmed = (adapter, task, extra = {}) => { adapter.warm = { taskId: task.id, page: adapter.page, ...syntheticFormIdentity(adapter.page.url()), seenAt: Date.now(), ...extra }; };
const fastHost = { ...host, sign: 'syn-r0' };
test('沿用预热的新建页：不重开，不限时间、不要求同地区同型号，在这页重选筛选再按空闲重新取列表；选中主机后预热页面用完', async () => {
  const { adapter, task, calls } = prepareAdapter();
  const radios = [], radio = adapter.radio;
  adapter.radio = async name => { radios.push(name); return radio(name); };
  adapter.sortByIdle = async () => { calls.push('sortByIdle'); return true; };
  warmed(adapter, task, { seenAt: Date.now() - 3600000 });
  const quote = await adapter.prepare(task, fastHost, null);
  assert.equal(calls.includes('goto'), false); assert.deepEqual([quote.timing.reused, quote.timing.warm], [true, true]);
  assert.deepEqual(radios.slice(0, 2), ['按量计费', '北京B区']);
  assert.deepEqual(calls.filter(name => ['selectModel', 'sortByIdle', 'scanHosts', 'locateHost'].includes(name)), ['selectModel', 'sortByIdle', 'scanHosts', 'locateHost']);
  assert.equal(adapter.warm, null); assert.equal(adapter.prepared.quote, quote);
  // 用完之后（随后可能已点过创建按钮）下一次照常重开新建页。
  const again = await adapter.prepare(task, fastHost, null);
  assert.equal(calls.filter(name => name === 'goto').length, 1); assert.equal(again.timing.warm, false);
});
test('预热记录不属于本任务、换了标签页、地址或文档变了（跳走或刷新），或候选来自读页面时，不沿用，照旧重开', async () => {
  for (const [extra, candidate] of [[{ taskId: 'other-task' }, fastHost], [{ page: {} }, fastHost],
    [{ url: 'https://www.autodl.com/console/instance/list' }, fastHost], [{ documentAt: 2 }, fastHost], [{}, host]]) {
    const { adapter, task, calls } = prepareAdapter();
    adapter.sortByIdle = async () => true;
    warmed(adapter, task, extra); const record = adapter.warm;
    const quote = await adapter.prepare(task, candidate, null);
    assert.equal(calls.filter(name => name === 'goto').length, 1, JSON.stringify(extra)); assert.equal(quote.timing.warm, false);
    // 没用上的记录原样留着：失效的由下一轮预热时认出，不在这里当作已用完。
    assert.equal(adapter.warm, record, JSON.stringify(extra));
  }
});
test('沿用预热页面时：候选刚被租走等库存变化保留这页下次接着用；页面异常时丢弃；没能按空闲重新取列表时丢弃、本轮马上重开再准备，10 分钟内不再预热', async () => {
  const gone = prepareAdapter();
  gone.adapter.sortByIdle = async () => true;
  gone.adapter.scanHosts = async () => ({ hosts: [], pages: 1, exhausted: true, stalled: false });
  warmed(gone.adapter, gone.task); const record = gone.adapter.warm;
  await assert.rejects(() => gone.adapter.prepare(gone.task, fastHost, null), error => error.code === 'RESOURCE_GONE' && error.race === true);
  assert.equal(gone.adapter.warm, record);
  const broken = prepareAdapter();
  broken.adapter.selectModel = async () => { throw new AppError('MODEL_FILTER', '合成：型号筛选被页面重置', { retryable: true }); };
  warmed(broken.adapter, broken.task);
  await assert.rejects(() => broken.adapter.prepare(broken.task, fastHost, null), { code: 'MODEL_FILTER' });
  assert.equal(broken.adapter.warm, null); assert.equal(broken.adapter.warmPausedUntil, undefined);
  // 排序没能让页面重新取列表：列表可能是几分钟前的，不在这页找主机、不提交。丢掉这页，本轮马上照常重开新建页再准备一次
  // （重开的页面和现在一样，排序不成也按原顺序找），日志的打开页面一步含失效那一段。
  const stale = prepareAdapter();
  stale.adapter.sortByIdle = async () => { stale.calls.push('sortByIdle'); await new Promise(resolve => setTimeout(resolve, 60)); return false; };
  warmed(stale.adapter, stale.task);
  const reopened = await stale.adapter.prepare(stale.task, fastHost, null);
  assert.deepEqual(stale.calls.filter(name => ['goto', 'sortByIdle', 'scanHosts', 'baseline:start', 'baseline:close'].includes(name)),
    ['baseline:start', 'sortByIdle', 'baseline:close', 'baseline:start', 'goto', 'sortByIdle', 'scanHosts', 'baseline:close']);
  assert.deepEqual([reopened.timing.warm, reopened.timing.warmLost, reopened.timing.reused], [false, true, false]);
  assert.ok(reopened.timing.openMs >= 55 && reopened.timing.totalMs >= reopened.timing.openMs + 55, JSON.stringify(reopened.timing));
  assert.equal(stale.adapter.prepared.quote, reopened);
  assert.equal(stale.adapter.warm, null); assert.ok(stale.adapter.warmPausedUntil > Date.now() + 9 * 60000);
});
test('原候选从同一完整资源表消失，有同行见证：按缺货续扫并关闭基线页', async () => {
  const { adapter, task, calls, view } = prepareAdapter(); probed(adapter, task);
  const peer = rawResourceRow({ ...host, id: 'synthetic-peer', number: '923机', available: 0 });
  view.rows.push(peer);
  adapter.locateHost = async () => { view.rows = [peer]; };
  await assert.rejects(() => adapter.prepare(task, host, null), error => error.code === 'RESOURCE_GONE' && error.race && error.hostProblem);
  assert.equal(calls.at(-1), 'baseline:close'); assert.equal(adapter.prepared, null);
});
test('克隆复用表单：用同一份实例基线复核源实例；源已开机时停止', async () => {
  const sourceRow = { id: 'synthetic-source', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1, stopped: true, running: false };
  const ok = prepareAdapter({ mode: 'clone', sourceRow }); probed(ok.adapter, ok.task);
  const quote = await ok.adapter.prepare(ok.task, host, ok.source);
  assert.equal(ok.calls.includes('openClone'), false); assert.equal(quote.copyDataDisk, true); assert.ok(ok.adapter.prepared.sourceCheckedAt > 0);
  const running = prepareAdapter({ mode: 'clone', sourceRow: { ...sourceRow, stopped: false, running: true } }); probed(running.adapter, running.task);
  await assert.rejects(() => running.adapter.prepare(running.task, host, running.source), error => error.code === 'SOURCE_UNAVAILABLE');
  const changed = prepareAdapter({ mode: 'clone', sourceRow: { ...sourceRow, gpuCount: 2 } }); probed(changed.adapter, changed.task);
  await assert.rejects(() => changed.adapter.prepare(changed.task, host, changed.source), { code: 'SOURCE_CHANGED' });
  assert.equal(changed.adapter.prepared, null);
  const missing = prepareAdapter({ mode: 'clone' }); probed(missing.adapter, missing.task);
  await assert.rejects(() => missing.adapter.prepare(missing.task, host, missing.source), error => error.code === 'SOURCE_UNAVAILABLE');
  assert.equal(missing.calls.at(-1), 'baseline:close');
});
test('此前被拒绝的提交之后出现与任务相符的新实例（任意主机）：停止自动提交，请用户核对', async () => {
  const late = { id: 'synthetic-late0001', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1, hostNumber: '922机' };
  const { adapter, task } = prepareAdapter({ baseline: [{ id: 'synthetic-existing01' }, late] });
  task.submitRejections = [{ at: Date.now() - 60000, baselineIds: ['synthetic-existing01'], hostNumber: '922机' }];
  probed(adapter, task);
  await assert.rejects(() => adapter.prepare(task, host, null), error => error.code === 'SUBMIT_LATE' && error.message.includes('synthetic-late0001') && error.retryable === false);
  // 延迟创建出现在另一台主机上同样停止：否则下一次在别的主机点击成功会多租一台。
  const other = prepareAdapter({ baseline: [{ id: 'synthetic-existing01' }, { ...late, hostNumber: '923机' }] });
  other.task.submitRejections = [{ at: Date.now() - 60000, baselineIds: ['synthetic-existing01'], hostNumber: '922机' }]; probed(other.adapter, other.task);
  await assert.rejects(() => other.adapter.prepare(other.task, host, null), error => error.code === 'SUBMIT_LATE' && error.message.includes('923机'));
  // 已超过30分钟的拒绝记录、与任务不符（型号、卡数或地区不同）的新实例不触发。
  const old = prepareAdapter({ baseline: [{ id: 'synthetic-existing01' }, late] });
  old.task.submitRejections = [{ at: Date.now() - 31 * 60000, baselineIds: ['synthetic-existing01'], hostNumber: '922机' }]; probed(old.adapter, old.task);
  await old.adapter.prepare(old.task, host, null);
  for (const unrelated of [{ ...late, gpuModel: 'RTX 3090' }, { ...late, gpuCount: 2 }, { ...late, region: '西北B区' }]) {
    const f = prepareAdapter({ baseline: [{ id: 'synthetic-existing01' }, unrelated] });
    f.task.submitRejections = [{ at: Date.now() - 60000, baselineIds: ['synthetic-existing01'], hostNumber: '922机' }]; probed(f.adapter, f.task);
    await f.adapter.prepare(f.task, host, null);
  }
});
test('页面上找不到“创建并开机”时停止并列出可见按钮，不当作竞争失败', async () => {
  const { adapter, task, page } = prepareAdapter(); probed(adapter, task);
  page.getByRole = () => ({ count: async () => 0 });
  const evaluate = page.evaluate;
  page.evaluate = async (fn, args) => args?.resourceForm ? evaluate(fn, args) : ['立即创建', '取消'];
  await assert.rejects(() => adapter.prepare(task, host, null), error => error.code === 'SUBMIT_DOM' && error.message.includes('立即创建') && error.race !== true);
});
test('刚选中原主机后卡数确实切到更大的唯一档位，才按可能有起租限制换主机', async () => {
  const { adapter, task, calls, view } = prepareAdapter(); probed(adapter, task);
  const radio = adapter.radio;
  adapter.radio = async name => {
    await radio(name);
    if (name !== host.id) return;
    view.countOption = 'missing';
    view.otherCounts = [{ name: '2', selected: true, disabled: false }];
    return true;
  };
  await assert.rejects(() => adapter.prepare(task, host, null), error => error.code === 'GPU_COUNT' && error.race === true && error.hostProblem === true && /起租/.test(error.message));
  assert.equal(calls.at(-1), 'baseline:close'); assert.equal(adapter.prepared, null);
});
test('选中主机后卡数无法核实，或者点了已选中的主机，不能凭空判断是起租限制', async () => {
  for (const [countOption, otherCounts, changed] of [
    ['missing', [], true],
    ['invalid', [{ name: '2', selected: true, disabled: false }], true],
    ['missing', [{ name: '2', selected: true, disabled: false }], false],
  ]) {
    const { adapter, task, calls, view } = prepareAdapter(); probed(adapter, task);
    const radio = adapter.radio;
    adapter.radio = async name => {
      await radio(name);
      if (name === host.id) { Object.assign(view, { countOption, otherCounts }); return changed; }
    };
    await assert.rejects(() => adapter.prepare(task, host, null), error => error.code === 'GPU_COUNT' && !error.race && !error.hostProblem);
    assert.equal(calls.at(-1), 'baseline:close'); assert.equal(adapter.prepared, null);
  }
});
test('扩容或选镜像时控件掉线：确证原候选掉库存才按缺货续扫，否则保留原诊断', async () => {
  for (const [mode, step, code] of [['create', 'prepareDisk', 'DISK_DOM'], ['clone', 'prepareDisk', 'DISK_DOM'], ['create', 'selectImage', 'IMAGE_DOM']]) {
    for (const available of [0, host.available]) {
      const { adapter, task, calls, source, view } = prepareAdapter({ mode }); probed(adapter, task);
      const controlError = new AppError(code, '合成：控件已消失');
      adapter[step] = async () => { view.rows = [rawResourceRow({ ...host, available })]; throw controlError; };
      await assert.rejects(() => adapter.prepare(task, host, source), error => available === 0
        ? error.code === 'RESOURCE_GONE' && error.race === true && error.hostProblem === true
        : error === controlError);
      assert.equal(calls.at(-1), 'baseline:close'); assert.equal(adapter.prepared, null);
    }
  }
});

test('克隆源核验时效从实例列表开始导航计，与读取旧列表的时点无关', async () => {
  const sourceRow = { id: 'synthetic-source', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1, stopped: true };
  const { adapter, task, source } = prepareAdapter({ mode: 'clone', sourceRow });
  const startedListAt = Date.now() - 32000;
  const startBaseline = adapter.startBaseline;
  adapter.startBaseline = async () => ({ ...await startBaseline(), navigatedAt: startedListAt });
  probed(adapter, task);
  await adapter.prepare(task, host, source);
  assert.equal(adapter.prepared.sourceCheckedAt, startedListAt);
});
