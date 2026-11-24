import path from 'node:path';
import fs from 'node:fs/promises';
import { AppError, fail, redact, messageOf } from '../errors.mjs';
import { gpuKey, archCudaProblem, candidateReasons, verifyQuote, requiredDiskGB, wantsDataDisk } from '../matching.mjs';
import { parseHostRow, parseInstanceRow, parseQuoteText, parseGpuStockLabel, isGpuModelLabel } from './dom.mjs';
import { SESSION_DETAILS, IMAGE_VERIFICATION_MESSAGE, classifySessionSnapshot, readSessionSnapshot, isNetworkAccessDenied, isInstanceListUrl } from './autodl-session.mjs';
import { validateCloneSource } from '../instances.mjs';
import { IMAGE_LEVELS, normalizeImagePrefix, imageLabel, imageCuda, exactImagePath, createImageSource } from '../images.mjs';
import { customImageMethods } from './autodl-images.mjs';
import { readRegionUnitPrices } from './autodl-unit-prices.mjs';
const BASE = 'https://www.autodl.com';
const LIST = `${BASE}/console/instance/list`;
const INTERACTIVE_SESSION = new Set(['login_required', 'expired', 'human_required']);
const isAutoDLPage = page => page && !page.isClosed() && page.url().startsWith(`${BASE}/`);
const escaped = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ALL_OPTION = /^全部(?:\s*[(（]\s*\d+\s*\/\s*\d+\s*[)）])?$/;
// 型号标签按名称定位，并容许库存计数变化；不同后缀（4090D、48GB 等）不会被匹配。
const optionPattern = name => new RegExp('^\\s*' + escaped(name).replace(/\s+/g, '\\s+') + '(?:\\s*[(（]\\s*\\d+\\s*\\/\\s*\\d+\\s*[)）])?\\s*$');
const LIMITED_RETRY = { retryable: true, maxRetries: 2 };
const RACE = { race: true };
const FORM_QUOTE_MAX_AGE = 60000;
const CLONE_SOURCE_MAX_AGE = 15000;
function remainingAge(at, maxAge, now) {
  return Number.isFinite(at) && at <= now ? Math.max(0, at + maxAge - now) : 0;
}
// 登录失效、人工验证、网络被拒等会话问题：换页面重读解决不了，直接报给用户。
const SESSION_ERRORS = ['LOGIN_REQUIRED', 'HUMAN_REQUIRED', 'LOGIN_CHECK_REQUIRED', 'BROWSER_NETWORK_DENIED'];
// 克隆页地址由 AutoDL 克隆对话框生成（2026-10-29 读取其公开前端代码）：id 为源实例；
// copy_data_disk 勾选数据盘时为 "1"、不勾选时为空字符串（不是 "0"），页面按“非空即复制”处理；
// use_address 非空会把源实例的自定义服务地址转给新实例，本程序要求它为空。返回问题说明，没有问题时返回空字符串。
function cloneUrlProblem(url, c) {
  if (url.origin !== BASE || !/\/cloneInstance$/.test(url.pathname)) return '不是 AutoDL 克隆页';
  const id = url.searchParams.get('id') || '';
  if (id !== c.sourceId) return '中的源实例是“' + id.slice(0, 40) + '”，与任务的源实例“' + c.sourceId + '”不一致';
  const copying = !!url.searchParams.get('copy_data_disk');
  if (copying !== wantsDataDisk(c)) return wantsDataDisk(c) ? '没有勾选复制数据盘，与任务设置不一致' : '勾选了复制数据盘，与任务设置不一致';
  if (url.searchParams.get('use_address')) return '选择了把源实例的自定义服务地址转给新实例；本程序不改动源实例';
  return '';
}
// 已绑定的目标实例与任务不符时，写明是哪一项（只写页面上读到的地区、型号、卡数，不写实例 ID）。
function identityProblem(instance, t) {
  if (!instance) return '已不在实例列表中（或列表中读不到这一行）';
  const c = t.config, wrong = [];
  if (!instance.region || !c.regions.includes(instance.region)) wrong.push('地区为“' + (instance.region || '未知') + '”');
  if (gpuKey(instance.gpuModel) !== gpuKey(c.gpuModel)) wrong.push('型号为“' + (instance.gpuModel || '无法识别') + '”');
  if (instance.gpuCount !== c.gpuCount) wrong.push('卡数为 ' + (instance.gpuCount ?? '无法识别'));
  if (instance.id === c.sourceId) wrong.push('是源实例');
  return '在列表中' + (wrong.join('、') || '与任务不符') + '，任务要求 ' + c.regions.join('、') + ' · ' + c.gpuModel + ' × ' + c.gpuCount;
}
// 基线与对账使用官方表格列中的实例 ID。
const isNew = (instance, baseline) => !!instance.id && !baseline.has(instance.id);
const hasId = (instance, id) => instance?.id === id;
const INSTANCE_ROWS = 'table tbody tr:visible';
function readInstanceRows(rows) {
  return rows.map(row => {
    const table = row.closest('table'), wrapper = table.closest('.el-table');
    const headers = table.tHead?.rows.length === 1 ? [...table.tHead.rows[0].cells] : [];
    const shared = wrapper ? [...wrapper.querySelectorAll('thead th')].filter(th => th.closest('.el-table') === wrapper) : [];
    const columnClass = cell => [...cell.classList].find(name => /^el-table_\d+_column_\d+$/.test(name));
    const coordinate = td => {
      const key = columnClass(td);
      const matches = key ? shared.filter(th => th.classList.contains(key)) : [];
      if (matches.length) {
        const labels = new Set(matches.map(th => th.textContent.trim()));
        return labels.size === 1 ? [...labels][0] : null;
      }
      // 只有同一个 table、无合并单元格时才按位置关联。
      if (headers.length === row.cells.length && headers.every(th => th.colSpan === 1 && th.rowSpan === 1)
        && [...row.cells].every(cell => cell.colSpan === 1 && cell.rowSpan === 1)) return headers[td.cellIndex].textContent.trim();
      return null;
    };
    return { text: row.innerText, cells: [...row.cells].map(td => ({ header: coordinate(td), text: td.innerText })) };
  });
}
function isSingleCheckedRadio(inputs) {
  return inputs.length === 1 && inputs[0].checked && !inputs[0].matches(':disabled');
}
function instanceRowsChanged(before) {
  const visible = row => row.getClientRects().length && getComputedStyle(row).visibility !== 'hidden';
  return JSON.stringify([...document.querySelectorAll('table tbody tr')].filter(visible).map(row => row.innerText)) !== before;
}
// 平台拒绝创建时的提示：账户类问题需要人工处理，其余（库存不足、已被占用等）按竞争失败继续监测。
const ACCOUNT_PROBLEM = /余额|欠费|充值|实名|认证|权限|封禁|冻结|限额|上限|配额/;
// 提交期间库存变化可能给出无图标通知。匹配完整提示，沿用提交结果校验和对账。
const STOCK_CHANGED_TEXT = /GPU\s*库存发生变更\s*[，,]\s*请刷新后重新选择/;
const FAILURE_TEXT = new RegExp(/已租满|租满|库存已满|主机已满|售罄|(?:库存|资源|GPU|余额|配额)不足|主机不可用|无法创建|无法开机|创建失败|开机失败|请更换主机/.source + '|' + STOCK_CHANGED_TEXT.source);
const SUBMIT_UNCERTAIN = /超时|网络|连接中断|连接失败|(?:系统|服务|请求|连接)异常/;
// 不是 Element 提示组件的新元素，只有出现这些明确的失败说法才算报错，避免把页面其他变化当成拒绝。
const STRONG_FAILURE_TEXT = new RegExp(/已租满|租满|已满|售罄|库存不足|资源不足|GPU不足|余额不足|无法创建|创建失败|开机失败|请更换主机/.source + '|' + STOCK_CHANGED_TEXT.source);
// AutoDL 下单前的架构提示（如“Blackwell架构的GPU（如50系列等）, 该架构的GPU需使用CUDA12.8及以上版本的CUDA”）。
// 这类问题换主机也解决不了，识别后停止任务并说明，不反复点击。
const SUBMIT_PROGRESS = /(?:正在|等待).{0,15}(?:处理|创建|提交|开机)|(?:处理|创建|提交|开机)中|(?:已|正在)排队|已(?:受理|提交)/;
const ARCH_DIALOG = /架构的\s*GPU[\s\S]{0,60}需使用\s*CUDA\s*\d/;
// 点击“创建并开机”前标记已显示的提示与弹窗，并记录此后新加入页面的元素；点击后只读取新出现的。
// 不依赖某一种提示组件：任何新出现的浮层、表单校验错误或气泡确认框都会被读到并写入诊断。只读页面，不点击任何弹窗按钮。
function clickSignals([mode, pattern, strongPattern, progressPattern, uncertainPattern]) {
  const failure = new RegExp(pattern.source, pattern.flags), strong = new RegExp(strongPattern.source, strongPattern.flags);
  const seen = window.__autodlClickSeen ||= new WeakSet();
  const visible = el => el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const clean = s => (s || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  const text = el => clean((el.querySelector('.el-notification__content, .el-message__content, .el-message-box__message, .el-popconfirm__main, .el-dialog__body, .el-drawer__body') || el).innerText);
  const alerts = [...new Set(document.querySelectorAll('.el-message, .el-notification, [role="alert"]'))].filter(visible);
  // Element UI 与 Element Plus（AutoDL 当前页面使用）的弹窗、抽屉、气泡确认框；同一弹窗的外层与内层只算一次。
  const dialogs = [...document.querySelectorAll('.el-message-box__wrapper, .el-dialog__wrapper, .el-drawer__wrapper, .el-overlay-message-box, .el-message-box, .el-overlay-dialog, .el-dialog, .el-drawer, .el-popconfirm, [role="dialog"], [role="alertdialog"]')].filter(visible);
  const formErrors = [...document.querySelectorAll('.el-form-item__error')].filter(visible);
  if (mode === 'mark') {
    [...alerts, ...dialogs, ...formErrors].forEach(el => seen.add(el));
    window.__autodlClickAdded = [];
    window.__autodlClickObserver?.disconnect();
    window.__autodlClickObserver = new MutationObserver(records => { for (const r of records) for (const n of r.addedNodes) if (n.nodeType === 1 && window.__autodlClickAdded.length < 300) window.__autodlClickAdded.push(n); });
    window.__autodlClickObserver.observe(document.body, { childList: true, subtree: true });
    return null;
  }
  const fresh = list => list.filter(el => !seen.has(el));
  const progress = new RegExp(progressPattern.source, progressPattern.flags);
  const uncertain = new RegExp(uncertainPattern.source, uncertainPattern.flags);
  const conclusive = message => !progress.test(message) && !uncertain.test(message);
  const failed = message => failure.test(message) && conclusive(message);
  // 其他组件实现的浮层：新加入、位置为 fixed/absolute（或在这样的容器内）且含明确失败说法。
  const floating = el => { for (let n = el, i = 0; n && n !== document.body && i < 6; n = n.parentElement, i++) if (/fixed|absolute/.test(getComputedStyle(n).position)) return true; return false; };
  const added = (window.__autodlClickAdded || []).filter(el => visible(el) && !seen.has(el) && clean(el.innerText).length >= 2);
  const roots = added.filter(el => !added.some(other => other !== el && other.contains(el)));
  const outsideTable = el => !el.closest('tr, [role="row"]');
  const newAlerts = fresh(alerts).filter(outsideTable), newErrors = fresh(formErrors).filter(outsideTable);
  const knownNodes = [...newAlerts, ...dialogs, ...formErrors];
  const newDialogs = fresh(dialogs).filter(outsideTable).filter((el, i, list) => !list.some(other => other !== el && other.contains(el)));
  const newFloating = roots.filter(el => outsideTable(el) && floating(el) && !knownNodes.some(k => k.contains(el) || el.contains(k)));
  const strongNew = newFloating.filter(el => strong.test(clean(el.innerText)) && conclusive(clean(el.innerText)));
  const signals = [...newAlerts, ...newDialogs, ...newErrors, ...newFloating].map(text);
  const buttons = [...document.querySelectorAll('button, [role="button"]')]
    .filter(el => visible(el) && clean(el.innerText) === '创建并开机');
  const button = buttons.length === 1 ? buttons[0] : null;
  return { toasts: [...newAlerts.map(text).filter(failed), ...newErrors.map(text).filter(conclusive), ...strongNew.map(el => clean(el.innerText))].filter(Boolean),
    dialogs: newDialogs.map(text).filter(Boolean),
    processing: signals.some(message => progress.test(message)),
    uncertain: signals.some(message => uncertain.test(message)),
    others: [...newAlerts.filter(el => !failed(text(el))).map(el => String(el.className || el.tagName) + '：' + text(el)),
      ...newFloating.filter(el => !strongNew.includes(el)).map(el => String(el.className || el.tagName).slice(0, 60) + '：' + clean(el.innerText).slice(0, 60))].slice(0, 4),
    button: button ? { disabled: button.matches(':disabled') || button.classList.contains('is-disabled') || button.getAttribute('aria-disabled') === 'true', loading: button.classList.contains('is-loading') || !!button.querySelector('.el-icon-loading, .is-loading') } : null,
    path: location.pathname };
}
// 在页面中读取复选框；Element 组件同时比较原生勾选与组件样式，二者不一致视为状态未确认。
function readCheckboxes(labels, pattern) {
  const regex = pattern ? new RegExp(pattern.source, pattern.flags) : null;
  return labels.filter(label => !regex || regex.test(label.innerText.trim())).map(label => {
    const input = label.querySelector('input[type="checkbox"]'), wrap = label.querySelector('.el-checkbox__input');
    const native = input ? input.checked : null;
    const styled = wrap ? label.classList.contains('is-checked') || wrap.classList.contains('is-checked') : native;
    return { name: label.innerText.trim(), missing: !input, checked: input && native === styled ? native : null,
      disabled: !!input?.disabled || label.classList.contains('is-disabled') };
  });
}
const modelMenuHelp = mode => mode === 'clone'
  ? '请在任务表单点“核对克隆型号”，用同一源实例和复制选项读取官方克隆页。'
  : '请在表单中同步 AutoDL 型号，核对该地区的官方型号。';
// 本轮扫描摘要：只陈述实际读取的范围；首页模式未翻页时不声称已遍历全部。
function scanSummary({ config, hosts, regions, found, firstPageOnly, timing }) {
  const where = regions.map(r => r.region + (r.missing ? '（没有此型号，已跳过）' : r.unavailable ? '（' + r.unavailable + '当前不可选，已跳过）' : r.found ? '（读到第 ' + r.pages + ' 页命中）' : r.stalled ? '（翻页停滞，已读 ' + r.pages + ' 页）'
    : r.exhausted ? '（' + r.pages + ' 页，已到末页）' : '（仅读第 1 页）')).join('、');
  const s = ms => (ms / 1000).toFixed(1);
  const head = (firstPageOnly ? '首页快速检查' : '完整翻页检查') + '：' + config.gpuModel + ' × ' + config.gpuCount + '，' + where
    + '，共读取 ' + hosts.length + ' 台主机，用时 ' + s(timing.totalMs) + ' 秒（打开页面 ' + s(timing.openMs) + '、筛选 ' + s(timing.filterMs) + '、读列表 ' + s(timing.scanMs) + '）';
  if (found) return head + '；找到合格候选，停止扫描并立即核验配置报价';
  if (regions.length && regions.every(r => r.unavailable || r.missing)) return head + '；所选地区的地区、型号或卡数选项当前都不可选，下一轮继续检查';
  if (regions.some(r => r.stalled)) return head + '；翻页后内容没有变化，本轮未读完列表，下轮重新检查';
  if (regions.every(r => r.exhausted)) return head + '；所选地区列表均已读到末页，未找到符合条件的主机';
  return head + '；已读页面未找到符合条件的主机，后续页面' + (config.fullScanSeconds ? '约每 ' + config.fullScanSeconds + ' 秒' : '定期') + '完整翻页检查一次';
}
// 最终集合：恰好一个目标型号且确认勾选，“全部”及其他型号全部确认未勾选；状态未知不算通过。
const exactModelFilter = options => options.filter(option => option.target).length === 1
  && options.every(option => option.checked === (option.target === true));
function describeModelFilter(options) {
  const list = filter => options.filter(filter).map(option => '“' + option.name + '”');
  const checked = list(option => option.checked === true), unknown = list(option => option.checked === null);
  return [checked.length ? '当前勾选 ' + checked.slice(0, 8).join('、') : '当前没有勾选项',
    unknown.length ? '状态无法确认 ' + unknown.slice(0, 8).join('、') : '',
    options.some(option => option.target) ? '' : '未找到目标型号'].filter(Boolean).join('；');
}
// 本适配器仅操作用户可见 DOM，不调用私有库存/实例管理接口。
export class AutoDLBrowserAdapter {
  constructor(runtimeDir) {
    this.runtimeDir = path.resolve(runtimeDir);
    this.profileDir = path.join(this.runtimeDir, 'browser-profile');
    this.context = null; this.page = null; this.sessionPage = null; this.prepared = null; this.probed = null;
    this.sessionInteractionPage = null;
    this.previouslyReady = false; this.checkboxTimeoutMs = 5000;
    // 点击“创建并开机”后的观察时长；按钮仍在加载时最多等到 clickLoadingMs。测试中可缩短。
    this.clickOutcomeMs = 15000; this.clickLoadingMs = 65000; this.clickPollMs = 100; this.rejectGraceMs = 1500; this.rejectRecheckMs = 4000;
    // 镜像菜单标签页：保留时长、复用时等待展开标记的上限；imageReuse=false 表示本次运行不再复用。
    this.imageTab = null; this.imageTabTimer = null; this.imageTabTtlMs = 120000; this.imageExpandMs = 5000;
    this.catalogTab = null; this.priceTab = null;
    // 我的镜像下拉加载、社区镜像搜索结果与版本确认的等待上限。测试中可缩短。
    this.imageListWaitMs = 8000; this.communitySearchMs = 8000; this.communityConfirmMs = 10000;
    // 选地区后等待型号筛选显示的上限。测试中可缩短。
    this.modelMenuWaitMs = 8000;
    // 克隆页地址缓存（仅内存）：减少展开源实例菜单的次数。
    this.cloneCache = null; this.cloneCacheMs = 10 * 60000;
    // 别的任务已绑定的实例 ID（由任务引擎提供），对账时不把它们当成本任务的新实例。
    this.claimedIds = () => new Set();
    this.session = { state: 'not_open', ...SESSION_DETAILS.not_open, checkedAt: null };
    this.lastStatus = this.session.message;
  }
  setSession(state, { checked = false, imageVerificationFailed = false } = {}) {
    // readySince：本次进入“会话可用”的时间（例如每次检查登录通过后）；网页据此在登录后自动刷新一次型号目录。
    const readySince = state === 'ready' ? (this.session?.state === 'ready' ? this.session.readySince : Date.now()) : null;
    const details = SESSION_DETAILS[state];
    const message = state === 'human_required' && imageVerificationFailed ? IMAGE_VERIFICATION_MESSAGE : details.message;
    this.session = { state, ...details, message, checkedAt: checked ? Date.now() : this.session.checkedAt, ...(readySince ? { readySince } : {}) };
    if (state === 'ready') this.previouslyReady = true;
    this.lastStatus = this.session.message;
    return this.sessionStatus();
  }
  sessionStatus() {
    const browserOpen = !!this.context && !!this.page && !this.page.isClosed();
    return { ...this.session, browserOpen };
  }
  async launchChannel(chromium) {
    if (process.env.AUTODL_BROWSER_CHANNEL) return { channel: process.env.AUTODL_BROWSER_CHANNEL };
    try { await fs.access(chromium.executablePath()); return {}; } catch {}
    // 优先复用已安装的 Edge，避免首次运行时自动下载大型浏览器组件。
    if (process.platform === 'win32') {
      const edge = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft','Edge','Application','msedge.exe');
      try { await fs.access(edge); return { channel:'msedge' }; } catch {}
    }
    return {};
  }
  async browser() {
    if (this.page && !this.page.isClosed()) return this.page;
    if (!this.context) {
      const { chromium } = await import('playwright');
      await fs.mkdir(this.profileDir, { recursive: true });
      try {
        this.context = await chromium.launchPersistentContext(this.profileDir, {
          // 人工登录使用浏览器安全沙箱，并让页面跟随用户调整的窗口尺寸。
          headless: false, chromiumSandbox: true, viewport: null, locale: 'zh-CN',
          // 服务先等当前操作结束，随后统一关闭专用浏览器。
          handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
          // 保留浏览器的钓鱼网站检测与组件更新（含证书吊销列表）；Playwright 默认会关闭它们。
          ignoreDefaultArgs: ['--disable-client-side-phishing-detection', '--disable-component-update'],
          ...await this.launchChannel(chromium),
        });
      } catch (e) {
        this.setSession('error');
        throw new AppError('BROWSER', /Executable.*exist|browser.*install/i.test(e.message)
          ? '浏览器组件尚未安装，请按安装说明运行 npm run browser:install 后重试'
          : '无法启动专用浏览器，请检查运行目录中的 browser-profile 是否被另一进程占用');
      }
      const context = this.context;
      context.on('close', () => {
        if (this.context !== context) return;
        this.context = null; this.page = null; this.sessionPage = null; this.prepared = null; this.probed = null;
        this.sessionInteractionPage = null;
        clearTimeout(this.imageTabTimer); this.imageTab = null; this.catalogTab = null; this.priceTab = null; this.cloneCache = null; this.setSession('closed');
      });
    }
    // 镜像菜单、型号目录和单卡价标签页只用于读取，不作为任务主页面。
    const page = this.context.pages().find(p => !p.isClosed() && p !== this.imageTab && p !== this.catalogTab && p !== this.priceTab) || await this.context.newPage();
    this.page = page;
    page.setDefaultTimeout(12000); page.setDefaultNavigationTimeout(30000);
    page.on('close', () => {
      if (this.page !== page) return;
      this.page = null; this.prepared = null; this.probed = null; this.setSession('closed');
    });
    this.setSession('unchecked');
    return page;
  }
  async login() {
    const page = await this.browser();
    const interaction = this.sessionInteractionPage;
    const target = INTERACTIVE_SESSION.has(this.session.state) && isAutoDLPage(interaction) ? interaction
      : this.sessionPage && !this.sessionPage.isClosed() ? this.sessionPage : page;
    try {
      // 已打开的登录/验证页面保留；网络拒绝恢复后允许重试失败的核验页。
      // 准备中的任务表单不因“打开登录”被刷新。
      const retryBlocked = this.session.state === 'network_blocked' && (target !== page || !this.prepared);
      if (!target.url().startsWith(`${BASE}/`) || retryBlocked) {
        await target.goto(LIST, { waitUntil: 'domcontentloaded' });
        if (target === page) { this.prepared = null; this.probed = null; }
        this.setSession('unchecked');
      }
      await target.bringToFront();
      return { message: this.session.message, session: this.sessionStatus() };
    } catch (error) {
      const open = this.page && !this.page.isClosed();
      this.setSession(open ? isNetworkAccessDenied(error) ? 'network_blocked' : 'error' : 'closed');
      if (this.session.state === 'network_blocked')
        throw new AppError('BROWSER_NETWORK_DENIED', this.session.message, { status: 503 });
      throw new AppError('BROWSER_NAVIGATION', '无法打开 AutoDL 页面。请检查网络后重试，不会创建任何实例');
    }
  }
  async checkLogin() {
    if (!this.context || !this.page || this.page.isClosed()) {
      if (this.session.state !== 'not_open') this.setSession('closed');
      return { message: this.session.message, session: this.sessionStatus() };
    }
    const context = this.context;
    this.setSession('checking');
    try {
      // 登录表单和验证提示可以出现在任意官方路径。先检查现有标签页，保留正在进行的人工操作。
      let tab = this.sessionPage;
      const hasCheckTab = tab !== this.page && isAutoDLPage(tab);
      const pages = hasCheckTab ? [tab, this.page] : [this.page];
      let interactionPage = null;
      for (const candidate of pages) {
        if (!isAutoDLPage(candidate)) continue;
        const snapshot = await readSessionSnapshot(candidate);
        const state = classifySessionSnapshot(snapshot, { previouslyReady: this.previouslyReady });
        if (!INTERACTIVE_SESSION.has(state)) continue;
        interactionPage = candidate;
        this.setSession(state, { checked: true, imageVerificationFailed: snapshot.imageVerificationFailed });
        break;
      }
      if (interactionPage) {
        this.sessionInteractionPage = interactionPage;
        await interactionPage.bringToFront();
      } else {
        this.sessionInteractionPage = null;
        // 只复用仍在实例列表的核验页。用户若已把它用于其它表单，保留原页。
        if (!hasCheckTab || !isInstanceListUrl(new URL(tab.url()))) {
          tab = await context.newPage();
          this.sessionPage = tab;
          tab.on('close', () => { if (this.sessionPage === tab) this.sessionPage = null; });
        }
        const response = await tab.goto(LIST, { waitUntil: 'domcontentloaded', timeout: 20000 });
        await tab.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
        const snapshot = await readSessionSnapshot(tab);
        const state = classifySessionSnapshot(snapshot, { previouslyReady: this.previouslyReady });
        const httpFailed = response && response.status() >= 400;
        this.setSession(httpFailed && !INTERACTIVE_SESSION.has(state) ? 'error' : state,
          { checked: true, imageVerificationFailed: snapshot.imageVerificationFailed });
        if (INTERACTIVE_SESSION.has(state)) {
          this.sessionInteractionPage = tab;
          await tab.bringToFront();
        }
      }
    } catch (error) {
      const open = this.context === context && this.page && !this.page.isClosed();
      this.setSession(open ? isNetworkAccessDenied(error) ? 'network_blocked' : 'error' : 'closed', { checked: true });
    }
    // 用户在检查过程中关闭主窗口时，不能把临时页结果当作仍可操作。
    if (this.context !== context || !this.page || this.page.isClosed()) this.setSession('closed');
    return { message: this.session.message, session: this.sessionStatus() };
  }
  async checkPage() {
    const snapshot = await readSessionSnapshot(this.page);
    const state = classifySessionSnapshot(snapshot, { previouslyReady: this.previouslyReady });
    if (INTERACTIVE_SESSION.has(state)) {
      this.sessionInteractionPage = this.page;
      this.setSession(state, { checked: true, imageVerificationFailed: snapshot.imageVerificationFailed });
      fail(state === 'human_required' ? 'HUMAN_REQUIRED' : 'LOGIN_REQUIRED', this.session.message);
    }
    if (state === 'ready') this.setSession('ready', { checked: true });
    else if (new URL(snapshot.url).origin !== BASE || this.session.state !== 'ready') {
      this.setSession('unknown', { checked: true });
      fail('LOGIN_CHECK_REQUIRED', '尚未确认 AutoDL 登录。请在“连接 AutoDL”中检查登录状态，然后恢复任务');
    }
  }
  async settle() {
    // 初始空表也可能只是异步加载，不能将其立刻当作零库存/空基线。
    await this.page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
    await this.page.waitForFunction(() => [...document.querySelectorAll('.el-loading-mask')]
      .every(e => !e.getClientRects().length || getComputedStyle(e).visibility === 'hidden'), null, { timeout: 15000 })
      .catch(() => { throw new AppError('LOADING', 'AutoDL 资源列表仍在加载', { retryable: true }); });
    await sleep(400);
  }
  async goto(url) {
    const p = await this.browser();
    try { await p.goto(url, { waitUntil: 'domcontentloaded' }); await this.settle(); await this.checkPage(); }
    catch (e) { if (e instanceof AppError) throw e;
      if (isNetworkAccessDenied(e)) {
        this.setSession('network_blocked');
        throw new AppError('BROWSER_NETWORK_DENIED', this.session.message, { status: 503 });
      }
      if (/ERR_|Timeout.*exceeded|net::/i.test(e.message)) throw new AppError('NETWORK', 'AutoDL 页面暂时无法加载，将退避后重试', { retryable: true });
      throw e;
    }
  }
  // 地区按钮可能带平台角标（.region-tag，如“新”）：除文字完全相同的按钮外，只接受带这种角标的按钮；点击前再核对去掉角标后的文字与名称完全相同。
  radioLabel(name) {
    const labels = this.page.locator('label[role="radio"]');
    return labels.filter({ hasText: new RegExp(`^\\s*${escaped(name)}\\s*$`) })
      .or(labels.filter({ hasText: new RegExp(`^\\s*${escaped(name)}\\s+\\S.{0,15}$`), has: this.page.locator('.region-tag') }));
  }
  async radio(name) {
    const label = this.radioLabel(name);
    if (await label.count() !== 1) fail('DOM_CHANGED', `无法唯一定位选项“${name}”，请检查 AutoDL 页面是否更新`);
    const text = await label.evaluate(el => { const copy = el.cloneNode(true); copy.querySelectorAll('.region-tag').forEach(tag => tag.remove()); return copy.textContent.replace(/\s+/g, ' ').trim(); });
    if (text !== String(name).trim()) fail('DOM_CHANGED', `选项“${name}”在页面上显示为“${text.slice(0, 30)}”，与要求不完全一致，未点击`);
    const input = label.locator('input[type="radio"]');
    if (!(await input.isEnabled())) fail('OPTION_DISABLED', `AutoDL 选项“${name}”不可用`);
    // 已选中时页面没有变化，不必再等待列表重新加载。
    if (await input.isChecked()) return;
    await label.click();
    await this.settle();
    if (!(await input.evaluateAll(isSingleCheckedRadio))) fail('DOM_CHANGED', `未能选中“${name}”`);
  }
  // control 读取匹配项并点击；name 用于错误提示，便于判断具体是哪个选项未生效。
  checkboxControl(label) {
    return { read: () => label.evaluateAll(readCheckboxes), click: () => label.click({ timeout: 5000 }) };
  }
  modelOptionControl(name) {
    const pattern = optionPattern(name), arg = { source: pattern.source, flags: pattern.flags };
    const labels = () => this.page.locator('label.el-checkbox:visible');
    return {
      read: () => labels().evaluateAll(readCheckboxes, arg),
      // 点击前再次核对同一节点的可见文字，避免重渲染后按旧位置点错型号。
      click: async () => {
        const handles = await labels().elementHandles();
        try {
          const matched = [];
          for (const handle of handles) if (pattern.test((await handle.innerText()).trim())) matched.push(handle);
          if (matched.length !== 1) fail('CHECKBOX_STATE', '点击前型号选项“' + name + '”已变化（找到 ' + matched.length + ' 个），未点击；本次未提交', LIMITED_RETRY);
          await matched[0].click({ timeout: 5000 });
        } finally { await Promise.all(handles.map(handle => handle.dispose().catch(() => {}))); }
      },
    };
  }
  async checkbox(label, checked, name = '复选框') { return this.setCheckbox(this.checkboxControl(label), checked, name); }
  async setCheckbox(control, checked, name) {
    const want = checked ? '勾选' : '取消勾选';
    const describe = rows => rows.length !== 1 ? '页面上有 ' + rows.length + ' 个同名选项'
      : rows[0].checked === null ? '原生勾选与页面样式不一致' : rows[0].checked ? '仍为勾选' : '仍为未勾选';
    const settled = rows => rows.length === 1 && (rows[0].missing || rows[0].checked !== null);
    let rows = await control.read();
    for (const deadline = Date.now() + this.checkboxTimeoutMs; !settled(rows) && Date.now() < deadline;) { await sleep(100); rows = await control.read(); }
    if (rows.length !== 1) fail('DOM_CHANGED', '无法唯一定位复选框“' + name + '”（找到 ' + rows.length + ' 个），请检查 AutoDL 页面是否更新');
    if (rows[0].missing) fail('DOM_CHANGED', '复选框“' + name + '”缺少可核验的勾选控件，请检查 AutoDL 页面是否更新');
    if (rows[0].checked === null) fail('CHECKBOX_STATE', '复选框“' + name + '”的原生勾选与页面样式不一致，无法确认当前状态；本次未提交', LIMITED_RETRY);
    // 已是所需状态时不点击，即使平台把它设为只读也无需改动。
    if (rows[0].checked === checked) return;
    if (rows[0].disabled) fail('OPTION_DISABLED', 'AutoDL 选项“' + name + '”当前不可用，无法' + want + '；本次未提交');
    // 自己判定的“点击前已变化”表示没有点击，直接停止；浏览器异常无法确定是否已点击，只等待、不重复点击。
    let uncertain = false;
    try { await control.click(); }
    catch (error) {
      if (error instanceof AppError || this.page?.isClosed?.()) throw error;
      uncertain = true;
    }
    // 平台可能异步提交勾选结果：只等待、不重复点击，以免把已生效的选择又点回去。
    for (const deadline = Date.now() + this.checkboxTimeoutMs; ;) {
      rows = await control.read();
      if (rows.length === 1 && rows[0].checked === checked) return;
      if (Date.now() >= deadline) break;
      await sleep(100);
    }
    fail('CHECKBOX_STATE', '复选框“' + name + '”' + (uncertain ? '点击时页面已变化，' : '') + '未按要求' + want + '（等待 ' + Math.round(this.checkboxTimeoutMs / 1000) + ' 秒后' + describe(rows) + '）；本次未提交', LIMITED_RETRY);
  }
  // 按表头读取 Element 表格行（实例列表、我的镜像列表共用）。
  tableRows(selector) { return this.page.locator(selector).evaluateAll(readInstanceRows); }
  async readInstancePage(expectedModel = '') {
    const rows = await this.tableRows(INSTANCE_ROWS);
    const parsed = rows.flatMap((row, index) => row.text.trim() ? [{ index, info: parseInstanceRow(row, expectedModel) }] : []);
    const texts = rows.map(row => row.text);
    if (!parsed.length) {
      const emptyLabels = await this.page.locator('.el-table__empty-text:visible').allInnerTexts();
      if (!emptyLabels.some(text => /^(?:暂无数据|暂无实例|暂无记录|无数据)$/.test(text.trim())))
        throw new AppError('LIST_LOADING', '实例列表尚无可核实的内容或空态，稍后重新读取，不会以空基线提交', { retryable: true });
    }
    if (parsed.some(({ info }) => !info))
      fail('DOM_CHANGED', '实例列表包含无法核实正式 ID 的行，已停止以免漏记提交前实例；请核对 AutoDL 页面');
    const ids = parsed.map(row => row.info.id);
    if (new Set(ids).size !== ids.length) fail('DOM_CHANGED', '同一页出现重复的实例 ID，已停止核对；请刷新 AutoDL 实例列表后再试');
    return { texts, indexes: parsed.map(row => row.index), instances: parsed.map(row => row.info) };
  }
  async advanceInstancePage(texts) {
    const next = this.page.locator('.el-pagination .btn-next:visible');
    const count = await next.count();
    if (!count) return false;
    if (count !== 1) fail('DOM_CHANGED', '无法唯一定位实例列表的下一页，已停止核对');
    if (!(await next.isEnabled())) return false;
    await next.click();
    await this.page.waitForFunction(instanceRowsChanged, JSON.stringify(texts), { timeout: 12000 });
    return true;
  }
  // settled：调用方刚完成导航与加载等待时，跳过第一次重复等待。
  async scanInstances(expectedModel = '', { settled = false } = {}) {
    const rows = new Map();
    for (let turn = 0; turn < 100; turn++) {
      if (turn || !settled) { await this.settle(); await this.checkPage(); }
      const { texts, instances } = await this.readInstancePage(expectedModel);
      for (const info of instances) {
        const other = rows.get(info.id);
        if (other && Object.keys(info).some(key => info[key] !== other[key]))
          fail('DOM_CHANGED', '实例列表中同一个实例 ID 有不一致的字段，已停止核对；请刷新 AutoDL 实例列表后再试');
        rows.set(info.id, info);
      }
      if (!(await this.advanceInstancePage(texts))) return [...rows.values()];
    }
    fail('PAGE_LIMIT', '实例分页超过100页，请缩小账号中的实例规模后检查');
  }
  async instances(expectedModel = '') { await this.goto(LIST); return this.scanInstances(expectedModel, { settled: true }); }
  async findInstanceRow(id, expectedModel = '') {
    await this.goto(LIST);
    for (let turn = 0; turn < 100; turn++) {
      const { texts, indexes, instances } = await this.readInstancePage(expectedModel);
      const matches = instances.flatMap((info, index) => hasId(info, id) ? [{ info, index: indexes[index] }] : []);
      if (matches.length > 1) fail('DOM_CHANGED', '源实例 ID 对应多行，已停止核对');
      if (matches.length === 1) return { row: this.page.locator(INSTANCE_ROWS).nth(matches[0].index), info: matches[0].info };
      if (!(await this.advanceInstancePage(texts))) fail('SOURCE_NOT_FOUND', '未在当前账号中找到指定实例，请核对完整 ID 与账号');
      await this.settle(); await this.checkPage();
    }
    fail('PAGE_LIMIT', '实例分页超过100页，请缩小账号中的实例规模后检查');
  }
  // 克隆入口：对源实例只做“更多 → 克隆实例 → 继续”三次点击，打开 AutoDL 的克隆页，不改动源实例。
  // 克隆页地址在内存中保留约10分钟，期间直接打开，不再反复展开源实例的菜单；地址或页面不符时重新走一遍菜单。
  async openClone(t) {
    const c = t.config, key = [t.id, c.sourceId, wantsDataDisk(c)].join('|'), cached = this.cloneCache;
    // 复制数据盘时克隆页地址里的源数据盘容量只沿用 1 分钟：期间源数据盘若被扩容，重新打开才能读到新容量。
    const maxAge = wantsDataDisk(c) ? Math.min(this.cloneCacheMs, 60000) : this.cloneCacheMs;
    if (cached?.key === key && Date.now() - cached.at < maxAge) {
      try { await this.goto(cached.url); return { ...cached.info, ...this.readClonePage(c) }; }
      catch (error) { if (!['CLONE_URL', 'COPY_DISK', 'DISK_UNKNOWN'].includes(error.code)) throw error; }
      this.cloneCache = null;
    }
    this.cloneCache = null;
    const { row, info } = await this.findInstanceRow(c.sourceId, c.gpuModel);
    validateCloneSource(c, info);
    // 点击前再核对这一行仍是源实例，避免列表重排后点到别的实例。
    const [current] = await row.evaluateAll(readInstanceRows);
    const verified = current && parseInstanceRow(current, c.gpuModel);
    if (!hasId(verified, c.sourceId)) fail('SOURCE_GUARD', '源实例所在行在点击前发生变化，未点击任何按钮');
    validateCloneSource(c, verified);
    await this.cloneClick(row.getByRole('button', { name: '更多', exact: true }), '更多');
    const item = this.page.getByText('克隆实例', { exact: true }).filter({ visible: true });
    await item.first().waitFor({ state: 'visible', timeout: 5000 }).catch(() => {});
    if (await item.count() !== 1) { await this.page.keyboard.press('Escape').catch(() => {}); fail('CLONE_DOM', '“更多”菜单中没有唯一的“克隆实例”（找到 ' + await item.count() + ' 个），未点击；请检查 AutoDL 页面是否更新'); }
    if (await item.evaluate(el => !!el.closest('.is-disabled, [aria-disabled="true"], [disabled]'))) {
      await this.page.keyboard.press('Escape').catch(() => {});
      fail('SOURCE_UNAVAILABLE', 'AutoDL 中该实例的“克隆实例”当前不可用（需要源实例已关机）；程序不会开关机或改动源实例', { status: 409 });
    }
    await this.cloneClick(item, '克隆实例');
    const dialog = this.page.getByRole('dialog').filter({ hasText: '克隆实例' }).filter({ visible: true });
    await dialog.first().waitFor({ state: 'visible' });
    await this.checkCloneDialog(dialog);
    const copy = dialog.locator('label.el-checkbox').filter({ hasText: /^\s*数据盘\s*$/ });
    await this.checkbox(copy, wantsDataDisk(c), '数据盘');
    const next = dialog.getByRole('button', { name: '继续', exact: true });
    if (await next.count() !== 1) fail('CLONE_DOM', '克隆对话框中没有唯一的“继续”按钮，未继续');
    if (!(await next.isEnabled())) fail('CLONE_LIMIT', 'AutoDL 克隆对话框的“继续”不可用，可能今天的克隆次数已用完；源实例未受影响');
    await this.cloneClick(next, '继续');
    await this.page.waitForURL('**/cloneInstance?**'); await this.settle();
    const page = this.readClonePage(c);
    this.cloneCache = { key, url: this.page.url(), info, at: Date.now() };
    return { ...info, ...page };
  }
  // 只允许点击这三个文字完全相同的按钮；点击前再读一次文字，不符就不点。
  async cloneClick(locator, label) {
    if (!['更多', '克隆实例', '继续'].includes(label)) fail('SOURCE_GUARD', '克隆流程不允许点击“' + label + '”');
    if (await locator.count() !== 1) fail('CLONE_DOM', '没有唯一的“' + label + '”可点击，未点击');
    const text = (await locator.innerText()).trim().replace(/\s+/g, '');
    if (text !== label) fail('SOURCE_GUARD', '要点击的元素文字是“' + text.slice(0, 20) + '”，不是“' + label + '”，未点击');
    await locator.click();
  }
  // AutoDL 克隆对话框写明“克隆后源实例不受影响，不会释放也不会清理数据”；看不到这句或选中了“克隆给他人”就停止。
  async checkCloneDialog(dialog) {
    const text = (await dialog.first().innerText()).replace(/\s+/g, '');
    if (!text.includes('源实例不受影响')) fail('CLONE_DOM', '克隆对话框中没有“克隆后源实例不受影响”的说明，页面可能已更新；未继续，源实例未改动');
    const others = dialog.locator('label').filter({ hasText: /^\s*克隆给他人\s*$/ });
    if (await others.count() && await others.first().evaluate(el => el.classList.contains('is-active') || el.classList.contains('is-checked') || !!el.querySelector('input:checked')))
      fail('CLONE_DOM', '克隆对话框选中了“克隆给他人”，本程序只克隆到自己的账号；未继续');
  }
  // 读取 AutoDL 克隆页地址中的源实例、数据盘与源环境 CUDA（克隆对话框写入，见 AutoDL 前端 clone-instance 路由）。
  readClonePage(c) {
    const url = new URL(this.page.url()), problem = cloneUrlProblem(url, c);
    if (problem) fail(/数据盘/.test(problem) ? 'COPY_DISK' : 'CLONE_URL', '克隆页面' + problem);
    const raw = url.searchParams.get('expand_size'), bytes = Number(raw || 0);
    // 复制数据盘时必须读到明确的源数据盘容量（纯数字）；为空或缺失时不能当作 0，否则目标数据盘可能装不下。
    if ((wantsDataDisk(c) && !/^\d+$/.test(raw || '')) || !Number.isFinite(bytes) || bytes < 0) fail('DISK_UNKNOWN', '无法核实源数据盘扩容容量');
    const sourceCuda = String(url.searchParams.get('image_cuda') || '').trim().match(/^(?:CUDA\s*)?(1\d\.\d{1,2})$/i)?.[1];
    if (!sourceCuda) fail('CUDA_SOURCE', 'AutoDL 克隆页没有给出源实例镜像的 CUDA 版本，无法筛选宿主驱动；请在 AutoDL 核对源实例镜像');
    const arch = archCudaProblem(c.gpuModel, sourceCuda);
    if (arch) fail('CUDA_ARCH', arch + '。克隆会原样复制源实例的系统盘（CUDA、Python、PyTorch 不变），换到该型号上很可能无法运行；请改选其他 GPU 型号，或先在源实例中升级环境');
    return { extraDiskGB: Math.ceil(bytes / (1024 ** 3)), sourceCuda };
  }
  // 同一个型号可能显示完整库存计数，也可能只显示型号名。
  async modelFilter(model) {
    const rows = await this.page.locator('label.el-checkbox:visible').evaluateAll(readCheckboxes);
    return rows.flatMap(row => {
      if (ALL_OPTION.test(row.name)) return [{ ...row, kind: 'all' }];
      const stock = parseGpuStockLabel(row.name);
      const name = stock?.gpuModel || row.name, target = gpuKey(name) === gpuKey(model);
      if (!stock && !target && !isGpuModelLabel(name)) return [];
      return [{ ...row, kind: 'model', model: name, target, available: stock?.available ?? null }];
    });
  }
  // 选择地区后，型号筛选由页面异步取数后才显示：等到读到型号且没有加载遮罩，最多 modelMenuWaitMs；仍读不到才按加载中停止（本轮不提交）。
  async readModelMenu(model) {
    for (const deadline = Date.now() + this.modelMenuWaitMs; ; await sleep(200)) {
      const options = await this.modelFilter(model);
      if (options.some(option => option.kind === 'model') && !(await this.page.locator('.el-loading-mask:visible').count())) return options;
      if (Date.now() >= deadline) {
        let seen = [], masks = 0;
        try {
          seen = (await this.page.locator('label.el-checkbox:visible').allInnerTexts()).map(text => text.replace(/\s+/g, ' ').trim().slice(0, 24)).filter(Boolean);
          masks = await this.page.locator('.el-loading-mask:visible').count();
        } catch {}
        fail('MODEL_LOADING', 'GPU 型号筛选等待 ' + Math.round(this.modelMenuWaitMs / 1000) + ' 秒仍未读到或仍在加载（页面复选框：' + (seen.slice(0, 6).join('、') || '无')
          + (seen.length > 6 ? ' 等 ' + seen.length + ' 个' : '') + '；加载遮罩 ' + masks + ' 个），稍后重试，本轮未提交', LIMITED_RETRY);
      }
    }
  }
  async selectModel(model, mode = 'create') {
    const initial = await this.readModelMenu(model), targets = initial.filter(option => option.target);
    // absent 仅在已经读到其他型号时设置。多个同名项仍按页面异常处理。
    if (!targets.length) throw new AppError('MODEL_MISSING', '当前地区的官方' + (mode === 'clone' ? '克隆' : '新建') + '页没有“' + model + '”。' + modelMenuHelp(mode), { absent: true });
    if (targets.length !== 1) fail('MODEL_AMBIGUOUS', '无法唯一找到指定 GPU 型号“' + model + '”，请核对官方完整名称；不会改用默认显卡');
    if (initial.filter(option => option.kind === 'all').length > 1) fail('MODEL_FILTER', '页面上有多个“全部”筛选，无法确定 GPU 型号筛选范围；未改动筛选，本次未提交');
    if (targets[0].disabled && targets[0].checked !== true) fail('OPTION_DISABLED', 'GPU 型号“' + targets[0].name + '”当前不可选；未改用其他型号，本次未提交');
    const control = option => option.kind === 'all' ? this.modelOptionControl('全部') : this.modelOptionControl(option.model);
    // 已经只选中目标型号时不点击、不等待重新加载。
    if (exactModelFilter(initial)) return;
    // 先勾选目标，再取消“全部”和其他型号：兼容“至少保留一项”和“全部”互斥等规则。
    // 每步都重新读取并按名称定位，页面重排或重渲染后不会沿用旧位置。
    let options = initial;
    for (let pass = 0; pass < 2; pass++) {
      // 同一轮内同一选项需要再次改动，说明页面撤销了刚才的选择：停止本轮，按最终集合判断，不来回点击。
      const acted = new Set();
      for (let step = 0; step <= options.length + 2; step++) {
        options = await this.modelFilter(model);
        const target = options.find(option => option.target);
        const next = !target ? null : target.checked !== true ? [target, true]
          : (() => { const extra = options.find(option => !option.target && option.checked !== false); return extra ? [extra, false] : null; })();
        const key = next && (next[0].kind === 'all' ? 'all' : next[0].model);
        if (!next || acted.has(key)) break;
        acted.add(key);
        await this.setCheckbox(control(next[0]), next[1], next[0].kind === 'all' ? '全部' : next[0].model);
      }
      await this.settle();
      options = await this.modelFilter(model);
      if (exactModelFilter(options)) return;
    }
    fail('MODEL_FILTER', 'GPU 型号筛选未能只保留“' + model + '”（' + describeModelFilter(options) + '）；可能被页面重置，本次未提交', LIMITED_RETRY);
  }
  async readHosts(region, expectedModel = '') {
    const raw = await this.page.locator('table tbody tr').evaluateAll(rows => rows.map(row => {
      const radio = row.querySelector('input[type="radio"]');
      return { id: radio?.value || '', disabled: radio?.disabled || false,
        cells: [...row.querySelectorAll('td')].map(td => td.innerText.trim()) };
    }).filter(row => row.id && row.cells.length >= 7));
    return raw.map(r => parseHostRow(r, region, expectedModel));
  }
  // 当前列表之后是否还有内容：可用的下一页按钮，或尚未滚到底的表格。
  async moreHosts() {
    const next = this.page.locator('.el-pagination .btn-next:visible');
    if (await next.count() && await next.isEnabled()) return 'page';
    const scrollable = await this.page.locator('.el-table__body-wrapper').evaluateAll(elements =>
      elements.some(el => el.scrollTop + el.clientHeight < el.scrollHeight - 1));
    return scrollable ? 'scroll' : null;
  }
  // firstPageOnly 只读当前第一页/首屏；untilId 用于提交前精确找回候选，始终可翻页。
  // skip：暂时不选的主机（最近被平台拒绝），不算命中，继续往后找。
  // 返回 exhausted 表示确实读到列表末尾；stalled 表示翻页后内容始终不变，不能当作已遍历。
  async scanHosts(region, { config = null, source = null, untilId = null, firstPageOnly = false, skip = () => false } = {}) {
    const hosts = new Map(); let previous = null, stable = 0, pages = 0, waiting = 0;
    for (let turn = 0; turn < 100; turn++) {
      await this.settle();
      const current = await this.readHosts(region, config?.gpuModel); current.forEach(h => hosts.set(h.id, h));
      const signature = current.map(h => h.id).join('|'), changed = signature !== previous;
      if (changed) pages++;
      stable = changed ? 0 : stable + 1; previous = signature;
      const result = extra => ({ hosts: [...hosts.values()], pages, exhausted: false, stalled: false, ...extra });
      const found = untilId ? hosts.has(untilId) : !!config && current.some(h => !skip(h) && !candidateReasons(h, config, source).length);
      if (found) return result({ found: true });
      // 点击下一页后内容还没变化：继续等待加载，不再次点击，以免跳过一页。
      if (waiting) {
        if (changed) waiting = 0;
        else if (waiting++ < 3) continue;
        else return result({ stalled: true });
      }
      const more = await this.moreHosts();
      if (firstPageOnly && !untilId && (more || stable >= 1)) return result({ exhausted: !more });
      if (more === 'page') { await this.page.locator('.el-pagination .btn-next:visible').click(); waiting = 1; continue; }
      // 滚动没有实际移动（例如容器不可滚动）时按已到底处理，不空转到上限。
      if (more === 'scroll' && await this.page.locator('.el-table__body-wrapper').evaluateAll(elements => {
        let moved = false;
        for (const el of elements) { const before = el.scrollTop; el.scrollTop += Math.max(200, el.clientHeight - 60); moved ||= el.scrollTop > before; }
        return moved;
      })) continue;
      // 列表末尾再读一次确认稳定，避免把仍在加载的空表当作遍历完成。
      if (stable >= 1) return result({ exhausted: true });
    }
    fail('PAGE_LIMIT', '资源列表扫描达到保护上限，请检查页面翻页控件');
  }
  async collectHosts(region, options = {}) { return (await this.scanHosts(region, options)).hosts; }
  async probe(t, { scope = 'full', skip = () => false } = {}) {
    this.prepared = null; this.probed = null;
    const started = Date.now(), firstPageOnly = scope === 'first-page';
    let source = null;
    if (t.config.mode === 'clone') source = await this.openClone(t);
    else await this.goto(`${BASE}/create`);
    const opened = Date.now();
    await this.radio('按量计费');
    const hosts = [], regions = []; let scanMs = 0;
    for (const region of t.config.regions) {
      // 多地区监测时，某个地区的型号筛选里没有此型号就跳过该地区；所有所选地区都没有才报错停止。
      // 地区、型号或卡数选项当前不可选（灰色）：本轮跳过该地区，不点击，下一轮再看；不当作页面故障停下任务。
      let step = '地区';
      try {
        await this.radio(region); step = '型号'; await this.selectModel(t.config.gpuModel, t.config.mode);
        step = '卡数'; await this.radio(String(t.config.gpuCount));
      } catch (error) {
        if (error.code === 'OPTION_DISABLED') { regions.push({ region, pages: 0, exhausted: false, stalled: false, found: false, unavailable: step }); continue; }
        if (!error.absent || t.config.regions.length < 2) throw error;
        regions.push({ region, pages: 0, exhausted: true, stalled: false, found: false, missing: true });
        continue;
      }
      const scanStarted = Date.now();
      const scan = await this.scanHosts(region, { config: t.config, source, firstPageOnly, skip });
      scanMs += Date.now() - scanStarted;
      hosts.push(...scan.hosts); regions.push({ region, pages: scan.pages, exhausted: scan.exhausted, stalled: scan.stalled, found: !!scan.found });
      if (scan.found) break;
    }
    if (regions.length && regions.every(r => r.missing))
      fail('MODEL_MISSING', '所选地区（' + t.config.regions.join('、') + '）的 GPU 型号筛选中都没有“' + t.config.gpuModel + '”。' + modelMenuHelp(t.config.mode));
    // 源实例信息（地区、型号、数据盘、源环境 CUDA）随观察结果返回；克隆页地址只在适配器内存中。
    this.lastSource = source;
    const found = regions.some(r => r.found), complete = !found && regions.length === t.config.regions.length && regions.every(r => r.exhausted);
    // 命中时记住当前表单：同一轮 prepare 可直接在此页继续，不再重新打开页面和设置筛选。
    if (found) this.probed = { taskId: t.id, region: regions.at(-1).region, page: this.page, url: this.page.url?.() || '', at: Date.now() };
    const timing = { openMs: opened - started, filterMs: Date.now() - opened - scanMs, scanMs, totalMs: Date.now() - started };
    const summary = scanSummary({ config: t.config, hosts, regions, found, firstPageOnly, timing });
    return { source, hosts, summary, scope, complete, timing };
  }
  async openImageMenu() {
    await this.radio('基础镜像');
    const cascader = this.page.locator('.el-cascader:visible');
    if (await cascader.count() !== 1) fail('IMAGE_DOM', '无法唯一定位基础镜像菜单，目前仅支持官方基础镜像');
    // 已展开时不再点击，以免把菜单收起。只读取可见 DOM，不访问页面私有状态。
    if (!(await this.page.locator('.el-cascader-menu:visible').count())) await cascader.locator('input').click();
    return cascader;
  }
  async imageLevel(level) {
    const menu = this.page.locator('.el-cascader-menu:visible').nth(level);
    await menu.waitFor({state:'visible'});
    const nodes = menu.locator('.el-cascader-node:visible');
    // 一次读取整级选项，避免逐个节点多次往返。
    const rows = await nodes.evaluateAll(list => list.map(el => ({
      text: (el.querySelector('.el-cascader-node__label') || el).innerText,
      disabled: el.classList.contains('is-disabled') || el.getAttribute('aria-disabled') === 'true' || !!el.querySelector('input:disabled') })));
    const entries = [];
    rows.forEach((row, i) => {
      const label = imageLabel(row.text, level);
      if (!label || label === IMAGE_LEVELS[level]) return;
      if (entries.some(entry => entry.label === label)) fail('IMAGE_AMBIGUOUS', '官方镜像菜单存在同名选项“'+label+'”，已停止自动选择，请核对页面');
      entries.push({node:nodes.nth(i),label,disabled:row.disabled});
    });
    if (!entries.length) fail('IMAGE_EMPTY', IMAGE_LEVELS[level]+'菜单尚无可读取的选项，请重新同步');
    return entries;
  }
  // expanded：点击非末级选项后的确认，读取同步选项时用于保证下一级菜单属于刚点的分支。
  async chooseImagePath(parts, expanded = null) {
    for (let level=0; level<parts.length; level++) {
      const entries = await this.imageLevel(level), label = imageLabel(parts[level], level);
      const entry = entries.find(item => item.label === label && !item.disabled);
      if (!entry) {
        const available = entries.filter(item => !item.disabled).slice(0,12).map(item => item.label).join('、') || '暂无';
        fail('IMAGE_MISSING', '官方基础镜像的'+IMAGE_LEVELS[level]+'不支持“'+parts[level]+'”。当前可选：'+available+'。请在新建表单同步官方镜像，重新选择完整环境；旧任务不会自动更换版本');
      }
      await entry.node.click();
      if (expanded && level < 3) await expanded(entry.node, label);
    }
  }
  // Element 级联菜单展开完成后，节点带 in-active-path 且不再显示加载图标；此后下一级菜单才是该分支的选项。
  // strict（复用已打开的菜单）时必须看到该标记，否则无法排除上一分支残留的菜单；新开页面时最多等一会儿。
  async imageExpanded(node, label, { strict }) {
    const state = () => node.evaluate(el => ({ active: el.classList.contains('in-active-path') || el.classList.contains('is-active'),
      loading: !!el.querySelector('.el-icon-loading, .is-loading') })).catch(() => ({ active: false, loading: false }));
    const limit = strict ? this.imageExpandMs : this.imageSignal === false ? 0 : 1500, root = this.adapter || this;
    for (const deadline = Date.now() + limit; ; await sleep(50)) {
      const now = await state();
      if (now.active && !now.loading) { root.imageSignal = true; return; }
      if (Date.now() >= deadline) break;
    }
    if (strict) fail('IMAGE_REUSE', '复用镜像菜单时无法确认“' + label + '”已展开');
    if (this.imageSignal === undefined) root.imageSignal = false;
  }
  // 官方镜像菜单在单独标签页中读取，读完保留约2分钟：逐级选择时直接在已打开的菜单上展开下一级，
  // 不再每级重新打开创建页。点“同步官方镜像”（第一级）总是重新打开页面读取最新菜单。
  async imageOptions(prefix = []) {
    prefix = normalizeImagePrefix(prefix);
    clearTimeout(this.imageTabTimer);
    await this.browser();
    const context = this.context, main = this.page;
    const tab = this.imageTab, reusable = prefix.length > 0 && this.imageReuse !== false && tab && !tab.isClosed() && this.imageTabContext === context;
    try {
      if (reusable) {
        try { return await this.readImageOptions(tab, prefix, { reuse: true }); }
        catch (error) {
          // 登录失效等会话问题不靠重新打开页面解决；其余情况（含无法确认展开）改用新页面重读。
          if (SESSION_ERRORS.includes(error.code)) throw error;
          if (error.code === 'IMAGE_REUSE') this.imageReuse = false;
        }
      }
      await this.closeImageTab();
      const fresh = await context.newPage();
      fresh.setDefaultTimeout(12000); fresh.setDefaultNavigationTimeout(30000);
      this.imageTab = fresh; this.imageTabContext = context; this.imageTabAt = Date.now();
      return await this.readImageOptions(fresh, prefix, { reuse: false });
    } catch (error) { await this.closeImageTab(); throw error; }
    finally {
      if (this.context !== context || !main || main.isClosed()) { this.page = null; this.prepared = null; this.probed = null; await this.closeImageTab(); this.setSession('closed'); }
      else this.scheduleImageTabClose();
    }
  }
  async readImageOptions(tab, prefix, { reuse }) {
    const adapter = this;
    const view = Object.create(this, {
      page: { value: tab, writable: true },
      adapter: { value: adapter },
      browser: { value: async () => { if (tab.isClosed()) fail('IMAGE_TAB', '镜像菜单标签页已关闭'); return tab; } },
      setSession: { value: (...args) => adapter.setSession(...args) },
    });
    if (reuse) await view.checkPage(); else await view.goto(BASE+'/create');
    await view.openImageMenu();
    await view.chooseImagePath(prefix, (node, label) => view.imageExpanded(node, label, { strict: reuse }));
    const entries = await view.imageLevel(prefix.length);
    return {prefix,level:prefix.length,options:entries.map(({label,disabled}) => ({label,disabled:disabled || (prefix.length===3 && !imageCuda(label))})),
      source:'AutoDL 官方基础镜像菜单',checkedAt:reuse ? this.imageTabAt : Date.now(),reused:reuse};
  }
  async closeImageTab() {
    clearTimeout(this.imageTabTimer);
    const tab = this.imageTab; this.imageTab = null;
    if (tab) await tab.close().catch(() => {});
  }
  scheduleImageTabClose() {
    clearTimeout(this.imageTabTimer);
    if (!this.imageTab) return;
    this.imageTabTimer = setTimeout(() => void this.closeImageTab(), this.imageTabTtlMs);
    this.imageTabTimer.unref?.();
  }
  // 使用独立的标签页和克隆缓存，避免影响监测任务所用页面。
  async withModelTab(work, { code = 'GPU_CATALOG', label = '型号目录', slot = 'catalogTab', runStep = work => work() } = {}) {
    const adapter = this;
    const { context, main, tab } = await runStep(async () => {
      await this.browser();
      const context = this.context, main = this.page, tab = await context.newPage();
      tab.setDefaultTimeout(12000); tab.setDefaultNavigationTimeout(30000);
      this[slot] = tab;
      return { context, main, tab };
    });
    const view = Object.create(this, {
      page: { value: tab, writable: true },
      cloneCache: { value: null, writable: true },
      browser: { value: async () => { if (tab.isClosed()) fail(code, label + '标签页已关闭'); return tab; } },
      setSession: { value: (...args) => adapter.setSession(...args) },
    });
    try {
      return await work(view, tab);
    } finally {
      await tab.close().catch(() => {});
      if (this[slot] === tab) this[slot] = null;
      if (this.context === context && this.page === main && main.isClosed()) {
        this.page = null; this.prepared = null; this.probed = null; this.setSession('closed');
      }
    }
  }
  // 只读同地区官方克隆表单的型号筛选，不勾选目标型号或提交表单。
  async checkCloneModel(config) {
    return this.withModelTab(async view => {
      const source = await view.openClone({ id: 'check-clone-model', config });
      const [region] = config.regions;
      await view.radio('按量计费');
      await view.radio(region);
      const targets = (await view.readModelMenu(config.gpuModel)).filter(option => option.target);
      const status = targets.length > 1 ? 'ambiguous' : !targets.length ? 'missing' : targets[0].disabled ? 'disabled' : 'selectable';
      return { region, model: config.gpuModel, status, sourceCuda: source.sourceCuda, checkedAt: Date.now() };
    });
  }
  // 按地区读取创建页的 GPU 型号及同步当时的库存数字。
  async gpuCatalog(regions) {
    return this.withModelTab(async (view, tab) => {
      await view.goto(BASE + '/create');
      await view.radio('按量计费');
      const rows = [];
      for (const region of regions) {
        try {
          const label = view.radioLabel(region);
          if (await label.count() !== 1) { rows.push({ region, models: [], missing: true }); continue; }
          if (!(await label.locator('input[type="radio"]').isEnabled())) { rows.push({ region, models: [], disabled: true }); continue; }
          await view.radio(region);
          const models = (await view.readModelMenu('')).filter(option => option.kind === 'model').map(option => {
            const stock = parseGpuStockLabel(option.name);
            return { model: option.model, available: stock?.available ?? null, total: stock?.total ?? null, disabled: option.disabled };
          });
          rows.push({ region, models });
        } catch (error) {
          // 单个地区读取失败只记在该地区；会话问题或标签页被关闭则整体停止。
          if (SESSION_ERRORS.includes(error.code) || tab.isClosed()) throw error;
          rows.push({ region, models: [], error: error instanceof AppError ? error.message : '读取该地区型号失败，请重新同步' });
        }
      }
      return { checkedAt: Date.now(), regions: rows };
    });
  }
  // 用一个独立的创建页遍历各地区的按量计费列表，只操作筛选和分页。
  async gpuUnitPrices(regions, { runStep = work => work(), onRegion = () => {} } = {}) {
    return this.withModelTab(async (view, tab) => {
      const readStep = work => runStep(async () => {
        if (tab.isClosed()) fail('PRICE_TAB_CLOSED', '单卡价标签页已关闭');
        return work();
      });
      const openPriceList = async () => {
        await readStep(() => view.goto(`${BASE}/create`));
        await readStep(() => view.radio('按量计费'));
      };
      await openPriceList();
      let reopenList = false;
      for (const region of regions) {
        let row;
        try {
          if (reopenList) await openPriceList();
          row = await readRegionUnitPrices(view, region, readStep);
          reopenList = false;
        } catch (error) {
          if (SESSION_ERRORS.includes(error.code) || ['BUSY', 'PRICE_TAB_CLOSED', 'SESSION_CHANGED'].includes(error.code) || tab.isClosed()) throw error;
          // 地区或翻页超时后，迟到的请求可能覆盖表格。下一个地区从重新加载的列表开始。
          reopenList = true;
          row = { region, error: error instanceof AppError ? error.message : '读取单卡价失败，请重新同步' };
        }
        onRegion(row);
      }
    }, { slot: 'priceTab', code: 'PRICE_TAB_CLOSED', label: '单卡价', runStep });
  }
  async selectImage(c) {
    const cascader = await this.openImageMenu();
    await this.chooseImagePath(c.imagePath);
    const selected = await cascader.locator('input').inputValue();
    if (!exactImagePath(selected,c.imagePath)) fail('IMAGE_VERIFY', '所选基础镜像未完整匹配任务路径');
    if (imageCuda(c.imagePath.at(-1)) !== c.cuda) fail('IMAGE_CUDA', '基础镜像最后一级 CUDA 必须与任务 CUDA 完全一致');
    return selected;
  }
  // 探测命中后同一轮立即准备：仍是同一任务、同一地区、同一页面且未离开时，可直接复用当前表单。
  canReuseProbe(t, candidate) {
    const p = this.probed;
    return !!p && p.taskId === t.id && p.region === candidate.region && p.page === this.page && !this.page?.isClosed?.()
      && this.page.url?.() === p.url && Date.now() - p.at < 30000;
  }
  // 在另一个标签页读取实例全集，作为提交前对账基线；主标签页同时继续填写表单。
  // Playwright 启动的浏览器中非当前标签页不降频（2026-10-29 本机 Edge 实测），读取与等待可正常进行。
  async startBaseline(model) {
    const main = this.page, tab = await this.context.newPage(), adapter = this;
    tab.setDefaultTimeout(12000); tab.setDefaultNavigationTimeout(30000);
    await main.bringToFront().catch(() => {});
    const view = Object.create(this, {
      page: { value: tab, writable: true },
      browser: { value: async () => { if (tab.isClosed()) fail('BASELINE', '读取实例基线的标签页已关闭'); return tab; } },
      setSession: { value: (...args) => adapter.setSession(...args) },
    });
    const navigatedAt = Date.now();
    const done = view.goto(LIST); done.catch(() => {});
    return {
      navigatedAt,
      collect: async () => { await done; return view.scanInstances(model, { settled: true }); },
      close: () => tab.close().catch(() => {}),
    };
  }
  async requireAvailableHost(candidate, config, source) {
    const hosts = await this.readHosts(candidate.region, config.gpuModel);
    const host = hosts.find(row => row.id === candidate.id);
    if (!host || candidateReasons(host, config, source).length)
      fail('RESOURCE_GONE', '候选主机的库存或配置已变化，未提交，继续监测', RACE);
    return host;
  }
  async selectHost(candidate, config, source) {
    const form = this.page, url = form.url();
    try {
      // 翻回候选所在页或滚动段，再精确选中主机。
      await this.locateHost(candidate.id);
      await this.radio(candidate.id);
    } catch (error) {
      // 选中时表格可能刷新。仅在原表单中重新读取该候选，并优先识别登录或人工验证问题。
      if (this.page === form && !form.isClosed()) {
        await this.checkPage();
        if (form.url() === url) await this.requireAvailableHost(candidate, config, source);
      }
      throw error;
    }
  }
  async prepare(t, candidate, source, { previewOnly = false } = {}) {
    const c = t.config, started = Date.now(), reuse = this.canReuseProbe(t, candidate);
    this.prepared = null;
    this.probed = null;
    // 提交前保存实例全集作为对账基线：与表单准备并行，在点击前读取完成。
    const baseline = await this.startBaseline(c.gpuModel);
    let imageCheck = null;
    try {
      // 我的镜像：在另一个标签页重读目录核对 UUID、名称、状态与 CUDA，与填表并行。
      if (c.mode === 'create' && createImageSource(c) === 'private') imageCheck = await this.startPrivateImageCheck(c);
      if (!reuse) {
        if (c.mode === 'clone') source = await this.openClone(t);
        else await this.goto(`${BASE}/create`);
      }
      // 复用时这些选项通常已是所需状态，只核对、不点击也不等待。
      await this.radio('按量计费');
      try {
        await this.radio(candidate.region);
        await this.selectModel(c.gpuModel, c.mode);
        await this.radio(String(c.gpuCount));
      } catch (error) {
        // 扫描刚命中的地区、型号或卡数在核验时可能因库存变化而不可选。
        if (error.code === 'OPTION_DISABLED')
          throw new AppError('RESOURCE_GONE', messageOf(error) + '，候选资源已变化，继续监测', RACE);
        throw error;
      }
      const scan = await this.scanHosts(candidate.region,{config:c,source,untilId:candidate.id}), current = scan.hosts.find(h => h.id === candidate.id);
      if (!current && scan.stalled) fail('PAGE_STUCK', '提交前找回候选主机时资源列表翻页没有前进；本次未提交', LIMITED_RETRY);
      if (!current || candidateReasons(current,c,source).length) throw new AppError('RESOURCE_GONE', '候选主机库存或价格已改变，继续监测', RACE);
      await this.selectHost(candidate, c, source);
      // 有的主机要求多卡起租（rent_mode，如“该主机2卡起租”）：选中后平台会把 GPU 数量改大或让原数量不可选。
      // 这台主机满足不了任务的卡数，换下一台；不当作页面故障停下任务。
      await this.checkGpuCountKept(c.gpuCount);
      const extraDiskGB = requiredDiskGB(c,source);
      const expand = this.page.locator('label.el-checkbox').filter({hasText:/^\s*需要扩容\s*$/});
      // 这台主机给不了所需扩容（“需要扩容”不可选，或填入的容量被页面改小）：未点击，换下一台主机并暂时不选它。
      try {
        await this.checkbox(expand,extraDiskGB > 0,'需要扩容');
        if (extraDiskGB > 0) {
          const spin = this.page.getByRole('spinbutton');
          if (await spin.count() !== 1) fail('DISK_DOM', '无法唯一定位数据盘扩容输入框');
          await spin.fill(String(extraDiskGB)); await spin.blur();
          if (Number(await spin.inputValue()) !== extraDiskGB) throw new AppError('DISK_REFUSED', '这台主机没有接受 ' + extraDiskGB + ' GB 数据盘扩容');
        }
      } catch (error) {
        if (!['OPTION_DISABLED', 'DISK_REFUSED'].includes(error.code)) throw error;
        throw new AppError('DISK_HOST', messageOf(error) + '；未提交，改试其他主机', { ...RACE, hostProblem: true });
      }
      let image = '继承源实例系统盘', imageKey;
      if (c.mode === 'create') ({ image, imageKey } = await this.prepareImage(c, imageCheck));
      await this.settle();
      const formMs = Date.now() - started;
      const before = await baseline.collect();
      this.lateCreation(t, before);
      if (c.mode === 'clone') {
        const row = before.find(i => hasId(i, c.sourceId));
        this.checkCloneSourceSnapshot(c, row && { ...row, id: c.sourceId }, source);
      }
      const host = await this.requireAvailableHost(candidate, c, source);
      const money = parseQuoteText(await this.page.locator('body').innerText());
      const quote = { host, gpuCount:c.gpuCount, extraDiskGB, copyDataDisk: c.mode === 'clone' && !!new URL(this.page.url()).searchParams.get('copy_data_disk'),
        ...money, baselineIds: [...new Set(before.map(instance => instance.id))], imageVerified:true, image, ...(imageKey ? { imageKey } : {}), preparedAt:Date.now(),
        timing:{ reused:reuse, formMs, totalMs:Date.now() - started } };
      const reasons = verifyQuote(quote,c,source);
      if (reasons.length) fail('QUOTE', `最终费用或配置校验失败：${reasons.join('、')}`);
      if (previewOnly) return quote;
      if (!(await (await this.submitButton()).isEnabled())) {
        // 核验报价期间库存还可能变化，区分候选失效与其他导致按钮不可用的原因。
        await this.requireAvailableHost(candidate, c, source);
        fail('SUBMIT_DISABLED', 'AutoDL 的“创建并开机”按钮不可用，请检查余额、镜像与配置');
      }
      this.prepared = { taskId:t.id, quote, source, sourceCheckedAt: c.mode === 'clone' ? baseline.navigatedAt : null };
      return quote;
    } finally { await baseline.close(); await imageCheck?.close(); }
  }
  // 此前被拒绝或确认未创建的点击之后（30分钟内），实例列表出现了与任务相符的新实例：可能是平台延迟创建，停止并请用户核对，不再点击。
  // 不限于被拒绝时的那台主机，否则延迟创建在 A 主机、下一次在 B 主机点击成功，会多租一台。别的任务已绑定的实例不算。
  lateCreation(t, instances) {
    const claimed = this.claimedIds(t);
    for (const rejection of (t.submitRejections || []).filter(r => Date.now() - r.at < 30 * 60000 && Array.isArray(r.baselineIds))) {
      const baseline = new Set(rejection.baselineIds);
      const late = instances.filter(i => isNew(i, baseline))
        .filter(i => !claimed.has(i.id) && this.verifyIdentity(i, t));
      if (late.length) throw new AppError('SUBMIT_LATE', (rejection.hostNumber ? '此前在 ' + rejection.hostNumber + ' 被拒绝或确认未创建的提交' : '此前被拒绝或确认未创建的提交')
        + '之后，实例列表出现了与任务相符的新实例 ' + late.map(i => i.id + (i.hostNumber ? '（' + i.hostNumber + '）' : '')).slice(0, 3).join('、')
        + '，可能是延迟创建；已停止自动提交，避免多租。请到 AutoDL 核对，确认后再恢复任务', { lateIds: [...new Set(late.map(i => i.id))] });
    }
  }
  // 绑定了本次的新实例之后，再看 30 分钟内被拒绝或确认未创建的点击之后，别的主机上是否也出现了与任务相符的新实例（延迟创建）。
  // 只用于提醒“可能多租了一台”，不改变本次的绑定。
  strays(t, instances, boundId) {
    const recent = (t.submitRejections || []).filter(r => Date.now() - r.at < 30 * 60000 && Array.isArray(r.baselineIds));
    if (!recent.length) return [];
    const now = new Set(t.operation?.baselineIds || []), claimed = this.claimedIds(t), known = new Set(t.lateInstanceIds || []);
    return instances.filter(i => isNew(i, now) && recent.some(r => isNew(i, new Set(r.baselineIds))))
      .filter(i => i.id !== boundId && !claimed.has(i.id) && !known.has(i.id) && this.verifyIdentity(i, t)).map(i => i.id);
  }
  // 选中主机后 GPU 数量仍是任务要求的数量；否则这台主机有起租卡数等限制，按竞争失败换下一台，并暂时不选它。
  async checkGpuCountKept(count) {
    const label = this.radioLabel(String(count));
    const kept = await label.count() === 1 && await label.locator('input').isChecked() && await label.locator('input').isEnabled();
    if (!kept) throw new AppError('GPU_COUNT', '选中这台主机后 GPU 数量不再是 ' + count + ' 卡（该主机可能有起租卡数要求，如“2卡起租”）；未提交，改试其他主机', { ...RACE, hostProblem: true });
  }
  // 唯一定位“创建并开机”；找不到时列出页面上的按钮文字，便于判断平台是否改名。
  async submitButton({ race = false } = {}) {
    const button = this.page.getByRole('button',{name:'创建并开机',exact:true}), count = await button.count();
    if (count === 1) return button;
    if (race) throw new AppError('RESOURCE_GONE', '提交按钮已变化，重新监测', RACE);
    const names = await this.page.evaluate(() => [...document.querySelectorAll('button, [role="button"]')]
      .filter(el => el.getClientRects().length).map(el => (el.innerText || '').trim()).filter(Boolean).slice(0, 8)).catch(() => []);
    fail('SUBMIT_DOM', '页面上' + (count ? '有 ' + count + ' 个' : '没有') + '“创建并开机”按钮' + (names.length ? '（可见按钮：' + names.join('、') + '）' : '') + '，请检查 AutoDL 页面是否更新');
  }
  async locateHost(id) {
    // scanHosts 通常停在候选所在页，先查当前页；找不到再回到第一页逐页查找。
    const target = () => this.radioLabel(id);
    if (await target().count() === 1) { await target().scrollIntoViewIfNeeded(); return; }
    const first = this.page.locator('.el-pagination .number').filter({hasText:/^1$/});
    if (await first.count()) { await first.first().click(); await this.settle(); }
    await this.page.locator('.el-table__body-wrapper').evaluateAll(elements => { elements.forEach(e=>e.scrollTop=0); });
    let previous = null, unchanged = 0;
    for (let i=0;i<100;i++) {
      if (await target().count() === 1) { await target().scrollIntoViewIfNeeded(); return; }
      // 翻页或滚动后内容没有变化时，多等两次加载，再停止而不是空转到上限或连点跳页。
      const signature = (await this.readHosts('')).map(h => h.id).join('|');
      if (signature === previous) { if (unchanged++ >= 2) break; await this.settle(); continue; }
      previous = signature; unchanged = 0;
      const more = await this.moreHosts();
      if (more === 'page') { await this.page.locator('.el-pagination .btn-next:visible').click(); await this.settle(); continue; }
      if (more === 'scroll') {
        await this.page.locator('.el-table__body-wrapper').evaluateAll(es => es.forEach(e => { e.scrollTop += Math.max(200, e.clientHeight - 60); }));
        await this.settle(); continue;
      }
      break;
    }
    throw new AppError('RESOURCE_GONE','候选主机已不在资源列表中',{retryable:true});
  }
  checkCloneSourceSnapshot(config, current, previous) {
    validateCloneSource(config, current);
    if (!previous || gpuKey(current.gpuModel) !== gpuKey(previous.gpuModel) || current.gpuCount !== previous.gpuCount) {
      this.cloneCache = null;
      fail('SOURCE_CHANGED', '源实例的 GPU 规格已改变，请同步实例后重新检查克隆配置');
    }
  }
  async revalidateSource(t) {
    const main = this.page;
    if (!this.context || !main || main.isClosed()) fail('SOURCE_CHECK', '无法重新核验源实例，请重新连接 AutoDL');
    const check = await this.context.newPage();
    try {
      check.setDefaultTimeout(12000); check.setDefaultNavigationTimeout(30000);
      this.page = check;
      const { info } = await this.findInstanceRow(t.config.sourceId, t.config.gpuModel);
      return validateCloneSource(t.config, info);
    } finally { this.page = main; await check.close(); }
  }
  verifyPreparation(t, quote, now = Date.now()) {
    if (t.config.action !== 'execute' || !t.config.paidConsent) fail('CONSENT', '此任务未授权付费提交');
    if (this.prepared?.taskId !== t.id || this.prepared.quote !== quote) fail('PREPARATION', '创建表单与当前任务不一致');
    const remaining = remainingAge(quote.preparedAt, FORM_QUOTE_MAX_AGE, now);
    if (!remaining) throw new AppError('QUOTE_STALE', '报价已过期，重新检查资源', RACE);
    return remaining;
  }
  async verifyPreparedForm(t, quote) {
    this.verifyPreparation(t, quote);
    await this.checkPage();
    const selected = this.radioLabel(quote.host.id).locator('input[type=radio]');
    if (!(await selected.evaluateAll(isSingleCheckedRadio))) fail('SELECTION_CHANGED', '候选主机选择已改变（可能已被占用），未提交，继续监测', RACE);
    const freshHosts = await this.readHosts(quote.host.region,t.config.gpuModel), host = freshHosts.find(h=>h.id===quote.host.id);
    const money = parseQuoteText(await this.page.locator('body').innerText());
    const freshQuote = {...quote,host:host || {},...money};
    // 库存、价格等在点击前变化属于竞争失败：不点击，立即重新监测。
    if (verifyQuote(freshQuote,t.config,this.prepared.source).length) throw new AppError('QUOTE_CHANGED','点击前库存或费用已改变，未提交，重新监测',RACE);
    if (!(await this.radioLabel('按量计费').locator('input').isChecked())) fail('BILLING','计费方式已改变');
    await this.checkGpuCountKept(t.config.gpuCount);
    if (!(await this.radioLabel(quote.host.region).locator('input').isChecked())) fail('REGION_CHANGED','监测地区选择已改变');
    const expand = await this.page.locator('label.el-checkbox').filter({hasText:/^\s*需要扩容\s*$/}).evaluateAll(readCheckboxes);
    if (expand.length !== 1 || expand[0].checked !== (quote.extraDiskGB > 0)) fail('DISK_CHANGED','扩容开关已改变或状态无法确认');
    if (quote.extraDiskGB > 0 && Number(await this.page.getByRole('spinbutton').inputValue()) !== quote.extraDiskGB) fail('DISK_CHANGED','扩容容量已改变');
    if (t.config.mode === 'create') {
      const url = new URL(this.page.url());
      if (url.origin !== BASE || !/^\/create\/?$/.test(url.pathname)) fail('CREATE_URL', '当前页面已离开 AutoDL 新建表单');
      if (createImageSource(t.config) === 'official') {
        const image = await this.page.locator('.el-cascader:visible input').inputValue();
        if (image !== quote.image) fail('IMAGE_CHANGED','基础镜像选择已改变');
      } else await this.verifyCustomImage(t.config, quote);
    }
    if (t.config.mode === 'clone') {
      const problem = cloneUrlProblem(new URL(this.page.url()), t.config);
      if (problem) fail('COPY_DISK', '点击前克隆页面' + problem + '；未提交');
      const current = this.readClonePage(t.config), source = this.prepared.source;
      if (current.sourceCuda !== source?.sourceCuda || (wantsDataDisk(t.config) && current.extraDiskGB !== source?.extraDiskGB))
        fail('SOURCE_CHANGED', '克隆页面的源环境 CUDA 或数据盘容量已改变，请重新核验配置');
    }
    const button = await this.submitButton({ race: true });
    if (!(await button.isEnabled())) throw new AppError('RESOURCE_GONE','提交按钮已不可用，重新监测',RACE);
    return freshQuote;
  }
  async submit(t, quote, mark, beforeClick = async () => {}, { markRejected = () => {} } = {}) {
    const freshQuote = await this.verifyPreparedForm(t, quote);
    await beforeClick(freshQuote);
    let sourceCheckedAt = this.prepared?.sourceCheckedAt;
    // 源实例快照按发起页面读取的时间计。页面变慢时也必须在点击前重新核对时效。
    if (t.config.mode === 'clone' && !remainingAge(sourceCheckedAt, CLONE_SOURCE_MAX_AGE, Date.now())) {
      sourceCheckedAt = Date.now();
      const current = await this.revalidateSource(t);
      this.checkCloneSourceSnapshot(t.config, current, this.prepared?.source);
    }
    const formPage = this.page, formUrl = formPage.url();
    const finalQuote = await this.verifyPreparedForm(t, quote);
    if (finalQuote.hourly !== freshQuote.hourly || finalQuote.storageDaily !== freshQuote.storageDaily)
      throw new AppError('QUOTE_CHANGED', '余额/源实例检查期间报价改变，未提交，重新监测', RACE);
    await this.markClickSignals();
    // 记录页面提示耗时期间按钮可能变灰，此时尚未进入点击边界，可以恢复监测。
    const button = await this.submitButton({ race: true });
    const enabled = await button.isEnabled();
    if (t.state === 'paused' || t.state === 'cancelled') fail('CANCELLED', '任务已暂停或停止，未提交');
    if (this.page !== formPage || formPage.url() !== formUrl) fail('PREPARATION', '点击前已离开核验过的表单，未提交');
    if (!enabled) fail('RESOURCE_GONE', '点击前提交按钮已不可用，未提交，继续监测', RACE);
    const timeForClick = () => {
      const now = Date.now(), taskRemaining = t.deadlineAt - now;
      if (!(taskRemaining > 0)) fail('TASK_EXPIRED', '监测时限已到，尚未点击租用按钮');
      const quoteRemaining = this.verifyPreparation(t, quote, now);
      if (t.config.mode !== 'clone') return Math.min(12000, taskRemaining, quoteRemaining);
      const sourceRemaining = remainingAge(sourceCheckedAt, CLONE_SOURCE_MAX_AGE, now);
      if (!sourceRemaining) throw new AppError('SOURCE_STALE', '源实例状态已过期，重新检查后再提交', RACE);
      return Math.min(12000, taskRemaining, quoteRemaining, sourceRemaining);
    };
    timeForClick();
    mark(); // 从此以后任何异常一律对账，不重试创建。
    // 落盘也会消耗时间。按写入后的剩余时限约束浏览器等待及点击。
    await button.click({ timeout: timeForClick() });
    // 只读取页面结果；未经验证的弹窗不会被猜测确认，防止触发其他付费/破坏操作。
    const outcome = await this.clickOutcome(formUrl), seconds = Math.round((outcome.waitedMs ?? this.clickOutcomeMs) / 1000);
    // 明确识别出的平台拒绝（失败提示、余额不足等弹窗、架构与 CUDA 不符）：立即两次核对实例列表，没有新实例就清除记录继续监测。
    const arch = outcome.kind === 'dialog' && ARCH_DIALOG.test(outcome.message);
    const known = outcome.kind === 'rejected' || outcome.kind === 'dialog' && outcome.canReject;
    if (known) {
      // 先保存拒绝信号，列表读取期间进程中断时也会保留禁止自动绑定的标记。
      try { markRejected(); }
      catch { fail('SUBMIT_UNCLEAR', '平台已提示拒绝，保存拒绝标记失败，提交结果需要核对', { noAutoBind: true }); }
      return this.confirmNotCreated(t, quote, outcome.message, { archBlocked: arch });
    }
    // 其余情况（按钮仍在加载、没有识别出结果、未识别的弹窗）：请求可能仍在处理，保留提交记录，点击约 2 分钟后再读实例列表核对；
    // 不立即判定“未创建”，避免实例延迟出现时被当成未创建、下一轮又点一次而多租。
    if (outcome.kind !== 'accepted') {
      this.prepared = null;
      const seen = outcome.kind === 'dialog' ? '点击后出现未识别的弹窗：' + redact(outcome.message).slice(0, 80)
        : outcome.processing ? '点击后页面提示已受理或仍在处理'
        : outcome.uncertain ? '点击后页面提示请求超时或连接异常，暂无法确认是否创建'
        : outcome.busy ? '点击后 ' + seconds + ' 秒按钮仍在加载，平台可能仍在处理'
        : '点击后 ' + seconds + ' 秒内页面没有回到实例列表，也没有识别出失败提示' + (outcome.others?.length ? '（新出现：' + redact(outcome.others.join('；')).slice(0, 160) + '）' : '（页面上没有新出现的提示）');
      fail('SUBMIT_UNCLEAR', seen + '；保留提交记录，约 2 分钟后只读核对实例列表，任务不会再次创建');
    }
    this.prepared = null;
    // 页面已跳回实例列表：平台已受理。之后读取实例列表失败也保留“已受理”，不会被当成结果不明而在之后判为未创建。
    const receipt = { acceptedAt: Date.now(), instanceId: null, evidence: 'accepted-navigation-only' };
    try {
      const instances = await this.scanInstances(t.config.gpuModel);
      // 仅有一个位于指定主机的精确匹配新增实例时自动绑定；缺少主机号或出现多个候选时必须人工核对。
      const candidates = this.newTargets(instances, t);
      if (candidates.length === 1) Object.assign(receipt, { instanceId: candidates[0].id, evidence: 'unique-new-instance-on-selected-host', lateIds: this.strays(t, instances, candidates[0].id) });
    } catch {}
    return receipt;
  }
  // 点击后的页面结果：回到实例列表=已受理；表单页新出现失败提示=平台拒绝；新弹窗或超时=不明。
  // 点击前用 markClickSignals 标记已显示的元素，之后只把新出现的当作本次结果。
  markClickSignals() { return this.page.evaluate(clickSignals, ['mark', ...this.signalPatterns]); }
  clickSignals() { return this.page.evaluate(clickSignals, ['read', ...this.signalPatterns]).catch(() => ({ toasts: [], dialogs: [], others: [], button: null, path: '' })); }
  get signalPatterns() { return [FAILURE_TEXT, STRONG_FAILURE_TEXT, SUBMIT_PROGRESS, SUBMIT_UNCERTAIN].map(({ source, flags }) => ({ source, flags })); }
  async clickOutcome(formUrl) {
    const accepted = () => { try { const url = new URL(this.page.url()); return url.href !== formUrl && isInstanceListUrl(url); } catch { return false; } };
    let last = { others: [], button: null, path: '' };
    // 按钮仍在加载时继续等到 clickLoadingMs：AutoDL 下单后会每秒查一次实例，最长约1分钟，成功跳回实例列表、失败给出提示。
    // 按钮仍在加载时出现的失败提示不立即当作结果（请求可能还没返回），等加载结束再判断。
    const started = Date.now(), busy = s => s.button?.loading === true || s.button?.disabled === true;
    let processing = false, uncertain = false, rejection = null;
    for (let deadline = started + this.clickOutcomeMs; ; await sleep(this.clickPollMs)) {
      if (accepted()) return { kind: 'accepted' };
      const now = await this.clickSignals(), toast = now.toasts[0], dialog = now.dialogs[0];
      if (accepted()) return { kind: 'accepted' };
      if (now.others?.length || now.button || now.path) last = { others: now.others?.length ? now.others : last.others, button: now.button, path: now.path };
      processing ||= now.processing === true;
      uncertain ||= now.uncertain === true;
      // 只有仍在原表单、唯一可见的提交按钮已恢复可用时，失败提示才可用于判定明确拒绝。
      const canReject = this.page.url() === formUrl && !!now.path && !processing && !uncertain
        && now.button?.disabled === false && now.button?.loading === false;
      const knownDialog = dialog && !SUBMIT_PROGRESS.test(dialog) && !SUBMIT_UNCERTAIN.test(dialog)
        && (ARCH_DIALOG.test(dialog) || STRONG_FAILURE_TEXT.test(dialog));
      if (dialog && (!canReject || !knownDialog)) return { kind: 'dialog', message: dialog, canReject: false };
      // 观察窗内出现处理中、超时或网络异常时保留这次提交的待核对状态。
      if (!canReject) rejection = null;
      else if (!rejection && (dialog || toast)) {
        const result = dialog ? { kind: 'dialog', message: dialog, canReject: true } : { kind: 'rejected', message: toast };
        rejection = { result, until: Date.now() + this.rejectGraceMs };
      }
      if (rejection && Date.now() >= rejection.until) return rejection.result;
      if (Date.now() >= deadline) {
        if (busy(now) && Date.now() < started + this.clickLoadingMs) { deadline = started + this.clickLoadingMs; continue; }
        if (!rejection) break;
      }
    }
    // busy：等满上限后按钮仍在加载（或已禁用），请求可能还没有返回，不能马上认定未创建。
    return accepted() ? { kind: 'accepted' } : { kind: 'unknown', others: last.others, processing, uncertain, busy: last.button?.loading === true || last.button?.disabled === true, path: last.path, waitedMs: Date.now() - started };
  }
  // 平台已明确拒绝：间隔两次读取完整实例列表核对。都没有提交前基线之外的实例才认定未创建。
  // 出现了基线之外的实例时不自动绑定（拒绝之后出现的新实例可能属于别的任务或手动创建），保留提交记录交给用户核对。
  async confirmNotCreated(t, quote, message, { archBlocked = false } = {}) {
    this.prepared = null;
    const baseline = new Set(quote.baselineIds || []), shown = redact(message).slice(0, 160);
    for (let pass = 0; pass < 2; pass++) {
      if (pass) await sleep(this.rejectRecheckMs);
      let rows;
      for (let attempt = 0; ; attempt++) {
        try { rows = await this.instances(t.config.gpuModel); break; }
        catch (error) {
          if (error.code !== 'LIST_LOADING' || attempt >= 2) {
            fail('SUBMIT_UNCLEAR', '平台提示“' + shown + '”，但未能完整读取实例列表；保留提交记录，不自动绑定或再次创建', { noAutoBind: true });
          }
          await sleep(1500);
        }
      }
      const extra = rows.filter(i => isNew(i, baseline)).map(i => i.id);
      if (extra.length) fail('SUBMIT_UNCLEAR', '平台提示“' + shown + '”，但实例列表出现提交前没有的实例 ' + extra.slice(0, 3).join('、')
        + '；不自动绑定（可能属于别的任务或手动创建），请核对后绑定。任务不会再次创建', { noAutoBind: true });
    }
    const account = ACCOUNT_PROBLEM.test(message);
    // 架构与 CUDA 不匹配：换主机也不会成功，停止并说明，不当作竞争失败反复点击。
    if (archBlocked) throw new AppError('CUDA_ARCH', 'AutoDL 提示：“' + shown + '”。两次核对实例列表均无新实例，未产生实例；换主机也不会通过，已停止自动提交。请改选其他 GPU 型号或环境后再建任务',
      { notCreated: true });
    throw new AppError('SUBMIT_REJECTED', '平台拒绝创建：“' + shown + '”；两次核对实例列表均无新实例，未产生实例' + (account ? '。请处理账户问题后恢复任务' : '，继续监测'),
      { notCreated: true, race: !account });
  }
  verifyIdentity(instance,t) {
    return instance && instance.region && t.config.regions.includes(instance.region)
      && gpuKey(instance.gpuModel) === gpuKey(t.config.gpuModel) && instance.gpuCount === t.config.gpuCount
      && instance.id !== t.config.sourceId;
  }
  // 本次提交的候选：提交前基线之外、与任务相符、位于所选主机（地区与主机号都要一致）、不是别的任务已绑定的实例。
  newTargets(instances,t) {
    const host = t.operation?.quote?.host;
    if (!host?.number || !Array.isArray(t.operation?.baselineIds)) return [];
    const baseline = new Set(t.operation.baselineIds), claimed = this.claimedIds(t);
    return instances.filter(i => isNew(i, baseline))
      .filter(i => this.verifyIdentity(i,t) && i.hostNumber === host.number && (!host.region || i.region === host.region) && !claimed.has(i.id));
  }
  async reconcile(t) {
    if (t.operation.stage === 'click_started' && !t.operation.receipt?.instanceId) return this.reconcileUnclear(t);
    const instances = await this.instances(t.config.gpuModel);
    const id = t.operation.receipt?.instanceId;
    if (id) {
      const found = instances.find(i => hasId(i, id)), instance = found && { ...found, id };
      if (!instance && Date.now() - t.operation.receipt.acceptedAt < 90000) return {pending:true,reason:'等待平台实例列表显示已绑定的目标实例'};
      if (!this.verifyIdentity(instance,t)) return {ambiguous:true,reason:'已绑定目标实例' + identityProblem(instance, t) + '，请到 AutoDL 核对'};
      return {instance:{...instance,gpuVerified:true}, lateIds: this.strays(t, instances, id)};
    }
    const candidates = this.newTargets(instances,t);
    if (t.operation.stage === 'accepted' && t.operation.receipt?.acceptedAt && candidates.length === 1) {
      return { receipt:{...t.operation.receipt,instanceId:candidates[0].id,evidence:'unique-new-instance-on-selected-host'},
        instance:{...candidates[0],gpuVerified:true}, lateIds: this.strays(t, instances, candidates[0].id) };
    }
    if (t.operation.stage === 'accepted' && t.operation.receipt?.acceptedAt && candidates.length === 0 && Date.now() - t.operation.receipt.acceptedAt < 90000) {
      return {pending:true,reason:'创建页面已返回，等待目标实例出现在平台列表；不会再次提交'};
    }
    return {ambiguous:true,reason: candidates.length === 1
      ? `发现一个新增且匹配的实例 ${candidates[0].id}；请核对后将此 ID 绑定到任务。此任务不会再次创建`
      : '提交回执未提供可验证实例 ID，请在 AutoDL 核对新实例并绑定。此任务不会再次创建'};
  }
  // 点击结果不明（无法识别页面结果、服务中断等）：点击约2分钟后读取完整实例列表两次。
  // 目标主机上恰好一个匹配的新实例则绑定；列表暂空或有歧义时保留记录。
  async reconcileUnclear(t) {
    const op = t.operation;
    // 从实际点击时算起（意图落盘到点击之间可能有十几秒）；旧记录没有点击时间时用意图时间。
    if (Date.now() - (op.clickedAt || op.at) < 2 * 60000) return { pending: true, reason: '点击结果暂不明确，约 2 分钟后自动核对实例列表；不会再次创建' };
    const baseline = new Set(op.baselineIds || []);
    let rows = await this.instances(t.config.gpuModel);
    if (!rows.some(i => isNew(i, baseline))) { await sleep(this.rejectRecheckMs); rows = await this.instances(t.config.gpuModel); }
    const extra = rows.filter(i => isNew(i, baseline)).map(i => i.id), mine = this.newTargets(rows, t);
    if (!extra.length) return { ambiguous: true, reason: '两次读取实例列表暂未看到新增实例，提交结果仍待核对；不会再次创建' };
    // 平台曾明确拒绝本次点击（noAutoBind）：之后出现的新实例不自动绑定，交给用户核对。
    if (mine.length === 1 && !op.noAutoBind) return { receipt: { acceptedAt: op.at, instanceId: mine[0].id, evidence: 'unique-new-instance-on-selected-host-after-unclear-click' },
      instance: { ...mine[0], gpuVerified: true }, lateIds: this.strays(t, rows, mine[0].id) };
    return { ambiguous: true, reason: '点击结果不明，实例列表出现提交前没有的实例 ' + extra.slice(0, 3).join('、')
      + (op.noAutoBind ? '，但平台曾提示拒绝创建，可能属于别的任务或手动创建' : mine.length > 1 ? '，其中有多个与本次配置相符' : '，但无法确认哪个属于本次提交') + '；请核对后绑定目标实例。此任务不会再次创建' };
  }
  async attach(t,id) {
    if (!/^[a-z0-9]+-[a-z0-9]+$/i.test(id)) fail('INSTANCE','实例 ID 格式不正确');
    const found = (await this.instances(t.config.gpuModel)).find(i => hasId(i, id)), instance = found && { ...found, id };
    if (!this.verifyIdentity(instance,t)) fail('INSTANCE','目标实例的地区/精确 GPU 型号/数量不匹配，或选中了源实例');
    if ((t.operation.baselineIds || []).includes(id)) fail('INSTANCE','目标实例已存在于提交前基线，请避免将原有实例错误绑定为此次新实例');
    return {instanceId:id,acceptedAt:t.operation.at,manual:true};
  }
  // 重新读取完整实例列表，返回提交前基线之外的全部实例（不限型号，任何新增都不能当作“未创建”）。
  async recheckSubmission(t) {
    const baseline = new Set(t.operation.baselineIds || []);
    const rows = await this.instances(t.config.gpuModel);
    return { extra: rows.filter(i => isNew(i, baseline)).map(i => ({ id: i.id, region: i.region, gpuModel: i.gpuModel, gpuCount: i.gpuCount })) };
  }
  async logout() {
    // 仅允许清理本项目的专用资料目录，不能触及系统默认浏览器或运行目录其他文件。
    const expected=path.resolve(this.runtimeDir,'browser-profile'), target=path.resolve(this.profileDir);
    if(target!==expected || path.dirname(target)!==this.runtimeDir || path.basename(target)!=='browser-profile')
      fail('PROFILE_PATH','专用浏览器目录异常，已停止清理');
    await this.close();
    let info; try { info=await fs.lstat(target); } catch(error) { if(error.code!=='ENOENT')throw error; }
    if(info?.isSymbolicLink())fail('PROFILE_PATH','专用浏览器目录不能是符号链接，未递归清理');
    if(info) {
      try { await fs.rm(target,{recursive:true,force:true,maxRetries:3,retryDelay:100}); }
      catch { fail('PROFILE_BUSY','专用浏览器资料仍被占用，未能完整清除；请关闭该窗口后重试退出'); }
    }
    this.context=null;this.page=null;this.sessionPage=null;this.sessionInteractionPage=null;this.prepared=null;this.probed=null;this.imageTab=null;this.catalogTab=null;this.priceTab=null;this.cloneCache=null;this.previouslyReady=false;
    this.setSession('not_open',{checked:true});
    return {session:this.sessionStatus(),message:'已退出本项目的 AutoDL 登录并清除专用浏览器资料；云端实例与数据盘保留'};
  }
  async close() { if(this.context) await this.context.close(); }
}
Object.assign(AutoDLBrowserAdapter.prototype, customImageMethods);
