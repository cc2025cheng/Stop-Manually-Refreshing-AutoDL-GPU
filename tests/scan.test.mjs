import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { AppError } from '../src/errors.mjs';
import { testConfig } from './fixtures/config.mjs';
import { fakeResourceForm } from './fixtures/resource-form.mjs';
// 内存中的合成分页资源列表：只验证扫描编排，不启动浏览器、不访问 AutoDL。
const row = (id, { cuda = '12.8', free = 2, disk = 500 } = {}) => ({ id, cells: ['', id + '机', 'RTX 4090', free + ' / 8',
  'CPU：合成', '数据盘：50GB\n可扩容：' + disk + 'GB', '驱动：570.1 CUDA：' + cuda, '￥2.18 /时'] });
const oldCuda = id => row(id, { cuda: '12.4' });
function listAdapter(regions, { stuck = false } = {}) {
  const adapter = new AutoDLBrowserAdapter('unused-isolated-scan-profile');
  const view = { region: Object.keys(regions)[0], index: Object.fromEntries(Object.keys(regions).map(r => [r, 0])), nextClicks: 0, reads: 0, firstClicks: 0, countOption: 'selected' };
  const pages = () => regions[view.region];
  adapter.settle = async () => {}; adapter.checkPage = async () => {}; adapter.goto = async () => {};
  adapter.selectModel = async () => {};
  adapter.radio = async name => { if (regions[name]) view.region = name; };
  adapter.page = { url: () => 'https://www.autodl.com/create', locator(selector) {
    if (selector === 'table tbody tr') return { evaluateAll: async () => { view.reads++; return pages()[view.index[view.region]]; } };
    if (selector === '.el-pagination .btn-next:visible') return { count: async () => pages().length > 1 ? 1 : 0,
      isEnabled: async () => view.index[view.region] < pages().length - 1,
      click: async () => { view.nextClicks++; if (!stuck) view.index[view.region]++; } };
    if (selector === '.el-table__body-wrapper') return { evaluateAll: async () => false };
    if (selector === '.el-pagination .number') return { filter: () => ({ count: async () => 1, first: () => ({ click: async () => { view.firstClicks++; view.index[view.region] = 0; } }) }) };
    throw Error('unexpected synthetic locator: ' + selector);
  } };
  adapter.radioLabel = id => ({ count: async () => pages()[view.index[view.region]].some(h => h.id === id) ? 1 : 0, scrollIntoViewIfNeeded: async () => {} });
  fakeResourceForm(adapter.page, () => ({ config: config(), region: view.region, rows: pages()[view.index[view.region]],
    countOption: view.countOption }));
  return { adapter, view };
}
const config = (extra = {}) => testConfig({ gpuModel: 'RTX 4090', cuda: '12.8', imagePath: ['PyTorch', '2.8.0', '3.12(ubuntu22.04)', '12.8'], pricePolicy: 'official', ...extra });

test('完整翻页：第一页有卡但CUDA不符，继续翻到后页找到合格主机', async () => {
  const { adapter, view } = listAdapter({ 北京B区: [[oldCuda('h1'), oldCuda('h2')], [row('h3')]] });
  const scan = await adapter.scanHosts('北京B区', { config: config() });
  assert.equal(scan.found, true); assert.equal(scan.pages, 2); assert.equal(view.nextClicks, 1);
  assert.deepEqual(scan.hosts.map(h => h.id), ['h1', 'h2', 'h3']);
});
test('首页模式只读第一页，不翻页，也不声称已遍历', async () => {
  const { adapter, view } = listAdapter({ 北京B区: [[oldCuda('h1'), oldCuda('h2')], [row('h3')]] });
  const scan = await adapter.scanHosts('北京B区', { config: config(), firstPageOnly: true });
  assert.equal(scan.found, undefined); assert.equal(scan.exhausted, false); assert.equal(view.nextClicks, 0);
  assert.deepEqual(scan.hosts.map(h => h.id), ['h1', 'h2']);
  const probe = await adapter.probe({ config: config({ scanScope: 'first-page', fullScanSeconds: 60 }) }, { scope: 'first-page' });
  assert.equal(probe.complete, false); assert.equal(probe.scope, 'first-page');
  assert.match(probe.summary, /首页快速检查/); assert.match(probe.summary, /仅读第 1 页/); assert.match(probe.summary, /约每 60 秒完整翻页/);
  assert.doesNotMatch(probe.summary, /已到末页|均已读到末页/);
  // 每轮完整检查的快速扫描任务读页面时（这里因有价格上限）只读首页，任务本身没有完整翻页间隔，摘要按默认 60 秒写。
  const fast = await adapter.probe({ config: config({ scanMethod: 'api', pricePolicy: 'limits' }) }, { scope: 'full', pageScope: 'first-page' });
  assert.equal(fast.scope, 'first-page'); assert.equal(fast.complete, false); assert.match(fast.summary, /仅读第 1 页.*约每 60 秒完整翻页/);
});
test('只有一页时首页模式也确认读到末页，可计作完整检查', async () => {
  const { adapter } = listAdapter({ 北京B区: [[oldCuda('h1')]] });
  const probe = await adapter.probe({ config: config({ scanScope: 'first-page', fullScanSeconds: 60 }) }, { scope: 'first-page' });
  assert.equal(probe.complete, true); assert.match(probe.summary, /均已读到末页/);
});
test('首页模式第一页即有合格主机时立即命中', async () => {
  const { adapter, view } = listAdapter({ 北京B区: [[oldCuda('h1'), row('h2')], [row('h3')]] });
  const probe = await adapter.probe({ config: config() }, { scope: 'first-page' });
  assert.ok(probe.hosts.some(h => h.id === 'h2')); assert.equal(view.nextClicks, 0); assert.match(probe.summary, /找到合格候选/);
  assert.equal(probe.complete, false);
});
test('多地区：首页模式不翻第一个地区的后页，继续检查下一个地区', async () => {
  const { adapter, view } = listAdapter({ 北京B区: [[oldCuda('a1')], [row('a2')]], 西北B区: [[row('b1')]] });
  const probe = await adapter.probe({ config: config({ regions: ['北京B区', '西北B区'] }) }, { scope: 'first-page' });
  assert.equal(view.nextClicks, 0); assert.deepEqual(probe.hosts.map(h => h.id), ['a1', 'b1']);
  assert.match(probe.summary, /北京B区（仅读第 1 页）、西北B区（读到第 1 页命中）/);
  const full = listAdapter({ 北京B区: [[oldCuda('a1')], [row('a2')]], 西北B区: [[row('b1')]] });
  const fullProbe = await full.adapter.probe({ config: config({ regions: ['北京B区', '西北B区'] }) }, { scope: 'full' });
  assert.deepEqual(fullProbe.hosts.map(h => h.id), ['a1', 'a2']); assert.match(fullProbe.summary, /完整翻页检查/);
});
test('多地区都读到末页且没有合格主机时，才说明已完整检查', async () => {
  const { adapter } = listAdapter({ 北京B区: [[oldCuda('a1')], [oldCuda('a2')]], 西北B区: [[oldCuda('b1')]] });
  const probe = await adapter.probe({ config: config({ regions: ['北京B区', '西北B区'] }) }, { scope: 'full' });
  assert.equal(probe.complete, true); assert.match(probe.summary, /北京B区（2 页，已到末页）/); assert.match(probe.summary, /均已读到末页/);
});
// 合成“型号筛选”：absent 表示当前地区没有此型号，与真实 selectModel 抛出的错误一致。
const missingIn = (adapter, view, regions, extra = {}) => { adapter.selectModel = async model => {
  if (regions.includes(view.region)) throw new AppError('MODEL_MISSING', '合成：当前地区没有“' + model + '”', { absent: true, ...extra }); }; };
test('多地区：某地区没有此型号时跳过该地区，继续检查其他地区并命中', async () => {
  const { adapter, view } = listAdapter({ 北京B区: [[row('a1')]], 西北B区: [[row('b1')]] });
  missingIn(adapter, view, ['北京B区']);
  const probe = await adapter.probe({ id: 'synthetic-task', config: config({ regions: ['北京B区', '西北B区'] }) }, { scope: 'full' });
  assert.deepEqual(probe.hosts.map(h => h.id), ['b1']);
  assert.match(probe.summary, /北京B区（没有此型号，已跳过）、西北B区（读到第 1 页命中）/);
  assert.equal(adapter.probed.region, '西北B区');
  const none = listAdapter({ 北京B区: [[oldCuda('a1')]], 西北B区: [[oldCuda('b1')]] });
  missingIn(none.adapter, none.view, ['西北B区']);
  const complete = await none.adapter.probe({ config: config({ regions: ['北京B区', '西北B区'] }) }, { scope: 'full' });
  assert.equal(complete.complete, true); assert.match(complete.summary, /西北B区（没有此型号，已跳过）/);
});
test('所选地区都没有此型号、单地区没有此型号、或同名多项时报错停止，不改用其他型号', async () => {
  const both = listAdapter({ 北京B区: [[row('a1')]], 西北B区: [[row('b1')]] });
  missingIn(both.adapter, both.view, ['北京B区', '西北B区']);
  await assert.rejects(both.adapter.probe({ config: config({ regions: ['北京B区', '西北B区'] }) }), error => error.code === 'MODEL_MISSING' && /没有可用的目标型号（RTX 4090）/.test(error.message) && !error.retryable);
  const single = listAdapter({ 北京B区: [[row('a1')]] });
  missingIn(single.adapter, single.view, ['北京B区']);
  await assert.rejects(single.adapter.probe({ config: config() }), error => error.code === 'MODEL_MISSING' && error.absent);
  const ambiguous = listAdapter({ 北京B区: [[row('a1')]], 西北B区: [[row('b1')]] });
  ambiguous.adapter.selectModel = async () => { throw new AppError('MODEL_MISSING', '合成：同名多项'); };
  await assert.rejects(ambiguous.adapter.probe({ config: config({ regions: ['北京B区', '西北B区'] }) }), /同名多项/);
});
test('翻页按钮可点但内容不变：有限次等待后标记停滞，不空转到上限', async () => {
  const { adapter, view } = listAdapter({ 北京B区: [[oldCuda('h1')], [row('h2')]] }, { stuck: true });
  const scan = await adapter.scanHosts('北京B区', { config: config() });
  assert.equal(scan.stalled, true); assert.equal(scan.exhausted, false); assert.equal(view.nextClicks, 1); assert.ok(view.reads <= 5, 'reads ' + view.reads);
  const probe = await listAdapter({ 北京B区: [[oldCuda('h1')], [row('h2')]] }, { stuck: true }).adapter.probe({ config: config() }, { scope: 'full' });
  assert.equal(probe.complete, false); assert.match(probe.summary, /翻页停滞/); assert.doesNotMatch(probe.summary, /均已读到末页/);
});
test('提交前按候选ID找回不受首页模式影响，候选移到后页仍能找到', async () => {
  const { adapter, view } = listAdapter({ 北京B区: [[oldCuda('h1')], [oldCuda('h2')], [row('target')]] });
  const scan = await adapter.scanHosts('北京B区', { config: config(), untilId: 'target', firstPageOnly: true });
  assert.equal(scan.found, true); assert.equal(view.nextClicks, 2);
});
test('定位候选：先查当前页；不在当前页时回第一页逐页查找', async () => {
  const { adapter, view } = listAdapter({ 北京B区: [[oldCuda('h1')], [row('target')]] });
  view.index['北京B区'] = 1;
  await adapter.locateHost('target'); assert.equal(view.firstClicks, 0); assert.equal(view.nextClicks, 0);
  const moved = listAdapter({ 北京B区: [[oldCuda('h1')], [oldCuda('h2')], [row('target')]] });
  moved.view.index['北京B区'] = 1;
  await moved.adapter.locateHost('target'); assert.equal(moved.view.firstClicks, 1); assert.equal(moved.view.nextClicks, 2);
});
test('定位候选：候选消失或翻页停滞时有限次后报资源变化，可下轮重试', async () => {
  const gone = listAdapter({ 北京B区: [[oldCuda('h1')], [oldCuda('h2')]] });
  await assert.rejects(() => gone.adapter.locateHost('target'), error => error.code === 'RESOURCE_GONE' && error.retryable === true);
  const stuck = listAdapter({ 北京B区: [[oldCuda('h1')], [row('target')]] }, { stuck: true });
  await assert.rejects(() => stuck.adapter.locateHost('target'), error => error.code === 'RESOURCE_GONE');
  assert.ok(stuck.view.nextClicks <= 2, 'clicks ' + stuck.view.nextClicks);
});
test('滚动加载列表：滚动后读取新行；容器滚不动时按到底处理，不空转到上限', async () => {
  const make = (segments, { movable = true } = {}) => {
    const { adapter, view } = listAdapter({ 北京B区: [[]] });
    // 合成滚动容器：每次滚动 240px 显示下一段行。
    const el = { clientHeight: 300, scrollHeight: 300 + 240 * (segments.length - 1), top: 0,
      get scrollTop() { return this.top; }, set scrollTop(v) { if (movable) this.top = Math.max(0, Math.min(v, this.scrollHeight - this.clientHeight)); } };
    adapter.page = { url: () => 'https://www.autodl.com/create', locator(selector) {
      if (selector === 'table tbody tr') return { evaluateAll: async () => { view.reads++; return segments[Math.round(el.top / 240)]; } };
      if (selector === '.el-table__body-wrapper') return { evaluateAll: async fn => fn([el]) };
      if (selector === '.el-pagination .btn-next:visible') return { count: async () => 0 };
      throw Error('unexpected synthetic locator: ' + selector);
    } };
    fakeResourceForm(adapter.page, () => ({ config: config(), region: view.region, rows: pages()[view.index[view.region]],
    countOption: view.countOption }));
  return { adapter, view };
  };
  const scrolling = make([[oldCuda('a1')], [oldCuda('a2')], [row('a3')]]);
  const scan = await scrolling.adapter.scanHosts('北京B区', { config: config() });
  assert.equal(scan.found, true); assert.equal(scan.pages, 3); assert.deepEqual(scan.hosts.map(h => h.id), ['a1', 'a2', 'a3']);
  const first = await make([[oldCuda('a1')], [row('a2')]]).adapter.scanHosts('北京B区', { config: config(), firstPageOnly: true });
  assert.equal(first.exhausted, false); assert.deepEqual(first.hosts.map(h => h.id), ['a1']);
  const locked = make([[oldCuda('a1')], [oldCuda('a2')]], { movable: false });
  const end = await locked.adapter.scanHosts('北京B区', { config: config() });
  assert.equal(end.exhausted, true); assert.ok(locked.view.reads <= 3, 'reads ' + locked.view.reads);
});
test('最近被平台拒绝的主机不算命中：第一页只有它合格时继续翻页，找到下一台合格主机', async () => {
  const { adapter, view } = listAdapter({ 北京B区: [[row('a1')], [row('a2')]] });
  const skip = host => host.id === 'a1';
  const scan = await adapter.scanHosts('北京B区', { config: config(), skip });
  assert.equal(scan.found, true); assert.equal(scan.pages, 2); assert.equal(view.nextClicks, 1);
  const probe = await listAdapter({ 北京B区: [[row('a1')], [row('a2')]] }).adapter.probe({ id: 'synthetic-task', config: config() }, { scope: 'full', skip });
  assert.deepEqual(probe.hosts.map(h => h.id), ['a1', 'a2']); assert.match(probe.summary, /读到第 2 页命中/);
  // 只有被暂停选择的主机合格：读到末页，不算命中。
  const only = await listAdapter({ 北京B区: [[row('a1')], [oldCuda('a2')]] }).adapter.scanHosts('北京B区', { config: config(), skip });
  assert.equal(only.found, undefined); assert.equal(only.exhausted, true);
});

// 2026-11 真实测试中的三个报错：列表翻页途中被刷新、页数多时达到读取上限、检查中页面被关闭或跳转。
// start：列表一开始停在第几页（从 0 计）；pages：自定义每页的行。
function pagedAdapter(pageCount, { resetAt = null, slowReads = 0, pager = true, start = 0, pages = null } = {}) {
  const adapter = new AutoDLBrowserAdapter('unused-isolated-scan-profile');
  const view = { index: start, target: start, nextClicks: 0, firstClicks: 0, reads: 0, pending: 0, resets: 0 };
  const rows = pages || Array.from({ length: pageCount }, (_, p) => [oldCuda('p' + p + 'a'), oldCuda('p' + p + 'b')]);
  const turnTo = index => { if (slowReads) { view.pending = slowReads; view.target = index; } else view.index = index; };
  adapter.settle = async () => {}; adapter.checkPage = async () => {}; adapter.goto = async () => {};
  adapter.selectModel = async () => {}; adapter.radio = async () => {};
  adapter.page = { url: () => 'https://www.autodl.com/create', isClosed: () => false, locator(selector) {
    if (selector === 'table tbody tr') return { evaluateAll: async () => {
      view.reads++;
      // 慢加载：点击翻页后前几次读取仍是旧页。
      if (view.pending > 0 && --view.pending === 0) { const old = view.index; view.index = view.target; return rows[old]; }
      return rows[view.index]; } };
    if (selector === '.el-pagination .btn-next:visible') return { count: async () => 1, isEnabled: async () => view.index < pageCount - 1,
      click: async () => {
        view.nextClicks++;
        if (resetAt !== null && view.index + 1 === resetAt && !view.resets) { view.resets++; view.index = 0; return; }
        turnTo(view.index + 1);
      } };
    if (selector === '.el-pagination:visible .el-pager li') return { filter: ({ hasText }) => {
      const matched = Array.from({ length: pageCount }, (_, i) => i).filter(i => hasText.test(String(i + 1)));
      return { count: async () => pager ? matched.length : 0, click: async () => { view.firstClicks++; turnTo(matched[0]); } }; } };
    if (selector === '.el-pagination:visible') return { evaluateAll: async fn => pager ? fn([{ querySelectorAll: () =>
      Array.from({ length: pageCount }, (_, i) => ({ innerText: String(i + 1), getClientRects: () => [1],
        matches: () => i === view.index })) }]) : fn([]) };
    if (selector === '.el-table__body-wrapper') return { evaluateAll: async () => false };
    throw Error('unexpected synthetic locator: ' + selector);
  } };
  fakeResourceForm(adapter.page, () => ({ config: config(), region: '北京B区', rows: rows[view.index], countOption: 'selected' }));
  return { adapter, view };
}
test('切换地区或型号后列表仍停在后面的页：先回到第 1 页再往后读，不漏读前面的页', async () => {
  const { adapter, view } = pagedAdapter(5, { start: 3 });
  const scan = await adapter.scanHosts('北京B区', { config: config() });
  assert.equal(view.firstClicks, 1); assert.equal(scan.exhausted, true); assert.equal(scan.pages, 5); assert.equal(view.nextClicks, 4);
  assert.deepEqual(scan.hosts.map(h => h.id).sort(), ['p0a', 'p0b', 'p1a', 'p1b', 'p2a', 'p2b', 'p3a', 'p3b', 'p4a', 'p4b']);
  // 合格主机只在第 1 页：回翻后命中。
  const good = pagedAdapter(4, { start: 2, pages: [[row('good')], [oldCuda('b')], [oldCuda('c')], [oldCuda('d')]] });
  assert.equal((await good.adapter.scanHosts('北京B区', { config: config() })).found, true); assert.equal(good.view.nextClicks, 0);
  // 回翻后内容加载慢：等内容变化后再读，不把旧页当成第 1 页，也不连点跳页。
  const slow = pagedAdapter(5, { start: 3, slowReads: 2 });
  const late = await slow.adapter.scanHosts('北京B区', { config: config() });
  assert.equal(late.exhausted, true); assert.equal(late.pages, 5); assert.equal(slow.view.firstClicks, 1); assert.equal(slow.view.nextClicks, 4);
  // 首页模式读的是真正的第 1 页。
  const quick = pagedAdapter(5, { start: 3 });
  const first = await quick.adapter.scanHosts('北京B区', { config: config(), firstPageOnly: true });
  assert.deepEqual(first.hosts.map(h => h.id), ['p0a', 'p0b']); assert.equal(first.exhausted, false);
});
test('已在第 1 页、读不出页码或按候选 ID 找回时不回翻', async () => {
  const atStart = pagedAdapter(3);
  await atStart.adapter.scanHosts('北京B区', { config: config() }); assert.equal(atStart.view.firstClicks, 0);
  const noPager = pagedAdapter(3, { start: 1, pager: false });
  await noPager.adapter.scanHosts('北京B区', { config: config() }); assert.equal(noPager.view.firstClicks, 0);
  const target = pagedAdapter(5, { start: 3 });
  const scan = await target.adapter.scanHosts('北京B区', { config: config(), untilId: 'p3a' });
  assert.equal(scan.found, true); assert.equal(target.view.firstClicks, 0); assert.equal(target.view.nextClicks, 0);
});
// 摩尔线程主机：驱动 2.7.0 对应官方 MUSA 3.1.0。
const musaRow = (id, { driver = '2.7.0', free = 2 } = {}) => ({ id, cells: ['', id + '机', 'MTT S4000', free + ' / 8',
  'CPU：合成', '数据盘：50GB\n可扩容：500GB', '驱动：' + driver, '￥1.35 /时'] });
function musaAdapter(pages, { fails = [] } = {}) {
  const { adapter, view } = pagedAdapter(pages.length, { pages });
  adapter.captureResourceForm = async () => ({ synthetic: true });
  view.tried = [];
  adapter.selectHost = async host => { view.tried.push(host.id);
    if (fails.includes(host.id)) throw new AppError('RESOURCE_GONE', '合成：主机已被选走', { retryable: true }); };
  adapter.verifyMusaImageHost = async () => {};
  return { adapter, view };
}
test('同步 MUSA 镜像：当前页的主机都失效时继续往后页找可核实的主机', async () => {
  const { adapter, view } = musaAdapter([[musaRow('m1'), musaRow('m2', { driver: '9.9.9' })], [musaRow('m3', { free: 0 })], [musaRow('m4')]], { fails: ['m1'] });
  const chosen = await adapter.selectMusaImageHost({ gpuModels: ['MTT S4000'], gpuCount: 1 });
  assert.equal(chosen.host.id, 'm4'); assert.equal(chosen.config.musa, '3.1.0'); assert.deepEqual(view.tried, ['m1', 'm4']);
  // 所有可核实的主机都失效：报告暂无可选主机，不改用驱动未知或无库存的主机。
  const none = musaAdapter([[musaRow('m1')], [musaRow('m2', { driver: '9.9.9' })], [musaRow('m3')]], { fails: ['m1', 'm3'] });
  await assert.rejects(none.adapter.selectMusaImageHost({ gpuModels: ['MTT S4000'], gpuCount: 1 }),
    error => error.code === 'IMAGE_HOST' && /暂无可选且驱动能核实的主机/.test(error.message));
  assert.deepEqual(none.view.tried, ['m1', 'm3']);
});
test('翻页途中列表回到第 1 页：本轮记为未读完，不报“扫描达到保护上限”，也不停止任务', async () => {
  const { adapter, view } = pagedAdapter(6, { resetAt: 4 });
  const scan = await adapter.scanHosts('北京B区', { config: config() });
  assert.equal(scan.stalled, true); assert.equal(scan.reset, true); assert.equal(scan.exhausted, false);
  assert.ok(view.nextClicks <= 4, 'clicks ' + view.nextClicks);
  const again = pagedAdapter(6, { resetAt: 4 });
  const probe = await again.adapter.probe({ config: config() }, { scope: 'full' });
  assert.equal(probe.complete, false); assert.match(probe.summary, /回到前面的页.*下轮重新检查/); assert.doesNotMatch(probe.summary, /均已读到末页/);
});
test('页数多且每页加载慢：按分页器显示的页数放宽本轮上限，能读到末页', async () => {
  // 40 页，每页点击后要多读 2 次才显示新内容：约 120 次读取，超过原来固定的 100 次。
  const { adapter, view } = pagedAdapter(40, { slowReads: 2 });
  const scan = await adapter.scanHosts('北京B区', { config: config() });
  assert.equal(scan.exhausted, true); assert.equal(scan.pages, 40); assert.equal(view.nextClicks, 39);
});
test('没有分页器页码、列表一直还有下一页：达到上限时本轮记为未读完，不抛错', async () => {
  const { adapter, view } = pagedAdapter(500, { pager: false });
  const scan = await adapter.scanHosts('北京B区', { config: config() });
  assert.equal(scan.stalled, true); assert.equal(scan.limit, true); assert.equal(scan.exhausted, false);
  assert.ok(view.reads <= 100, 'reads ' + view.reads);
});
test('检查中页面被关闭、跳转或超时：转为可自动重试的错误；其他错误原样抛出', async () => {
  const closed = pagedAdapter(3);
  closed.adapter.readHosts = async () => { closed.adapter.page = null; return null.locator; };
  await assert.rejects(closed.adapter.probe({ config: config() }, { scope: 'full' }),
    error => error.code === 'BROWSER_CLOSED' && error.retryable === true && error.maxRetries === 3 && /本轮未提交/.test(error.message));
  const navigated = pagedAdapter(3);
  navigated.adapter.readHosts = async () => { throw Error('locator.evaluateAll: Execution context was destroyed, most likely because of a navigation'); };
  await assert.rejects(navigated.adapter.probe({ config: config() }, { scope: 'full' }),
    error => error.code === 'PAGE_NAVIGATED' && error.retryable === true && error.maxRetries === 3);
  const slow = pagedAdapter(3);
  slow.adapter.readHosts = async () => { const e = Error('locator.click: Timeout 12000ms exceeded'); e.name = 'TimeoutError'; throw e; };
  await assert.rejects(slow.adapter.probe({ config: config() }, { scope: 'full' }), error => error.code === 'PAGE_TIMEOUT' && error.retryable === true);
  const other = pagedAdapter(3);
  other.adapter.readHosts = async () => { throw TypeError('合成：其他程序错误'); };
  await assert.rejects(other.adapter.probe({ config: config() }, { scope: 'full' }), error => !(error instanceof AppError) && /其他程序错误/.test(error.message));
  const prepared = pagedAdapter(3);
  prepared.adapter.prepareRound = async () => { throw Error('Target page, context or browser has been closed'); };
  await assert.rejects(prepared.adapter.prepare({ config: config() }, {}, null), error => error.code === 'BROWSER_CLOSED' && error.retryable === true);
});
