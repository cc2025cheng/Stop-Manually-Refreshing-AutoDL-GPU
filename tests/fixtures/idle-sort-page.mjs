// 仅供隔离测试的合成 Element Plus 风格资源表：表头「空闲GPU」带排序箭头，列表每批 10 台，滚到接近底部才加载下一批。
// 页面行为按 AutoDL 创建页的公开前端代码推断（2026-12-03 保存的静态 JS），没有在真实页面上核对：列名「空闲GPU」可排序；
// 改变排序后页面带 gpu_idle_type 重新请求列表，取数时显示加载遮罩，数据回来后回到第一批。箭头按 Element Plus 的规则：
// 点降序箭头设为降序，已是降序时再点会取消排序；点表头本身按 升序 → 降序 → 不排序 轮换。
// 真实页面的下一批要等接口返回；这里滚到位置就立即追加，不测加载快慢。生产代码不导入本文件。
export const IDLE_TARGET = 'synthetic-idle-target';
function fixtureMain(cfg) {
  const BATCH = 10, table = document.getElementById('table'), body = table.querySelector('.el-table__body-wrapper');
  const tbody = body.querySelector('tbody'), mask = table.querySelector('.el-loading-mask'), th = document.getElementById('idle');
  const hosts = cfg.hosts.map((host, index) => ({ ...host, index }));
  const fetchList = order => order ? [...hosts].sort((a, b) => (order === 'descending' ? b.idle - a.idle : a.idle - b.idle) || a.index - b.index) : hosts;
  const state = { order: cfg.order, list: fetchList(cfg.order), loaded: BATCH, loading: false, clicks: [], reloads: 0, lazyLoads: 0 };
  const row = host => '<tr class="el-table__row">' + [
    '<label class="el-radio"><input type="radio" name="host" value="' + host.id + '"><span class="el-radio__label">' + host.id + '</span></label>',
    host.number, 'RTX 4090<br>24GB', '<span style="font-weight: bold">' + host.idle + '</span> / 8', 'CPU：16核<br>内存：60GB',
    '数据盘：50GB<br>可扩容：500GB', '驱动：570.1<br>CUDA：12.8', '￥1.98/时',
  ].map(cell => '<td class="el-table__cell"><div class="cell">' + cell + '</div></td>').join('') + '</tr>';
  const rows = (from, to) => state.list.slice(from, to).map(row).join('');
  const renderHeader = () => { if (th) th.className = 'el-table__cell is-leaf' + (cfg.sortable ? ' is-sortable' : '') + (state.order ? ' ' + state.order : ''); };
  function setOrder(order) {
    state.order = order; renderHeader();
    state.loading = true; state.reloads++; mask.style.display = '';
    setTimeout(() => {
      state.list = fetchList(state.order); state.loaded = BATCH; tbody.innerHTML = rows(0, BATCH); body.scrollTop = 0;
      state.loading = false; mask.style.display = 'none';
    }, cfg.reloadMs);
  }
  if (th && cfg.sortable) {
    th.querySelectorAll('.sort-caret').forEach(caret => caret.addEventListener('click', event => {
      event.stopPropagation();
      const given = caret.classList.contains('descending') ? 'descending' : 'ascending';
      if (cfg.ignoreSort) { state.clicks.push(given + ':ignored'); return; }
      state.clicks.push(given); setOrder(state.order === given ? '' : given);
    }));
    th.addEventListener('click', () => {
      if (cfg.ignoreSort) { state.clicks.push('header:ignored'); return; }
      state.clicks.push('header'); setOrder(state.order === '' ? 'ascending' : state.order === 'ascending' ? 'descending' : '');
    });
  }
  body.addEventListener('scroll', () => {
    if (state.loading || state.loaded >= state.list.length || body.scrollHeight - body.clientHeight - body.scrollTop >= 100) return;
    const from = state.loaded; state.loaded = Math.min(from + BATCH, state.list.length); state.lazyLoads++;
    tbody.insertAdjacentHTML('beforeend', rows(from, state.loaded));
  });
  window.__idleSortState = () => ({ order: state.order, clicks: [...state.clicks], reloads: state.reloads, lazyLoads: state.lazyLoads, loaded: state.loaded });
  renderHeader(); tbody.innerHTML = rows(0, BATCH);
}
// 30 台主机，候选按默认顺序是第 18 台（第二批），空闲 8 卡，其余 0～3 卡；withTarget 为 false 时候选不在列表中。
export function idleSortPage({ order = '', sortable = true, label = '空闲GPU', ignoreSort = false, duplicateHeader = false, withTarget = true, reloadMs = 300 } = {}) {
  const hosts = Array.from({ length: 30 }, (_, index) => index === 17 && withTarget ? { id: IDLE_TARGET, number: '917机', idle: 8 }
    : { id: 'synthetic-idle-' + String(index).padStart(2, '0'), number: (900 + index) + '机', idle: index % 4 });
  const caret = sortable ? '<span class="caret-wrapper"><i class="sort-caret ascending"></i><i class="sort-caret descending"></i></span>' : '';
  const head = id => '<div class="el-table__header-wrapper"><table class="el-table__header"><thead><tr>'
    + ['', '主机ID', '算力型号/显存', null, '每GPU分配', '数据盘', '驱动/CUDA', '价格'].map(text => text === null
      ? '<th' + (id ? ' id="' + id + '"' : '') + ' class="el-table__cell is-leaf' + (sortable ? ' is-sortable' : '') + '"><div class="cell">' + label + caret + '</div></th>'
      : '<th class="el-table__cell is-leaf"><div class="cell">' + text + '</div></th>').join('') + '</tr></thead></table></div>';
  return '<!doctype html><meta charset="utf-8"><title>合成资源表夹具</title><style>body{font:14px sans-serif;margin:16px}'
    + '.el-table{position:relative;width:1100px;margin-bottom:16px}table{border-collapse:collapse;table-layout:fixed;width:100%}'
    + 'th,td{border-bottom:1px solid #ddd;padding:0 8px;text-align:left}td{height:49px}.cell{line-height:20px}'
    + '.el-table__body-wrapper{max-height:300px;overflow-y:auto;overflow-anchor:none}'
    + '.caret-wrapper{display:inline-flex;flex-direction:column;align-items:center;height:14px;width:24px;vertical-align:middle;cursor:pointer;position:relative}'
    + '.sort-caret{width:0;height:0;border:solid 5px transparent;position:absolute;left:7px}'
    + '.sort-caret.ascending{border-bottom-color:#a8abb2;top:-5px}.sort-caret.descending{border-top-color:#a8abb2;bottom:-3px}'
    + '.ascending .sort-caret.ascending{border-bottom-color:#409eff}.descending .sort-caret.descending{border-top-color:#409eff}'
    + '.el-loading-mask{position:absolute;inset:0;background:rgba(255,255,255,.9);z-index:2000}</style><body>'
    + '<div class="el-table" id="table">' + head('idle') + '<div class="el-table__body-wrapper"><table class="el-table__body"><tbody></tbody></table></div>'
    + '<div class="el-loading-mask" style="display:none">加载中</div></div>'
    + (duplicateHeader ? '<div class="el-table">' + head('') + '</div>' : '')
    + '<script>(' + fixtureMain.toString() + ')(' + JSON.stringify({ hosts, order, sortable, ignoreSort, reloadMs }) + ');</script></body>';
}
// expect：sorted 为 sortByIdle 的返回值，clicks 为页面收到的点击（排序箭头或表头），order 为页面最后的排序，
// read 为本次读到的主机数，lazyLoads 为滚动加载的批数，reloads 为页面因排序重新取列表的次数。
export const IDLE_SORT_SCENARIOS = [
  { id: 'sort-desc', title: '未排序：点一次降序箭头，等加载遮罩消失，候选排到第一批', page: { reloadMs: 700 },
    expect: { sorted: true, clicks: ['descending'], order: 'descending', found: true, read: 10, lazyLoads: 0, reloads: 1 } },
  { id: 'already-desc', title: '已按空闲降序（如沿用预热页面）：先点一次取消、再点回降序，让页面重新取列表，不用旧列表', page: { order: 'descending' },
    expect: { sorted: true, clicks: ['descending', 'descending'], order: 'descending', found: true, read: 10, lazyLoads: 0, reloads: 2 } },
  { id: 'already-desc-ignored', title: '已按空闲降序但点了没有反应：只点一次，不算重新取了列表（沿用预热页面时据此重开）', page: { order: 'descending', ignoreSort: true },
    expect: { sorted: false, clicks: ['descending:ignored'], order: 'descending', found: true, read: 10, lazyLoads: 0, reloads: 0 } },
  { id: 'ascending', title: '当前按空闲升序（候选在最后一批）：点一次降序箭头', page: { order: 'ascending' },
    expect: { sorted: true, clicks: ['descending'], order: 'descending', found: true, read: 10, lazyLoads: 0, reloads: 1 } },
  { id: 'click-ignored', title: '点了没有变成降序：只点两次，按原顺序滚动找到候选', page: { ignoreSort: true },
    expect: { sorted: false, clicks: ['descending:ignored', 'descending:ignored'], order: '', found: true, minLazyLoads: 1 } },
  { id: 'renamed-header', title: '表头文字不是「空闲GPU」：不点击，按原顺序找', page: { label: '空闲GPU/总数' },
    expect: { sorted: false, clicks: [], order: '', found: true, minLazyLoads: 1 } },
  { id: 'duplicate-header', title: '页面上有两个「空闲GPU」表头：不点击，按原顺序找', page: { duplicateHeader: true },
    expect: { sorted: false, clicks: [], order: '', found: true, minLazyLoads: 1 } },
  { id: 'not-sortable', title: '「空闲GPU」表头没有排序箭头：不点击，按原顺序找', page: { sortable: false },
    expect: { sorted: false, clicks: [], order: '', found: true, minLazyLoads: 1 } },
  { id: 'gone-after-sort', title: '排序后列表里没有候选：读完全部 30 台才判定（已知限制）', page: { withTarget: false },
    expect: { sorted: true, clicks: ['descending'], order: 'descending', found: false, exhausted: true, read: 30, lazyLoads: 2 } },
];
// 与提交前准备相同的两步：先 sortByIdle，再按候选 ID scanHosts。用程序自己的 settle（等 networkidle、等加载遮罩消失、再等 400ms）。
export async function runIdleSortScenario(Adapter, scenario, open) {
  const page = await open(idleSortPage(scenario.page), scenario.id);
  const adapter = new Adapter('unused-isolated-idle-sort-profile');
  adapter.page = page;
  let sorted = null, scan = null, error = null; const started = Date.now();
  try {
    sorted = await adapter.sortByIdle();
    scan = await adapter.scanHosts('北京B区', { untilId: IDLE_TARGET, model: 'RTX 4090' });
  } catch (caught) { error = caught; }
  const elapsedMs = Date.now() - started, state = await page.evaluate(() => window.__idleSortState());
  await page.close();
  return { id: scenario.id, title: scenario.title, sorted, found: scan?.found === true, exhausted: scan?.exhausted === true, read: scan?.hosts.length ?? 0,
    clicks: state.clicks, order: state.order, reloads: state.reloads, lazyLoads: state.lazyLoads, error: error ? String(error.message).slice(0, 300) : '', elapsedMs };
}
export function checkIdleSortExpectation(scenario, result) {
  const expect = scenario.expect, problems = result.error ? ['error ' + result.error] : [];
  for (const key of ['sorted', 'order', 'found', 'exhausted', 'read', 'lazyLoads', 'reloads'])
    if (key in expect && result[key] !== expect[key]) problems.push(key + ' ' + JSON.stringify(result[key]) + ' ≠ ' + JSON.stringify(expect[key]));
  if (JSON.stringify(result.clicks) !== JSON.stringify(expect.clicks)) problems.push('clicks ' + JSON.stringify(result.clicks) + ' ≠ ' + JSON.stringify(expect.clicks));
  if ('minLazyLoads' in expect && result.lazyLoads < expect.minLazyLoads) problems.push('lazyLoads ' + result.lazyLoads + ' < ' + expect.minLazyLoads);
  return problems;
}
