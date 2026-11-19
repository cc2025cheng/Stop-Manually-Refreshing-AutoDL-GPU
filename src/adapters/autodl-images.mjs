// 新建实例的“我的镜像”“社区镜像”。依据 2026-11-19 读取的 AutoDL 公开前端代码（未登录取得的静态资源），只操作可见页面：
// 不调用平台私有接口、不读页面内部状态。识别不清（重名、未就绪、CUDA 不明、版本不存在、页面结构变化）时停止，
// 不改用相似名称、其他版本或其他来源。官方基础镜像仍走 autodl.mjs 中原有的四级菜单流程，克隆继承源实例系统盘。
import { AppError, fail } from '../errors.mjs';
import { createImageSource, imageRefKey, privateImageId, communityImageVersion, validImageName } from '../images.mjs';

const BASE = 'https://www.autodl.com';
export const PRIVATE_IMAGE_URL = BASE + '/console/image';
const LIMITED_RETRY = { retryable: true, maxRetries: 2 };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const compact = text => String(text ?? '').replace(/\s+/g, '');
export const cleanText = text => String(text ?? '').replace(/\s+/g, ' ').trim();
const lines = text => String(text ?? '').split(/\r?\n/).map(cleanText).filter(Boolean);
const quoted = text => '“' + cleanText(text).slice(0, 60) + '”';
// 创建页“镜像”一栏的单选按钮按原生单选框的值定位（AutoDL 前端：basicImage、CodeWithGPU、customImage），
// 去掉角标后的文字必须是对应名称；社区镜像按钮另带“hot”角标（.image-tag），只接受这个已知角标。
export const IMAGE_SOURCE_RADIOS = Object.freeze({
  official: Object.freeze({ value: 'basicImage', label: '基础镜像', tags: Object.freeze([]) }),
  private: Object.freeze({ value: 'customImage', label: '我的镜像', tags: Object.freeze([]) }),
  community: Object.freeze({ value: 'CodeWithGPU', label: '社区镜像', tags: Object.freeze(['hot']) }),
});
// 社区镜像搜索框的“镜像名称”模式；另一种“应用名称/ID”是 AutoDL.Art 应用，本程序不支持。
const COMMUNITY_SEARCH_MODE = Object.freeze({ value: 'image', label: '镜像名称', tags: Object.freeze([]) });
// 创建页社区镜像区域的按钮（AutoDL 前端 cg-image-app 组件）：未选镜像时写“搜索镜像”，已选时写“重新选择”，两者都只打开搜索框。
// 它与实例列表里会重置系统盘的“更换镜像”无关；程序只在新建表单页面点击它。
export const COMMUNITY_OPEN_TEXT = Object.freeze(['搜索镜像', '重新选择']);
const COMMUNITY_DIALOG = '.cg-image-dialog:visible';
const PRIVATE_SELECT = '.el-select.custom-image:visible';
const PRIVATE_POPPER = '.el-select__popper.my-image-select:visible';
const IMAGE_ROWS = 'table tbody tr:visible';
const EMPTY_TEXT = /^(?:暂无数据|暂无镜像|暂无记录|无数据)$/;

// “CUDA 12.1”（我的镜像“原基础镜像信息”）或“CUDA版本：12.1”（社区镜像版本）；华为、摩尔线程的镜像写 CANN、MUSA。
function cudaFrom(rows, pattern) {
  const found = rows.map(row => row.match(pattern)).filter(Boolean);
  if (found.length !== 1) return { cuda: null, cudaNote: found.length ? '有多条版本信息，无法确认 CUDA' : '页面没有写明 CUDA 版本' };
  const [, kind, version] = found[0];
  if (kind.toUpperCase() !== 'CUDA') return { cuda: null, cudaNote: '基于 ' + kind.toUpperCase() + '，本程序只支持 NVIDIA CUDA 环境' };
  if (version === '-') return { cuda: null, cudaNote: '页面没有写明 CUDA 版本' };
  if (!/^1\d\.\d{1,2}$/.test(version)) return { cuda: null, cudaNote: 'CUDA 版本' + quoted(version) + '无法识别' };
  return { cuda: version, cudaNote: '' };
}
export const privateImageCuda = text => cudaFrom(lines(text), /^(CUDA|CANN|MUSA)\s+(\S+)$/i);
export const communityVersionCuda = text => cudaFrom(lines(text), /^(CUDA|CANN|MUSA)版本[：:]\s*(\S+)$/i);
const PRIVATE_STATUS = ['就绪', '保存中', '保存失败'];
// “我的镜像”表格一行：镜像UUID、镜像名称、状态、原基础镜像信息（框架、Python、CUDA）。缺列或 UUID、名称不合格时返回 null。
export function parsePrivateImageRow({ cells = [] } = {}) {
  const cell = header => { const list = cells.filter(item => compact(item.header) === header); return list.length === 1 ? list[0].text : null; };
  const id = cleanText(cell('镜像UUID')), name = cleanText(cell('镜像名称')), statusText = cleanText(cell('状态')), base = cell('原基础镜像信息');
  if (!privateImageId(id) || !validImageName(name) || base === null || !statusText) return null;
  const status = PRIVATE_STATUS.find(label => statusText.startsWith(label)) || statusText.slice(0, 20);
  const info = lines(base), python = info.map(row => row.match(/^Python\s+(\S+)$/i)?.[1]).find(Boolean) || '';
  return { id, name, status, ready: statusText === '就绪', share: cleanText(cell('共享信息')).slice(0, 40),
    framework: (info.find(row => !/^(?:Python|CUDA|CANN|MUSA)\s/i.test(row)) || '').slice(0, 60), python: python.slice(0, 20), ...privateImageCuda(base) };
}
// 同名镜像数量（含他人共享）：创建页下拉只显示名称，重名时无法确认会选中哪一个。
export function summarizePrivateImages(images) {
  const counts = new Map();
  for (const image of images) counts.set(image.name, (counts.get(image.name) || 0) + 1);
  return images.map(image => {
    const problem = counts.get(image.name) > 1 ? '与其他镜像重名，创建页只显示名称，无法区分'
      : !image.ready ? '状态为“' + image.status + '”，不是“就绪”' : !image.cuda ? image.cudaNote : '';
    return { ...image, selectable: !problem, problem };
  });
}
// 提交前按任务记录的 UUID 重新核对目录：名称一致且唯一、状态就绪、CUDA 与任务一致。任何一项不符都不提交，不改用其他镜像。
export function checkPrivateImage(images, ref, cuda) {
  const byId = images.filter(image => image.id === ref.id);
  if (!byId.length) fail('IMAGE_MISSING', '“我的镜像”中已没有 UUID 为 ' + ref.id + ' 的镜像（可能已删除或换了账号）；未提交，不会改用其他镜像。请重新同步我的镜像后建任务');
  if (byId.length > 1) fail('DOM_CHANGED', '“我的镜像”列表中同一个 UUID 出现多行，已停止核对');
  const [image] = byId;
  if (image.name !== ref.name) fail('IMAGE_CHANGED', 'UUID ' + ref.id + ' 的镜像现在名为' + quoted(image.name) + '，与任务记录的' + quoted(ref.name) + '不一致；创建页只能按名称选择，未提交');
  const same = images.filter(item => item.name === ref.name).length;
  if (same !== 1) fail('IMAGE_AMBIGUOUS', '“我的镜像”中有 ' + same + ' 个名为' + quoted(ref.name) + '的镜像（含他人共享），创建页只显示名称，无法确认会选中哪一个；未提交。请在 AutoDL 改名后重新同步');
  if (!image.ready) fail('IMAGE_NOT_READY', '镜像' + quoted(ref.name) + '当前状态为“' + image.status + '”，不是“就绪”；未提交', LIMITED_RETRY);
  if (!image.cuda) fail('IMAGE_CUDA', '无法确认镜像' + quoted(ref.name) + '的 CUDA（' + image.cudaNote + '）；未提交');
  if (image.cuda !== cuda) fail('IMAGE_CUDA', '镜像' + quoted(ref.name) + '的 CUDA 现为 ' + image.cuda + '，与任务的 CUDA ' + cuda + ' 不一致；未提交，不会按旧版本筛选主机');
  return image;
}
// 社区镜像的一个版本：“v1.0”，以及“框架：…”“CUDA版本：…”“镜像大小：…”。
export function parseCommunityVersion({ ver, config, active } = {}) {
  const version = cleanText(ver);
  if (!communityImageVersion(version)) return null;
  const framework = lines(config).find(row => row.startsWith('框架：'))?.slice(3) || '';
  return { version, framework: framework.slice(0, 60), active: active === true, ...communityVersionCuda(config) };
}
export function communitySelectedText(ref) { return ref.name + ':' + ref.version; }

// ---- 以下函数在浏览器页面内执行，只读取可见元素 ----
function readRadios(labels) {
  return labels.map(label => {
    const input = label.querySelector('input[type="radio"]'), copy = label.cloneNode(true);
    const tags = [...copy.querySelectorAll('.image-tag')].map(tag => { const text = tag.textContent.trim(); tag.remove(); return text; });
    return { value: input ? input.value : null, text: copy.textContent.replace(/\s+/g, ' ').trim(), tags, checked: !!input && input.checked,
      styled: label.classList.contains('is-active') || label.classList.contains('is-checked') || label.getAttribute('aria-checked') === 'true',
      disabled: !input || input.disabled || label.classList.contains('is-disabled') || label.getAttribute('aria-disabled') === 'true' };
  });
}
function readPrivateOptions(items) {
  return items.map(item => {
    const box = item.querySelector('.my-image-item'), name = box ? [...box.children].find(el => el.tagName === 'SPAN' && !el.classList.contains('region')) : null;
    return { name: name ? name.textContent.replace(/\s+/g, ' ').trim() : null, disabled: item.classList.contains('is-disabled') };
  });
}
function readCommunityItems(items) {
  return items.map(item => { const names = item.querySelectorAll('.image-name'); return { name: names.length === 1 ? names[0].textContent.replace(/\s+/g, ' ').trim() : null }; });
}
function readCommunityVersions(items) {
  return items.map(item => ({ ver: item.querySelector('.ver')?.textContent || '', config: item.querySelector('.version-config')?.innerText || '',
    active: item.classList.contains('is-active') }));
}
// 分页：“共 N 条”、当前页码、下一页按钮。
function readPager() {
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const pagers = [...document.querySelectorAll('.el-pagination')].filter(visible);
  if (pagers.length !== 1) return { count: pagers.length };
  const pager = pagers[0], total = (pager.querySelector('.el-pagination__total')?.textContent || '').replace(/\s+/g, '').match(/^共(\d+)条$/);
  const active = [...pager.querySelectorAll('.el-pager li.number.active')].map(li => li.textContent.trim()), next = pager.querySelectorAll('button.btn-next');
  return { count: 1, total: total ? Number(total[1]) : null, page: active.length === 1 && /^\d+$/.test(active[0]) ? Number(active[0]) : null,
    next: next.length !== 1 ? 'unknown' : next[0].disabled || next[0].getAttribute('aria-disabled') === 'true' ? 'disabled' : 'enabled' };
}
const PRIVATE_OPTION_TEXT = item => { const box = item.querySelector('.my-image-item'), name = box ? [...box.children].find(el => el.tagName === 'SPAN' && !el.classList.contains('region')) : null; return name ? name.textContent.replace(/\s+/g, ' ').trim() : null; };
const COMMUNITY_ITEM_TEXT = item => { const names = item.querySelectorAll('.image-name'); return names.length === 1 ? names[0].textContent.replace(/\s+/g, ' ').trim() : null; };
const VERSION_TEXT = item => (item.querySelector('.ver')?.textContent || '').replace(/\s+/g, ' ').trim();
function pageAdvanced([page, before]) {
  const visible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const pager = [...document.querySelectorAll('.el-pagination')].find(visible);
  const active = pager ? [...pager.querySelectorAll('.el-pager li.number.active')].map(li => li.textContent.trim()) : [];
  const rows = JSON.stringify([...document.querySelectorAll('table tbody tr')].filter(visible).map(row => row.innerText));
  return rows !== before && (page === null || (active.length === 1 && Number(active[0]) === page + 1));
}
function markMessages() { window.__autodlImageSeen = new WeakSet(document.querySelectorAll('.el-message')); }
function newMessages() {
  const seen = window.__autodlImageSeen || new WeakSet();
  return [...document.querySelectorAll('.el-message')].filter(el => !seen.has(el) && el.getClientRects().length > 0).map(el => el.innerText.replace(/\s+/g, ' ').trim());
}

// ---- 适配器方法：混入 AutoDLBrowserAdapter，this 可以是任务主页面，也可以是只读的独立标签页视图 ----
export const customImageMethods = {
  imageRadios(root, option) {
    return root.locator('label[role="radio"]:visible').filter({ has: this.page.locator('input[type="radio"][value="' + option.value + '"]') });
  },
  checkImageRadio(rows, option) {
    if (rows.length !== 1) fail('IMAGE_DOM', '无法唯一定位“' + option.label + '”选项（找到 ' + rows.length + ' 个），请检查 AutoDL 页面是否更新');
    const [row] = rows;
    if (row.text !== option.label || row.tags.some(tag => !option.tags.includes(tag)))
      fail('IMAGE_DOM', '要点击的选项文字是' + quoted([row.text, ...row.tags].join(' ')) + '，不是“' + option.label + '”，未点击');
    return row;
  },
  async chooseImageRadio(root, option) {
    let row = this.checkImageRadio(await this.imageRadios(root, option).evaluateAll(readRadios), option);
    if (row.checked && row.styled) return false;
    if (row.disabled) fail('OPTION_DISABLED', 'AutoDL 选项“' + option.label + '”当前不可用');
    await this.imageRadios(root, option).click();
    await this.settle();
    row = this.checkImageRadio(await this.imageRadios(root, option).evaluateAll(readRadios), option);
    if (!row.checked || !row.styled) fail('DOM_CHANGED', '未能选中“' + option.label + '”');
    return true;
  },
  assertCreateForm() {
    let url = null; try { url = new URL(this.page.url()); } catch {}
    if (!url || url.origin !== BASE || !/^\/create\/?$/.test(url.pathname)) fail('CREATE_URL', '当前页面不是 AutoDL 新建实例表单，未点击镜像选项');
  },
  // 点击前再核对同一节点的文字，页面重排后不按旧位置点错。
  async clickExactImage(locator, read, text, label) {
    const handles = await locator.elementHandles();
    try {
      const matched = [];
      for (const handle of handles) if (await handle.evaluate(read) === text) matched.push(handle);
      if (matched.length !== 1) fail('IMAGE_CHANGED', '点击前' + label + quoted(text) + '已变化（找到 ' + matched.length + ' 个），未点击；本次未提交', LIMITED_RETRY);
      await matched[0].click({ timeout: 5000 });
    } finally { await Promise.all(handles.map(handle => handle.dispose().catch(() => {}))); }
  },
  async checkImageFormError() {
    const errors = (await this.page.locator('.card.image .el-form-item__error:visible, .cg-image .error:visible').allInnerTexts()).map(cleanText).filter(Boolean);
    if (errors.length) fail('IMAGE_VERIFY', '创建页镜像一栏提示' + quoted(errors[0]) + '；未提交', LIMITED_RETRY);
  },
  // ---- “我的镜像”目录：/console/image 表格（只读），按页读完并核对“共 N 条” ----
  async readPrivateImagePage() {
    const rows = await this.tableRows(IMAGE_ROWS), filled = rows.filter(row => cleanText(row.text));
    if (!filled.length) {
      const empty = await this.page.locator('.el-table__empty-text:visible').allInnerTexts();
      if (!empty.some(text => EMPTY_TEXT.test(text.trim()))) throw new AppError('LIST_LOADING', '“我的镜像”列表尚无可核实的内容或空态，请稍后重新读取', { retryable: true });
    }
    const images = filled.map(parsePrivateImageRow);
    if (images.some(image => !image)) fail('DOM_CHANGED', '“我的镜像”列表中有无法核实 UUID、名称、状态或原基础镜像信息的行，已停止读取；请核对 AutoDL 页面');
    if (new Set(images.map(image => image.id)).size !== images.length) fail('DOM_CHANGED', '“我的镜像”同一页出现重复的 UUID，已停止读取');
    return { before: JSON.stringify(rows.map(row => row.text)), images };
  },
  async privateImageDirectory() {
    await this.goto(PRIVATE_IMAGE_URL);
    const images = new Map();
    let tracked = true;
    for (let turn = 0; turn < 100; turn++) {
      if (turn) { await this.settle(); await this.checkPage(); }
      const page = await this.readPrivateImagePage();
      for (const image of page.images) {
        const other = images.get(image.id);
        if (other && JSON.stringify(other) !== JSON.stringify(image)) fail('IMAGE_CHANGED', '读取期间“我的镜像”列表发生变化（' + quoted(image.name) + '），请稍后重新同步', LIMITED_RETRY);
        images.set(image.id, image);
      }
      const pager = await this.page.evaluate(readPager);
      if (pager.count !== 1 || pager.next === 'unknown') fail('DOM_CHANGED', '无法唯一定位“我的镜像”列表的分页，已停止读取；请检查 AutoDL 页面是否更新');
      if (pager.next === 'disabled') {
        if (pager.total !== null && pager.total !== images.size) fail('IMAGE_CHANGED', '“我的镜像”页面显示共 ' + pager.total + ' 条，实际读到 ' + images.size + ' 条，可能读取期间有增减；请稍后重新同步', LIMITED_RETRY);
        if (pager.total === null && !tracked) fail('DOM_CHANGED', '无法确认“我的镜像”各页都已读到（页面没有显示条数和页码），已停止');
        return [...images.values()];
      }
      tracked &&= pager.page !== null;
      const next = this.page.locator('.el-pagination .btn-next:visible');
      if (await next.count() !== 1) fail('DOM_CHANGED', '无法唯一定位“我的镜像”列表的下一页，已停止读取');
      // 等页码加一且列表换成下一页的内容；不重复点击，避免跳过一页。
      await next.click();
      await this.page.waitForFunction(pageAdvanced, [pager.page, page.before], { timeout: 12000 })
        .catch(() => fail('PAGE_STUCK', '“我的镜像”翻页后列表没有变化，已停止读取', LIMITED_RETRY));
    }
    fail('PAGE_LIMIT', '“我的镜像”分页超过100页，已停止读取');
  },
  // 提交前在独立标签页重新读取目录核对任务镜像，与主页面填表并行；主页面不离开新建表单。
  async startPrivateImageCheck(config) {
    const tab = await this.context.newPage(), adapter = this;
    tab.setDefaultTimeout(12000); tab.setDefaultNavigationTimeout(30000);
    await this.page.bringToFront().catch(() => {});
    const view = Object.create(this, {
      page: { value: tab, writable: true },
      browser: { value: async () => { if (tab.isClosed()) fail('IMAGE_TAB', '核对“我的镜像”的标签页已关闭'); return tab; } },
      setSession: { value: (...args) => adapter.setSession(...args) },
    });
    const done = view.privateImageDirectory().then(images => checkPrivateImage(images, config.imageRef, config.cuda));
    done.catch(() => {});
    return { result: () => done, close: () => tab.close().catch(() => {}) };
  },
  // ---- 创建页选择“我的镜像”：下拉只显示名称，按完整名称唯一匹配，选后核对选择框显示的名称 ----
  async selectPrivateImage(name) {
    await this.chooseImageRadio(this.page.locator('body'), IMAGE_SOURCE_RADIOS.private);
    const select = this.page.locator(PRIVATE_SELECT), input = select.locator('input');
    for (const deadline = Date.now() + this.imageListWaitMs; ; await sleep(100)) {
      const count = await select.count();
      if (count > 1) fail('IMAGE_DOM', '创建页有多个“我的镜像”选择框，无法确定');
      if (count === 1 && await input.count() === 1 && await input.isEnabled()) break;
      if (Date.now() >= deadline) fail('IMAGE_MISSING', count ? '创建页“我的镜像”选择框不可用（列表为空或仍在加载）；未提交' : '创建页没有显示“我的镜像”选择框，请检查 AutoDL 页面是否更新', LIMITED_RETRY);
    }
    const popper = this.page.locator(PRIVATE_POPPER), close = () => this.page.keyboard.press('Escape').catch(() => {});
    if (!(await popper.count())) await input.click();
    await popper.first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    if (await popper.count() !== 1) fail('IMAGE_DOM', '无法唯一定位“我的镜像”下拉列表，请检查 AutoDL 页面是否更新');
    const items = popper.locator('li.el-select-dropdown__item'), options = await items.evaluateAll(readPrivateOptions);
    const matched = options.filter(option => option.name === name);
    const problem = options.some(option => option.name === null) ? ['IMAGE_DOM', '“我的镜像”下拉选项的结构无法识别，请检查 AutoDL 页面是否更新']
      : !matched.length ? ['IMAGE_MISSING', '创建页“我的镜像”下拉中没有' + quoted(name) + '（可能不适用于所选主机或尚未就绪）；未提交，不会改用其他镜像']
      : matched.length > 1 ? ['IMAGE_AMBIGUOUS', '创建页“我的镜像”下拉中有 ' + matched.length + ' 个' + quoted(name) + '，无法确认是哪一个；未提交']
      : matched[0].disabled ? ['OPTION_DISABLED', '“我的镜像”中的' + quoted(name) + '当前不可选；未提交'] : null;
    if (problem) { await close(); fail(...problem); }
    await this.clickExactImage(items, PRIVATE_OPTION_TEXT, name, '“我的镜像”选项');
    for (const deadline = Date.now() + 5000; ; await sleep(100)) {
      const value = cleanText(await input.inputValue());
      if (value === name && !(await popper.count())) break;
      if (Date.now() >= deadline) fail('IMAGE_VERIFY', '“我的镜像”选择框显示' + quoted(value || '未选择') + '，不是' + quoted(name) + '；未提交', LIMITED_RETRY);
    }
    await this.checkImageFormError();
    return name;
  },
  // ---- 社区镜像：在搜索框按完整名称搜索，结果名称完全相同才选；版本按版本号完全相同，并读该版本写明的 CUDA ----
  async openCommunityDialog() {
    const dialog = this.page.locator(COMMUNITY_DIALOG);
    // 没有历史选择时，切到社区镜像后 AutoDL 会自动打开搜索框（切换后已等待页面稳定）。
    if (!(await dialog.count())) {
      const button = this.page.locator('.cg-image .cg-image-operate button:visible');
      if (await button.count() !== 1) fail('IMAGE_DOM', '无法唯一定位社区镜像的“搜索镜像”按钮，请检查 AutoDL 页面是否更新');
      const text = cleanText(await button.innerText());
      if (!COMMUNITY_OPEN_TEXT.includes(text)) fail('IMAGE_DOM', '社区镜像按钮的文字是' + quoted(text) + '，不是“搜索镜像”或“重新选择”，未点击');
      this.assertCreateForm();
      await button.click();
      await dialog.first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    }
    if (await dialog.count() !== 1) fail('IMAGE_DOM', '社区镜像搜索框没有打开或不唯一，请检查 AutoDL 页面是否更新');
    return dialog;
  },
  async searchCommunityImage(dialog, name) {
    await this.chooseImageRadio(dialog, COMMUNITY_SEARCH_MODE);
    const input = dialog.locator('.cg-image-search input:not([type="radio"])');
    if (await input.count() !== 1) fail('IMAGE_DOM', '无法唯一定位社区镜像的搜索框，请检查 AutoDL 页面是否更新');
    await input.fill(name);
    const items = dialog.locator('.cg-image-list .cg-image-item');
    let rows = [];
    // 结果在输入后异步返回；只看“搜索结果”，不把热门镜像当成搜索结果。
    for (const deadline = Date.now() + this.communitySearchMs; ; await sleep(100)) {
      const title = cleanText(await dialog.locator('.cg-more-image .title').first().innerText().catch(() => ''));
      rows = title === '搜索结果' && cleanText(await input.inputValue()) === name ? await items.evaluateAll(readCommunityItems) : [];
      if (rows.some(row => row.name === null)) fail('IMAGE_DOM', '社区镜像搜索结果的结构无法识别，请检查 AutoDL 页面是否更新');
      if (rows.some(row => row.name === name) || Date.now() >= deadline) break;
    }
    const matched = rows.filter(row => row.name === name).length;
    if (!matched) fail('IMAGE_MISSING', '社区镜像搜索结果中没有完整名称为' + quoted(name) + '的镜像（或结果尚未加载）；不会改用名称相近的镜像', LIMITED_RETRY);
    if (matched > 1) fail('IMAGE_AMBIGUOUS', '社区镜像搜索结果中有 ' + matched + ' 个名为' + quoted(name) + '的镜像，无法确认是哪一个');
    return items;
  },
  async openCommunityVersions(items, name) {
    await this.clickExactImage(items, COMMUNITY_ITEM_TEXT, name, '社区镜像');
    const popper = this.page.locator('.cg-image-version-popper:visible');
    await popper.first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    if (await popper.count() !== 1) fail('IMAGE_DOM', '社区镜像' + quoted(name) + '的版本列表没有打开或不唯一');
    const versionItems = popper.locator('.image-version-item'), versions = (await versionItems.evaluateAll(readCommunityVersions)).map(parseCommunityVersion);
    if (!versions.length || versions.some(version => !version)) fail('IMAGE_DOM', '社区镜像' + quoted(name) + '的版本列表为空或版本号无法识别');
    if (new Set(versions.map(version => version.version)).size !== versions.length) fail('IMAGE_AMBIGUOUS', '社区镜像' + quoted(name) + '的版本列表中有重复的版本号');
    return { versionItems, versions };
  },
  async communitySelected() {
    const nodes = this.page.locator('.cg-image .selected-image:visible'), count = await nodes.count();
    if (count > 1) fail('IMAGE_DOM', '页面上有多个已选社区镜像，无法确认');
    return count ? cleanText(await nodes.innerText()) : '';
  },
  async selectCommunityImage(ref, cuda) {
    await this.chooseImageRadio(this.page.locator('body'), IMAGE_SOURCE_RADIOS.community);
    const dialog = await this.openCommunityDialog();
    const { versionItems, versions } = await this.openCommunityVersions(await this.searchCommunityImage(dialog, ref.name), ref.name);
    const picked = versions.find(version => version.version === ref.version);
    if (!picked) fail('IMAGE_MISSING', '社区镜像' + quoted(ref.name) + '没有版本 ' + ref.version + '（当前有：' + versions.map(v => v.version).slice(0, 12).join('、') + '）；未提交，不会改用其他版本');
    if (!picked.cuda) fail('IMAGE_CUDA', '无法确认社区镜像' + quoted(communitySelectedText(ref)) + '的 CUDA（' + picked.cudaNote + '）；未提交');
    if (picked.cuda !== cuda) fail('IMAGE_CUDA', '社区镜像' + quoted(communitySelectedText(ref)) + '的 CUDA 现为 ' + picked.cuda + '，与任务的 CUDA ' + cuda + ' 不一致；未提交');
    const expected = communitySelectedText(ref);
    await this.page.evaluate(markMessages);
    await this.clickExactImage(versionItems, VERSION_TEXT, ref.version, '社区镜像版本');
    // AutoDL 核对版本可用后关闭搜索框，表单显示“名称:v版本”；版本暂不可用时提示并保持搜索框打开。
    for (const deadline = Date.now() + this.communityConfirmMs; ; await sleep(100)) {
      const warning = (await this.page.evaluate(newMessages)).find(text => /不可用/.test(text));
      if (warning) fail('IMAGE_UNAVAILABLE', 'AutoDL 提示' + quoted(warning) + '（社区镜像 ' + expected + '）；未提交', LIMITED_RETRY);
      const open = await this.page.locator(COMMUNITY_DIALOG).count(), selected = await this.communitySelected();
      if (!open && selected === expected) break;
      if (Date.now() >= deadline) fail('IMAGE_VERIFY', '选择社区镜像后页面显示' + quoted(selected || '未选择') + (open ? '，搜索框仍未关闭' : '') + '，不是' + quoted(expected) + '；未提交', LIMITED_RETRY);
    }
    await this.checkImageFormError();
    return { name: ref.name, version: picked.version, cuda: picked.cuda, image: expected };
  },
  // 只读：在独立标签页的新建表单中搜索并列出版本，不选择任何版本。
  async communityImageVersions(name) {
    await this.goto(BASE + '/create');
    await this.chooseImageRadio(this.page.locator('body'), IMAGE_SOURCE_RADIOS.community);
    const dialog = await this.openCommunityDialog();
    const { versions } = await this.openCommunityVersions(await this.searchCommunityImage(dialog, name), name);
    return { name, versions: versions.map(version => ({ ...version, selectable: !!version.cuda, problem: version.cuda ? '' : version.cudaNote })) };
  },
  // 准备阶段：官方镜像沿用原四级菜单；我的镜像、社区镜像在选中候选主机后选择，镜像身份取自页面实际读到并核对过的值。
  async prepareImage(config, imageCheck) {
    const source = createImageSource(config);
    if (source === 'official') return { image: await this.selectImage(config) };
    if (source === 'private') {
      const name = await this.selectPrivateImage(config.imageRef.name), verified = await imageCheck.result();
      if (verified.name !== name) fail('IMAGE_VERIFY', '创建页所选镜像与“我的镜像”目录核对结果不一致；未提交');
      return { image: name, imageKey: imageRefKey('private', { name: verified.name, id: verified.id }, verified.cuda) };
    }
    const picked = await this.selectCommunityImage(config.imageRef, config.cuda);
    return { image: picked.image, imageKey: imageRefKey('community', { name: picked.name, version: picked.version }, picked.cuda) };
  },
  // 点击前复核：镜像来源仍是任务所选，表单显示的镜像与准备时一致，镜像一栏没有错误提示。
  async verifyCustomImage(config, quote) {
    const option = IMAGE_SOURCE_RADIOS[createImageSource(config)];
    const rows = await this.imageRadios(this.page.locator('body'), option).evaluateAll(readRadios);
    if (rows.length !== 1 || !rows[0].checked || !rows[0].styled) fail('IMAGE_CHANGED', '镜像来源已不是“' + option.label + '”；未提交');
    if (option === IMAGE_SOURCE_RADIOS.private) {
      const input = this.page.locator(PRIVATE_SELECT + ' input');
      if (await input.count() !== 1 || cleanText(await input.inputValue()) !== quote.image) fail('IMAGE_CHANGED', '“我的镜像”选择已改变；未提交');
    } else {
      if (await this.page.locator(COMMUNITY_DIALOG).count()) fail('IMAGE_CHANGED', '社区镜像搜索框仍在打开；未提交');
      if (await this.communitySelected() !== quote.image) fail('IMAGE_CHANGED', '社区镜像选择已改变；未提交');
    }
    await this.checkImageFormError();
  },
  // 表单“同步我的镜像”“搜索社区镜像”：独立标签页只读，结束后关闭，不影响监测任务所用的页面。
  async customImages(request) {
    return this.withModelTab(async view => request.source === 'private'
      ? { source: 'private', images: summarizePrivateImages(await view.privateImageDirectory()), from: 'AutoDL 我的镜像列表', checkedAt: Date.now() }
      : { source: 'community', ...await view.communityImageVersions(request.name), from: 'AutoDL 社区镜像搜索结果', checkedAt: Date.now() },
    { code: 'IMAGE_TAB', label: '镜像目录' });
  },
};
