import { fail } from '../errors.mjs';
import { gpuKey } from '../matching.mjs';
import { summarizeGpuUnitPrices } from '../gpu-unit-prices.mjs';
import { parseListedUnitPrice } from './dom.mjs';

const CREATE = 'https://www.autodl.com/create';
const PAGER = '.el-pagination:visible';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 同时读取分页状态和价格行，避免把两个不同加载阶段的 DOM 拼成一个结果。
function priceListSnapshot() {
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible';
  const headerLabel = el => el.innerText.normalize('NFKC').replace(/\s+/g, '');
  const columnClass = el => [...el.classList].find(name => /^el-table_\d+_column_\d+$/.test(name));
  function currentPriceText(node) {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (node.nodeType !== Node.ELEMENT_NODE || /^(?:DEL|S|STRIKE)$/.test(node.tagName) || !visible(node)
      || getComputedStyle(node).textDecorationLine.includes('line-through')) return '';
    return [...node.childNodes].map(currentPriceText).join(' ');
  }
  const rows = [];
  for (const table of document.querySelectorAll('table')) {
    if (!visible(table) || !table.tBodies.length) continue;
    const headers = table.tHead?.rows.length === 1 ? [...table.tHead.rows[0].cells] : [];
    const wrapper = table.closest('.el-table');
    const shared = wrapper ? [...wrapper.querySelectorAll('thead th')].filter(th => th.closest('.el-table') === wrapper) : headers;
    const priceHeaders = shared.filter(th => visible(th) && headerLabel(th) === '价格(单卡)');
    const priceClasses = new Set(priceHeaders.map(columnClass));
    if (!priceHeaders.length || priceClasses.size !== 1 || (priceClasses.has(undefined) && priceHeaders.length !== 1)) continue;
    for (const body of table.tBodies) for (const row of body.rows) {
      if (!visible(row)) continue;
      const id = row.querySelector('input[type="radio"]')?.value;
      if (!id) continue;
      const cells = [...row.cells];
      const priceCells = cells.filter(td => !!columnClass(td) && priceClasses.has(columnClass(td)));
      // Element UI 拆开表头和表体时用列 class，同一个简单表格也可用明确的列号。
      const priceCell = priceCells.length === 1 ? priceCells[0] : priceCells.length === 0 &&
        headers.includes(priceHeaders[0]) && headers.length === cells.length && [...headers, ...cells].every(el => el.colSpan === 1 && el.rowSpan === 1)
        ? cells[priceHeaders[0].cellIndex] : null;
      rows.push({ id, cells: cells.map(td => td.innerText), priceText: priceCell ? currentPriceText(priceCell) : '' });
    }
  }
  const pagers = [...document.querySelectorAll('.el-pagination')].filter(visible);
  const [pager] = pagers;
  const canClick = el => !!el && !el.disabled && el.getAttribute('aria-disabled') !== 'true' && !el.matches('.disabled, .is-disabled');
  const prev = canClick(pager?.querySelector('.btn-prev'));
  const next = canClick(pager?.querySelector('.btn-next'));
  const active = [...(pager?.querySelectorAll('.number.active, .number.is-active, .number[aria-current="page"]') || [])].filter(visible);
  const page = pagers.length > 1 || active.length > 1 ? null : active.length === 1 && /^\d+$/.test(active[0].innerText.trim())
    ? Number(active[0].innerText.trim()) : !prev && !next ? 1 : null;
  const busy = [...document.querySelectorAll('.el-loading-mask, [aria-busy="true"]')].some(visible);
  const ids = [...new Set(rows.map(row => row.id))].sort();
  return { rows, ids, page, prev, next, busy };
}

async function readPriceList(view) {
  const url = new URL(view.page.url());
  if (url.origin + url.pathname.replace(/\/$/, '') !== CREATE) {
    await view.checkPage();
    fail('PRICE_PAGE', '单价标签页已离开 AutoDL 创建页');
  }
  return view.page.evaluate(priceListSnapshot);
}

async function waitPriceList(view, { page, previous, changedRegion = false } = {}) {
  const deadline = Date.now() + view.modelMenuWaitMs;
  const oldIds = new Set(previous?.ids || []);
  for (;;) {
    const current = await readPriceList(view);
    const moved = !oldIds.size || (changedRegion
      ? current.ids.every(id => !oldIds.has(id))
      : current.ids.length !== oldIds.size || current.ids.some(id => !oldIds.has(id)));
    if (!current.busy && current.rows.length && current.page && current.prev === (current.page > 1) && (!page || current.page === page) && moved) return current;
    if (Date.now() >= deadline) {
      await view.checkPage();
      fail('PRICE_PAGE', '未能确认单卡价格列表已加载到目标地区或页码');
    }
    await sleep(120);
  }
}

function allModelsSelected(options) {
  const all = options.filter(option => option.kind === 'all');
  const models = options.filter(option => option.kind === 'model');
  return all.length === 1 ? all[0].checked === true
    : !all.length && models.length > 0 && models.every(option => option.checked === true);
}

export async function readRegionUnitPrices(view, region, runStep) {
  async function checkRegion() {
    const input = view.radioLabel(region).locator('input[type="radio"]');
    if (await input.count() !== 1 || !(await input.isChecked())) fail('PRICE_FILTER', '无法确认 GPU 列表所在地区');
    const billing = view.radioLabel('按量计费').locator('input[type="radio"]');
    if (await billing.count() !== 1 || !(await billing.isChecked())) fail('PRICE_FILTER', '无法确认单价列表使用按量计费');
  }
  let { current, models } = await runStep(async () => {
    const previous = await readPriceList(view);
    const input = view.radioLabel(region).locator('input[type="radio"]');
    const changedRegion = await input.count() !== 1 || !(await input.isChecked());
    await view.radio(region);
    let options = await view.readModelMenu('');
    if (!allModelsSelected(options) && options.filter(option => option.kind === 'all').length === 1) {
      await view.setCheckbox(view.modelOptionControl('全部'), true, '全部');
      await view.settle();
      options = await view.readModelMenu('');
    }
    if (!allModelsSelected(options)) fail('PRICE_FILTER', '无法确认 GPU 筛选覆盖全部型号');
    let current = await waitPriceList(view, changedRegion ? { previous, changedRegion: true } : {});
    options = await view.readModelMenu('');
    if (!allModelsSelected(options)) fail('PRICE_FILTER', 'GPU 型号筛选在加载时发生变化');
    if (current.page !== 1) {
      const first = view.page.locator(`${PAGER} .number:visible`).filter({ hasText: /^\s*1\s*$/ });
      if (!current.prev || await first.count() !== 1) fail('PRICE_PAGE', '无法回到 GPU 列表第一页');
      await first.click();
      current = await waitPriceList(view, { page: 1, previous: current });
    }
    await checkRegion();
    const models = new Map(options.filter(option => option.kind === 'model').map(({ model }) => [gpuKey(model), model]));
    return { current, models };
  });
  const hosts = [];
  for (;;) {
    hosts.push(...current.rows.map(row => parseListedUnitPrice(row, models)));
    if (!current.next) break;
    if (current.page >= 100) fail('PRICE_PAGE', 'GPU 单价列表翻页达到保护上限');
    current = await runStep(async () => {
      await checkRegion();
      const before = await readPriceList(view);
      if (before.busy || before.page !== current.page || !before.next || !allModelsSelected(await view.modelFilter('')))
        fail('PRICE_PAGE', 'GPU 单价列表在翻页前发生变化');
      const next = view.page.locator(`${PAGER} .btn-next:visible`);
      if (await next.count() !== 1 || !(await next.isEnabled())) fail('PRICE_PAGE', '无法确认 GPU 列表下一页');
      await next.click();
      return waitPriceList(view, { page: current.page + 1, previous: before });
    });
  }
  await runStep(async () => {
    await checkRegion();
    await view.checkPage();
    if (!allModelsSelected(await view.modelFilter(''))) fail('PRICE_FILTER', 'GPU 型号筛选在翻页时发生变化');
  });
  const prices = summarizeGpuUnitPrices(hosts, models);
  if (!prices.length) fail('PRICE_UNAVAILABLE', '没读到可确认的单卡每小时价格');
  return { region, checkedAt: Date.now(), models: prices };
}
