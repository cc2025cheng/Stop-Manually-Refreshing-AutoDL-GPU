import path from 'node:path';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { AppError, fail, redact, messageOf } from '../errors.mjs';
import { gpuKey, gpuModelsOf, matchesGpu, sameHostIdentity, archCudaProblem, candidateReasons, verifyQuote, requiredDiskGB, wantsDataDisk } from '../matching.mjs';
import { parseHostRow, parseInstanceRow, parseQuoteText, parseGpuStockLabel, isGpuModelLabel } from './dom.mjs';
import { SESSION_DETAILS, IMAGE_VERIFICATION_MESSAGE, classifySessionSnapshot, readSessionSnapshot, isNetworkAccessDenied, isInstanceListUrl, isSubAccountHomeUrl, hasSubAccountSession } from './autodl-session.mjs';
import { validateCloneSource } from '../instances.mjs';
import { pageFullSeconds } from '../config.mjs';
import { MUSA_REGION, normalizeImagePrefix, imageLevelName, imageLabel, imageCuda, imageMusa, musaForDriver, exactImagePath, createImageSource, imageRefKey } from '../images.mjs';
import { customImageMethods } from './autodl-images.mjs';
import { readRegionUnitPrices } from './autodl-unit-prices.mjs';
import { MACHINE_LIST, REGION_LIST, pageApiRequest, apiFailure, apiLoginProblem, regionSigns, regionSignMap, machineQuery, machinePage, hostFromMachine, hostRoute, compareHosts,
  ORDER_CREATE, ORDER_CLONE, OFFICIAL_IMAGES, PRIVATE_IMAGES, INSTANCE_LIST, INSTANCE_EXIST, INSTANCE_ID, ORDER_CODES, apiOrderApplies, orderCudaOk, imageQuery,
  imageHostProblem, officialImage, privateImage, diskDaily, instanceQuery, instanceFromRow, orderBody, cloneOrderFields, cloneOrderBody, sourceRowProblem, orderOutcome } from './autodl-api.mjs';
const BASE = 'https://www.autodl.com';
const LIST = `${BASE}/console/instance/list`;
const SUB_ACCOUNT_HOME = `${BASE}/console/subHome`;
const INTERACTIVE_SESSION = new Set(['login_required', 'expired', 'human_required']);
const isAutoDLPage = page => page && !page.isClosed() && page.url().startsWith(`${BASE}/`);
const isNavigating = error => /execution context was destroyed|cannot find context with specified id/i.test(error.message);
const escaped = text => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ALL_OPTION = /^全部(?:\s*[(（]\s*\d+\s*\/\s*\d+\s*[)）])?$/;
// 型号标签按名称定位，并容许库存计数变化；不同后缀（4090D、48GB 等）不会被匹配。
const optionPattern = name => new RegExp('^\\s*' + escaped(name).replace(/\s+/g, '\\s+') + '(?:\\s*[(（]\\s*\\d+\\s*\\/\\s*\\d+\\s*[)）])?\\s*$');
const LIMITED_RETRY = { retryable: true, maxRetries: 2 };
const RACE = { race: true };
const STOCK_RACE = { ...RACE, hostProblem: true };
const knownStock = host => Number.isSafeInteger(host.available) && host.available >= 0
  && (host.total == null || host.available <= host.total);
const FORM_QUOTE_MAX_AGE = 60000;
const CLONE_SOURCE_MAX_AGE = 15000;
// 复制数据盘时源数据盘容量只认 1 分钟内核对过的：期间源数据盘若被扩容，要重新核对（快速扫描用实例列表接口，见 cloneSource）或重新打开克隆页。
const CLONE_DISK_MAX_AGE = 60000;
// 资源列表单轮扫描的读取次数：默认 100；分页器显示的页数较多时按每页约 4 次放宽，最多 600。
const SCAN_TURNS = 100, SCAN_TURNS_MAX = 600;
// 分页器按钮文字 → 当前页与可见的最大页码。当前页不唯一或不是数字时不给出页码。
function pagerFromNumbers(items) {
  if (!Array.isArray(items)) return null;
  const numbers = items.filter(item => /^\d+$/.test(item.text)).map(item => ({ ...item, n: Number(item.text) }));
  const active = numbers.filter(item => item.active);
  return { page: active.length === 1 ? active[0].n : null, last: numbers.length ? Math.max(...numbers.map(item => item.n)) : null };
}
// 扫描与准备阶段（尚未落盘提交意图）的浏览器临时故障：本轮不提交，任务按有限次数自动重试，不需要重建任务。
const BROWSER_RETRY = { retryable: true, maxRetries: 3 };
function browserFault(error, page) {
  if (error instanceof AppError) return error;
  const message = String(error?.message || '');
  if (!page || (typeof page.isClosed === 'function' && page.isClosed()) || /Target (?:page, context or browser|closed)|has been closed|Browser has been closed/i.test(message))
    return new AppError('BROWSER_CLOSED', '专用浏览器的 AutoDL 页面在检查中被关闭，本轮未提交；下一轮会重新打开页面继续监测', BROWSER_RETRY);
  if (isNavigating(error))
    return new AppError('PAGE_NAVIGATED', 'AutoDL 页面在读取时跳转或刷新，本轮未提交；下一轮重新打开页面继续监测', BROWSER_RETRY);
  if (error?.name === 'TimeoutError')
    return new AppError('PAGE_TIMEOUT', 'AutoDL 页面操作超时，本轮未提交；下一轮重新检查', BROWSER_RETRY);
  return error;
}
function remainingAge(at, maxAge, now) {
  return Number.isFinite(at) && at <= now ? Math.max(0, at + maxAge - now) : 0;
}
// 登录失效、人工验证、网络被拒等会话问题：换页面重读解决不了，直接报给用户。
const SESSION_ERRORS = ['LOGIN_REQUIRED', 'HUMAN_REQUIRED', 'LOGIN_CHECK_REQUIRED', 'BROWSER_NETWORK_DENIED', 'INSTANCE_LIST_UNAVAILABLE'];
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
// 读取克隆页地址中的源实例、数据盘与源环境 CUDA（克隆对话框写入，见 AutoDL 前端 clone-instance 路由）。
// 读页面扫描用当前页面地址；快速扫描用内存中保留的克隆页地址，不打开页面。
function cloneUrlInfo(url, c) {
  const problem = cloneUrlProblem(url, c);
  if (problem) fail(/数据盘/.test(problem) ? 'COPY_DISK' : 'CLONE_URL', '克隆页面' + problem);
  const raw = url.searchParams.get('expand_size'), bytes = Number(raw || 0);
  // 复制数据盘时必须读到明确的源数据盘容量（纯数字）；为空或缺失时不能当作 0，否则目标数据盘可能装不下。
  if ((wantsDataDisk(c) && !/^\d+$/.test(raw || '')) || !Number.isFinite(bytes) || bytes < 0) fail('DISK_UNKNOWN', '无法核实源数据盘扩容容量');
  const sourceCuda = String(url.searchParams.get('image_cuda') || '').trim().match(/^(?:CUDA\s*)?(1\d\.\d{1,2})$/i)?.[1];
  if (!sourceCuda) fail('CUDA_SOURCE', 'AutoDL 克隆页没有给出源实例镜像的 CUDA 版本，无法筛选宿主驱动；请在 AutoDL 核对源实例镜像');
  const models = gpuModelsOf(c), problems = models.map(model => archCudaProblem(model, sourceCuda));
  const arch = problems.length && problems.every(Boolean) ? problems[0] : '';
  if (arch) fail('CUDA_ARCH', arch + '。克隆会原样复制源实例的系统盘（CUDA、Python、PyTorch 不变），换到该型号上很可能无法运行；请改选其他 GPU 型号，或先在源实例中升级环境');
  return { extraDiskGB: Math.ceil(bytes / (1024 ** 3)), sourceCuda };
}
// 地址或页面不符时丢弃缓存、重新走克隆菜单的错误；其他错误照常报告。
const CLONE_CACHE_ERRORS = ['CLONE_URL', 'COPY_DISK', 'DISK_UNKNOWN'];
const cloneCacheKey = t => [t.id, t.config.sourceId, wantsDataDisk(t.config)].join('|');
// 已绑定的目标实例与任务不符时，写明是哪一项（只写页面上读到的地区、型号、卡数，不写实例 ID）。
function identityProblem(instance, t) {
  if (!instance) return '已不在实例列表中（或列表中读不到这一行）';
  const c = t.config, target = submittedIdentity(t), wrong = [];
  if (!c.regions.includes(instance.region) || (target?.region && instance.region !== target.region)) wrong.push('地区为“' + (instance.region || '未知') + '”');
  if (!instance.gpuModel || gpuKey(instance.gpuModel) !== gpuKey(target?.model)) wrong.push('型号为“' + (instance.gpuModel || '无法识别') + '”');
  if (target?.number && instance.hostNumber !== target.number) wrong.push('主机号为“' + (instance.hostNumber || '未知') + '”');
  if (instance.gpuCount !== c.gpuCount) wrong.push('卡数为 ' + (instance.gpuCount ?? '无法识别'));
  if (instance.id === c.sourceId) wrong.push('是源实例');
  return '在列表中' + (wrong.join('、') || '与任务不符') + '，任务要求 ' + (target?.region || c.regions.join('、')) + ' · ' + (target?.model || '本次提交型号待确认') + ' × ' + c.gpuCount;
}
// 基线与对账使用官方表格列中的实例 ID。
const isNew = (instance, baseline) => !!instance.id && !baseline.has(instance.id);
const hasId = (instance, id) => instance?.id === id;
const forModel = (config, gpuModel) => ({ ...config, gpuModel, gpuModels: [gpuModel] });
// 迟到实例可能是此前尝试的其他型号；本次提交则必须在选中的精确型号和地区对账。
const matchesTaskIdentity = (instance, c) => !!instance?.id && c.regions.includes(instance.region)
  && matchesGpu(instance.gpuModel, c) && instance.gpuCount === c.gpuCount && instance.id !== c.sourceId;
// 用户确认未创建而解除的提交，拒绝记录带有当时任务的型号、地区与卡数；换型号重建后仍按当时的身份识别迟到实例。
const rejectionIdentity = r => r?.identity && Array.isArray(r.identity.regions) && Number.isInteger(r.identity.gpuCount) ? r.identity : null;
const matchesRejection = (instance, c, r) => matchesTaskIdentity(instance, c) || (!!rejectionIdentity(r) && matchesTaskIdentity(instance, rejectionIdentity(r)));
function submittedIdentity(t) {
  const host = t.operation?.quote?.host, models = gpuModelsOf(t.config);
  if (models.length > 1 && (!host?.gpuModel || !host.region)) return null;
  return { model: host?.gpuModel || models[0], region: host?.region, number: host?.number };
}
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
const SUBMIT_UNCERTAIN = /超时|网络|连接中断|连接失败|(?:系统|服务|请求|连接)异常|结果\s*(?:待确认|不明|未知|未确认)/;
// 不是 Element 提示组件的新元素，只有出现这些明确的失败说法才算报错，避免把页面其他变化当成拒绝。
const STRONG_FAILURE_TEXT = new RegExp(/已租满|租满|库存已满|主机已满|售罄|库存不足|资源不足|GPU不足|余额不足|无法创建|创建失败|开机失败|请更换主机/.source + '|' + STOCK_CHANGED_TEXT.source);
// AutoDL 下单前的架构提示（如“Blackwell架构的GPU（如50系列等）, 该架构的GPU需使用CUDA12.8及以上版本的CUDA”）。
// 这类问题换主机也解决不了，识别后停止任务并说明，不反复点击。
const SUBMIT_PROGRESS = /(?:正在|等待).{0,15}(?:处理|创建|提交|开机|克隆|(?:拷贝|复制)数据盘)|(?:处理|创建|提交|开机|克隆)中|(?:已|正在)排队|已(?:受理|提交|创建|克隆)|(?:创建|克隆)成功/;
const ARCH_DIALOG = /架构的\s*GPU[\s\S]{0,60}需使用\s*CUDA\s*\d/;
// 平台拒绝后原表单只差这一项时（加载遮罩没有盖住提交按钮），可等遮罩消失后按同样条件重新核实。
const PAGE_LOADING = '页面仍在加载（遮罩未盖住提交按钮）';
// 提交前装好本次观察器；实际按钮点击事件到达时才记提示基线，避免把最终核验期间出现的提示算作点击结果。
// 不依赖某一种提示组件：任何新出现的浮层、表单校验错误或气泡确认框都会被读到并写入诊断。只读页面，不点击任何弹窗按钮。
function clickSignals([mode, pattern, strongPattern, progressPattern, uncertainPattern, archPattern, attemptId, pinnedButton, url, documentAt]) {
  const failure = new RegExp(pattern.source, pattern.flags), strong = new RegExp(strongPattern.source, strongPattern.flags);
  const progress = new RegExp(progressPattern.source, progressPattern.flags), uncertain = new RegExp(uncertainPattern.source, uncertainPattern.flags);
  const arch = new RegExp(archPattern.source, archPattern.flags);
  const visible = el => el.isConnected && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const clean = s => (s || '').trim().replace(/\s+/g, ' ').slice(0, 200);
  const text = el => clean((el.querySelector('.el-notification__content, .el-message__content, .el-message-box__message, .el-popconfirm__main, .el-dialog__body, .el-drawer__body') || el).innerText);
  const nodes = selector => [...document.querySelectorAll(selector)].filter(visible);
  const alertSelector = '.el-message, .el-notification, [role="alert"]';
  // Element UI 与 Element Plus 的弹窗、抽屉、气泡确认框；同一弹窗的外层与内层只算一次。
  const dialogSelector = '.el-message-box__wrapper, .el-dialog__wrapper, .el-drawer__wrapper, .el-overlay-message-box, .el-message-box, .el-overlay-dialog, .el-dialog, .el-drawer, .el-popconfirm, [role="dialog"], [role="alertdialog"]';
  const errorSelector = '.el-form-item__error', noticeSelector = [alertSelector, dialogSelector, errorSelector].join(', ');
  const submitButtons = () => nodes('button, [role="button"], input[type="submit"]')
    .filter(el => clean(el.getAttribute('aria-label') || (el.matches('input') ? el.value : el.innerText)) === '创建并开机');
  // pageMaskOnly：按钮本身没有加载标记，加载遮罩都在页面别处，既不在按钮上、不包含按钮，也没有盖住按钮（例如只盖住主机列表）。全屏遮罩一律算盖住。
  const covers = (el, button) => { if (el.classList.contains('is-fullscreen')) return true;
    const a = el.getBoundingClientRect(), b = button.getBoundingClientRect();
    return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom; };
  const buttonState = button => {
    const own = button.getAttribute('aria-busy') === 'true' || button.classList.contains('is-loading') || !!button.querySelector('.el-icon-loading, .is-loading');
    const masks = nodes('.el-loading-mask, [aria-busy="true"]');
    return { disabled: button.matches(':disabled, .is-disabled') || !!button.closest('[aria-disabled="true"]'), loading: own || masks.length > 0,
      pageMaskOnly: !own && masks.length > 0 && masks.every(el => !button.contains(el) && !el.contains(button) && !covers(el, button)) };
  };
  const conclusive = message => !progress.test(message) && !uncertain.test(message);
  const failed = message => failure.test(message) && conclusive(message);
  const rejectsForm = message => failed(message) || /^请选择主机[。！!\s]*$/.test(message);
  const outsideTable = el => !el.closest('tr, [role="row"]');
  // 其他组件实现的浮层：位置为 fixed/absolute（或在这样的容器内）且含明确失败说法。
  const floating = el => { for (let n = el, i = 0; n && n !== document.body && i < 6; n = n.parentElement, i++) if (/fixed|absolute/.test(getComputedStyle(n).position)) return true; return false; };
  const readNotices = attempt => {
    if (!attempt?.clicked) return { toasts: [], dialogs: [], others: [], processing: false, uncertain: false, unrecognized: false };
    const fresh = list => list.filter(el => text(el) && attempt.seen.get(el) !== text(el));
    const added = fresh([...attempt.added].filter(visible)).filter(el => clean(el.innerText).length >= 2);
    const roots = added.filter(el => !added.some(other => other !== el && other.contains(el)));
    const shownAlerts = nodes(alertSelector), shownDialogs = nodes(dialogSelector), shownErrors = nodes(errorSelector);
    const newAlerts = fresh(shownAlerts).filter(outsideTable), newErrors = fresh(shownErrors).filter(outsideTable);
    const knownNodes = [...shownAlerts, ...shownDialogs, ...shownErrors];
    const newDialogs = fresh(shownDialogs).filter(outsideTable).filter((el, i, list) => !list.some(other => other !== el && other.contains(el)));
    const newFloating = roots.filter(el => outsideTable(el) && floating(el) && !knownNodes.some(k => k.contains(el) || el.contains(k)));
    const strongNew = newFloating.filter(el => strong.test(clean(el.innerText)) && conclusive(clean(el.innerText)));
    const signals = [...newAlerts, ...newDialogs, ...newErrors, ...newFloating].map(text);
    const dialogs = newDialogs.map(text);
    const others = [...newAlerts.filter(el => !failed(text(el))).map(el => String(el.className || el.tagName) + '：' + text(el)),
      ...newErrors.filter(el => !rejectsForm(text(el))).map(text),
      ...newFloating.filter(el => !strongNew.includes(el)).map(el => String(el.className || el.tagName).slice(0, 60) + '：' + clean(el.innerText).slice(0, 60))].slice(0, 4);
    // 冲突信号即使在两次轮询之间消失，也不能恢复自动提交。
    attempt.processing ||= signals.some(message => progress.test(message));
    attempt.uncertain ||= signals.some(message => uncertain.test(message));
    attempt.unrecognized ||= others.length > 0 || dialogs.some(message => !conclusive(message) || !(arch.test(message) || strong.test(message)));
    return { toasts: [...newAlerts.map(text).filter(failed), ...newErrors.map(text).filter(rejectsForm), ...strongNew.map(el => clean(el.innerText))],
      dialogs, others, processing: attempt.processing, uncertain: attempt.uncertain, unrecognized: attempt.unrecognized };
  };
  if (mode === 'mark' || mode === 'clear') {
    window.__autodlClickAttempt?.dispose();
    delete window.__autodlClickAttempt;
    if (mode === 'clear') return null;
    const attempt = { id: attemptId, seen: new WeakMap(), added: new Set(), clicked: false, processing: false, uncertain: false, unrecognized: false };
    let observer;
    const onClick = event => {
      if (!event.isTrusted || !attempt.button || !event.composedPath().includes(attempt.button)) return;
      const buttons = submitButtons();
      if (buttons.length !== 1 || buttons[0] !== attempt.button) return;
      window.removeEventListener('click', onClick, true);
      nodes(noticeSelector).forEach(el => attempt.seen.set(el, text(el)));
      attempt.clicked = true;
      observer = new MutationObserver(records => {
        let relevant = false;
        for (const r of records) {
          const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
          if (el?.closest(noticeSelector) || (r.type === 'attributes' && (el?.querySelector(noticeSelector) || attempt.added.has(el)))) relevant = true;
          for (const n of r.addedNodes) if (n.nodeType === 1) {
            if (attempt.added.size >= 300) for (const old of attempt.added) if (!old.isConnected) attempt.added.delete(old);
            if (attempt.added.size < 300) attempt.added.add(n);
            relevant ||= !!n.closest(noticeSelector) || !!n.querySelector(noticeSelector) || (visible(n) && floating(n));
          }
        }
        if (relevant) readNotices(attempt);
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ['class', 'style', 'hidden', 'aria-hidden'] });
    };
    attempt.dispose = () => { window.removeEventListener('click', onClick, true); observer?.disconnect(); };
    window.__autodlClickAttempt = attempt;
    window.addEventListener('click', onClick, true);
    return null;
  }
  const attempt = window.__autodlClickAttempt;
  const buttons = submitButtons(), button = buttons.length === 1 ? buttons[0] : null;
  if (mode === 'bind') {
    if (!attempt || attempt.id !== attemptId || attempt.clicked || !button || button !== pinnedButton
      || location.href !== url || performance.timeOrigin !== documentAt) return false;
    const { disabled, loading } = buttonState(button);
    if (disabled || loading) return false;
    attempt.button = button;
    return true;
  }
  return { ...readNotices(attempt),
    button: button && button === attempt?.button ? buttonState(button) : null,
    path: location.pathname, url: location.href, documentAt: performance.timeOrigin, attemptId: attempt?.clicked ? attempt.id : null };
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
  const models = gpuModelsOf(config), multi = models.length > 1;
  const shown = regions.length > 8 ? [...regions.slice(0, 7), regions.at(-1)] : regions;
  const where = shown.map(r => r.region + (multi && r.model ? ' / ' + r.model : '') + (r.incompatible ? '（与源环境 CUDA 不兼容，已跳过）' : r.missing ? '（没有此型号，已跳过）' : r.unverifiedCount ? '（卡数选项不可用，库存未核实）' : r.unavailable ? '（' + r.unavailable + '当前不可选，已跳过）' : r.found ? '（读到第 ' + r.pages + ' 页命中）' : r.reset ? '（翻页途中列表回到前页，已读 ' + r.pages + ' 页）' : r.limit ? '（读到 ' + r.pages + ' 页仍未到末页）' : r.stalled ? '（翻页停滞，已读 ' + r.pages + ' 页）'
    : r.exhausted ? '（' + r.pages + ' 页，已到末页）' : '（仅读第 1 页）')).join('、');
  const s = ms => (ms / 1000).toFixed(1);
  const head = (firstPageOnly ? '首页快速检查' : '完整翻页检查') + '：' + models.join(' / ') + ' × ' + config.gpuCount + '，' + where + (regions.length > shown.length ? ' 等 ' + regions.length + ' 个组合' : '')
    + '，共读取 ' + hosts.length + ' 台主机，用时 ' + s(timing.totalMs) + ' 秒（打开页面 ' + s(timing.openMs) + '、筛选 ' + s(timing.filterMs) + '、读列表 ' + s(timing.scanMs) + '）';
  if (found) return head + '；找到合格候选，停止扫描并立即核验配置报价';
  if (regions.length && regions.every(r => r.unavailable || r.missing)) return head + '；所选地区的地区、型号或卡数选项当前都不可选，下一轮继续检查';
  if (regions.some(r => r.reset)) return head + '；翻页途中列表回到前面的页（页面自动刷新），本轮未读完列表，下轮重新检查';
  if (regions.some(r => r.limit)) return head + '；列表页数较多，本轮达到读取上限仍未到末页，下轮重新检查';
  if (regions.some(r => r.stalled)) return head + '；翻页后内容没有变化，本轮未读完列表，下轮重新检查';
  if (regions.every(r => r.exhausted)) return head + '；所选地区列表均已读到末页，未找到符合条件的主机';
  const seconds = pageFullSeconds(config);
  return head + '；已读页面未找到符合条件的主机，后续页面' + (seconds ? '约每 ' + seconds + ' 秒' : '定期') + '完整翻页检查一次';
}
function modelOptions(rows, model) {
  const keys = new Set((Array.isArray(model) ? model : model ? [model] : []).map(gpuKey));
  return rows.flatMap(row => {
    if (ALL_OPTION.test(row.name)) return [{ ...row, kind: 'all' }];
    const stock = parseGpuStockLabel(row.name);
    const name = stock?.gpuModel || row.name, target = keys.has(gpuKey(name));
    if (!stock && !target && !isGpuModelLabel(name)) return [];
    return [{ ...row, kind: 'model', model: name, target, available: stock?.available ?? null }];
  });
}
// 菜单里只有一个型号且就是目标时（如 A800 专区只有 A800-80GB），页面会把“全部”和这个型号联动勾选/取消，
// 勾着“全部”与只勾目标的筛选结果相同，不必（也无法）取消“全部”。有其他型号时“全部”仍须取消。
const onlyTargetModel = options => {
  const models = options.filter(option => option.kind === 'model');
  return models.length === 1 && models[0].target === true;
};
// 最终集合：恰好一个目标型号且确认勾选，其他型号全部确认未勾选；“全部”确认未勾选，或菜单只有目标型号时确认勾选也可；状态未知不算通过。
const exactModelFilter = options => {
  if (options.filter(option => option.target).length !== 1) return false;
  const single = onlyTargetModel(options);
  return options.every(option => option.target ? option.checked === true
    : option.kind === 'all' && single ? option.checked === true || option.checked === false
    : option.checked === false);
};
function describeModelFilter(options) {
  const list = filter => options.filter(filter).map(option => '“' + option.name + '”');
  const checked = list(option => option.checked === true), unknown = list(option => option.checked === null);
  return [checked.length ? '当前勾选 ' + checked.slice(0, 8).join('、') : '当前没有勾选项',
    unknown.length ? '状态无法确认 ' + unknown.slice(0, 8).join('、') : '',
    options.some(option => option.target) ? '' : '未找到目标型号'].filter(Boolean).join('；');
}
// 提交：页面提交在可见 DOM 上核对后点击；符合接口下单范围（apiOrderApplies）的任务改用网站新建页、克隆页自己的下单接口，只发一次（见 apiPrepare、apiSubmit）。
// 不调用实例管理接口（开关机、释放等）。扫描可选快速扫描，只读主机列表接口。
// 快速扫描（接口）：快速轮次按空闲 GPU 从多到少读第一页（100 台），只要 1 次请求；完整轮次按默认顺序读完全部主机。
// 2026-12-01 真实运行：服务器的空闲排序不是严格从多到少，所以快速轮次不据此判断其余主机，也不记作完整检查，
// 由定期的完整检查兜底；主机不超过 100 台时第一页就是全部，算完整检查。
// 快速扫描只用接口（2026-12-27 用户要求）：读不出时这一轮不扫描，按出错退避后下一轮再用接口读，不改读页面（要读页面就选「只读页面」）。
// 完整轮次读到的台数少于接口报的总数（翻页途中列表有变动）或读到请求上限时，照常用读到的主机，只是不记作完整检查。
const API_PAGE_SIZE = 100, API_MAX_REQUESTS = 20, API_GAP_MS = 300, REGION_LIST_MAX_AGE = 10 * 60000;
// 新建页预热（见 prewarm）：被打断或出错后 10 分钟内不再预热，免得每轮都花约 13 秒重开；别的任务的预热页面 2 分钟没人来看才接手。
const WARM_PAUSE_MS = 10 * 60000, WARM_OWNER_MS = 2 * 60000;
// 接口下单：候选必须来自本任务 20 秒内的快速扫描；实例列表每页 100 条、最多读 30 页（服务器可能把每页条数调小）；下单请求最多等 30 秒；官方镜像菜单缓存 10 分钟。
const ORDER_SCAN_MAX_AGE = 20000, INSTANCE_PAGE_SIZE = 100, INSTANCE_MAX_PAGES = 30, ORDER_TIMEOUT_MS = 30000, IMAGE_TREE_MAX_AGE = 10 * 60000;
// 读完全部主机时另写卡数（各主机 GPU 数之和），可与 AutoDL 型号菜单括号里的总卡数对照：菜单数的是卡，不是主机。
// 快速轮次一批就读完全部主机（不超过 100 台）时写明；没找到候选时这一轮记作完整检查，所以不会再单独出现完整检查。
// shortfall：完整轮次没读全时写明读到多少台（见 apiProbe），这时不写卡数，免得和型号菜单的总卡数对不上。
function apiScanSummary({ config, hosts, combos, found, partial, quick = false, shortfall = '', requests, ms, openMs = 0, pageMs = 0, sourceNote = null }) {
  const models = gpuModelsOf(config), where = combos.map(row => row.region + (models.length > 1 ? ' / ' + row.model : '')
    + (row.incompatible ? '（与源环境 CUDA 不兼容，已跳过）' : '（' + row.count + ' 台主机' + (!partial && !shortfall && Number.isFinite(row.cards) ? '，' + row.cards + ' 张卡' : '') + '）')).join('、');
  // 找到候选的一轮不记作完整检查（引擎只在 complete 时更新完整检查时间），所以这时不写“记作完整检查”。
  const label = partial ? '快速检查（接口，按空闲排序读前 ' + hosts.length + ' 台）'
    : quick ? '快速检查（接口）已读到全部主机' + (found ? '' : '，记作完整检查') : '完整检查（接口' + (shortfall ? '，' + shortfall : '') + '）';
  // 迁移克隆的克隆页地址过期后要重新打开克隆页读取源实例（复制数据盘时每分钟先用实例列表接口核对源实例，核对不上才重新打开），刚启动时要先打开新建页，这些时间单独写出。
  const sec = value => (value / 1000).toFixed(1);
  const opened = sourceNote?.problem ? '（实例列表接口核对源实例没对上：' + sourceNote.problem + '；另用 ' + sec(openMs) + ' 秒重新打开克隆页读取源实例）'
    : openMs < 100 ? '' : sourceNote?.checked ? '（另用 ' + sec(openMs) + ' 秒用实例列表接口核对源实例数据盘）' : '（另用 ' + sec(openMs) + ' 秒打开克隆页读取源实例）';
  const head = label + '：' + models.join(' / ') + ' × ' + config.gpuCount + '，' + where
    + '，共读取 ' + hosts.length + ' 台主机，' + requests + ' 次请求，用时 ' + (ms / 1000).toFixed(1) + ' 秒' + opened
    + (pageMs >= 100 ? '（另用 ' + (pageMs / 1000).toFixed(1) + ' 秒打开 AutoDL 新建页）' : '');
  if (found) return head + '；找到合格候选，立即核验配置报价';
  if (partial) return head + '；未找到符合条件的主机，其余主机在完整检查时读取';
  if (shortfall) return head + '；读到的主机里没有符合条件的，下一轮重新读取';
  return head + '；所选地区的主机均已读取，未找到符合条件的主机';
}
// 快速扫描试读的三个步骤。接口与页面各读一遍完整列表；单台主机地址只打开页面并读表格，不点击。
const TRIAL_PAGE_SIZE = 100, TRIAL_MAX_REQUESTS = 40;
async function trialApiList(call, { signs, model, gpuCount, region }) {
  if (!signs.length) return { ok: false, error: '接口返回的地区列表里没有“' + region + '”' };
  const first = await call(MACHINE_LIST, 'POST', machineQuery({ signs, model, gpuCount, pageSize: 10 }));
  if (!first.ok) return { ok: false, error: apiFailure(first), firstMs: first.ms };
  const small = machinePage(first.data);
  const wide = await call(MACHINE_LIST, 'POST', machineQuery({ signs, model, gpuCount, pageSize: TRIAL_PAGE_SIZE }));
  const big = wide.ok ? machinePage(wide.data) : null, total = small.total ?? big?.total ?? null;
  // 总数超过 10 才能判断服务器是否接受更大的每页条数。
  const honored = !big || total === null || total <= 10 ? null : big.list.length > 10;
  const size = honored ? TRIAL_PAGE_SIZE : 10, rows = [...(honored ? big.list : small.list)];
  let requests = 2, ms = first.ms + (wide.ms || 0), error = '';
  for (let page = 2; total !== null && rows.length < total && requests < TRIAL_MAX_REQUESTS; page++) {
    const next = await call(MACHINE_LIST, 'POST', machineQuery({ signs, model, gpuCount, pageIndex: page, pageSize: size }));
    requests++; ms += next.ms || 0;
    if (!next.ok) { error = apiFailure(next); break; }
    const list = machinePage(next.data).list;
    if (!list.length) break;
    rows.push(...list);
  }
  const hosts = [...new Map(rows.filter(row => row?.machine_id).map(row => [row.machine_id, hostFromMachine(row, region)])).values()];
  return { ok: !error, error, total, count: hosts.length, requests, ms, firstMs: first.ms,
    pageSize: { requested: TRIAL_PAGE_SIZE, returned: big ? big.list.length : null, honored, error: apiFailure(wide) }, hosts };
}
async function trialDomList(view, { region, model, gpuCount }) {
  const started = Date.now();
  try {
    await view.radio('按量计费');
    await view.radio(region);
    await view.selectModel(model, 'create');
    await view.radio(String(gpuCount));
    const filtered = Date.now(), scan = await view.scanHosts(region, { model });
    return { ok: true, filterMs: filtered - started, ms: Date.now() - filtered, pages: scan.pages, exhausted: scan.exhausted,
      stalled: scan.stalled, count: scan.hosts.length, hosts: scan.hosts };
  } catch (error) {
    if (SESSION_ERRORS.includes(error.code)) throw error;
    return { ok: false, ms: Date.now() - started, error: error instanceof AppError ? error.message : '页面读取失败：' + redact(messageOf(error)).slice(0, 160) };
  }
}
async function trialRoute(view, host, gpuCount) {
  if (!host.sign || !host.id) return { ok: false, error: '接口主机缺少地区代码或主机 ID' };
  const started = Date.now(), path = `/create/${encodeURIComponent(host.sign)}/${encodeURIComponent(host.id)}/${gpuCount}/payg`;
  try {
    await view.goto(BASE + path);
    const rows = await view.readHosts(host.region, host.gpuModel);
    return { ok: true, ms: Date.now() - started, number: host.number, fallback: !!host.fallback, rows: rows.length,
      sameHost: rows.length === 1 && rows[0].id === host.id, numbers: rows.slice(0, 5).map(row => row.number) };
  } catch (error) {
    if (SESSION_ERRORS.includes(error.code)) throw error;
    return { ok: false, ms: Date.now() - started, number: host.number, error: error instanceof AppError ? error.message : '打开地址失败：' + redact(messageOf(error)).slice(0, 160) };
  }
}
function trialVerdict(report) {
  const combos = report.combos, read = combos.filter(combo => combo.api.ok), sizes = read.map(combo => combo.api.pageSize.honored);
  const compared = combos.filter(combo => combo.compare);
  return { api: read.length > 0, apiAll: read.length === combos.length,
    pageSize: sizes.includes(true) ? 'honored' : sizes.includes(false) ? 'capped' : 'unknown',
    sameHosts: compared.length > 0 && compared.every(combo => !combo.compare.onlyApi.length && !combo.compare.onlyDom.length),
    sameFields: compared.length > 0 && compared.every(combo => !combo.compare.diffs.length),
    route: report.route?.sameHost === true };
}
export class AutoDLBrowserAdapter {
  constructor(runtimeDir) {
    this.runtimeDir = path.resolve(runtimeDir);
    this.profileDir = path.join(this.runtimeDir, 'browser-profile');
    this.context = null; this.page = null; this.sessionPage = null; this.prepared = null; this.probed = null;
    this.sessionInteractionPage = null;
    this.previouslyReady = false; this.sessionListWaitMs = 5000; this.checkboxTimeoutMs = 5000;
    // 点击“创建并开机”后的观察时长；按钮仍在加载时最多等到 clickLoadingMs。测试中可缩短。
    this.clickOutcomeMs = 15000; this.clickLoadingMs = 65000; this.clickPollMs = 100; this.rejectGraceMs = 1500; this.rejectRecheckMs = 4000;
    // 接口下单：下单请求的等待上限；成功后查实例是否存在的次数和间隔（只用于日志）。测试中可缩短。
    this.orderTimeoutMs = ORDER_TIMEOUT_MS; this.orderExistTries = 3; this.orderExistGapMs = 1000;
    // 平台拒绝后核对期间，原表单只差加载遮罩（未盖住提交按钮）时最多再等的总时长。
    this.rejectSettleMs = 10000;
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
    if (state === 'ready' || state === 'instance_list_unavailable') this.previouslyReady = true;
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
    const page = this.context.pages().find(p => !p.isClosed() && p !== this.imageTab && p !== this.catalogTab && p !== this.priceTab && p !== this.apiTrialTab) || await this.context.newPage();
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
    const target = (INTERACTIVE_SESSION.has(this.session.state) || this.session.state === 'instance_list_unavailable') && isAutoDLPage(interaction) ? interaction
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
  async waitForSessionSnapshot(page, httpStatus = 200, snapshot) {
    const deadline = Date.now() + this.sessionListWaitMs;
    for (;;) {
      if (!snapshot) {
        try { snapshot = await readSessionSnapshot(page); }
        catch (error) {
          // 路由跳转可能刚好销毁执行上下文。仅在本次等待窗口内重新读取。
          if (page.isClosed() || Date.now() >= deadline || !isNavigating(error)) throw error;
        }
      }
      if (snapshot) {
        const state = classifySessionSnapshot(snapshot, { previouslyReady: this.previouslyReady });
        if (state !== 'unknown' || snapshot.listUnavailable || httpStatus >= 400
          || hasSubAccountSession(snapshot) || Date.now() >= deadline) return { snapshot, state };
      }
      await sleep(Math.min(100, Math.max(0, deadline - Date.now())));
      snapshot = null;
    }
  }
  async navigateForSessionCheck(tab, url) {
    const response = await tab.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    const status = response?.status() ?? 200;
    await tab.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
    return { ...await this.waitForSessionSnapshot(tab, status), status };
  }
  async checkLogin() {
    if (!this.context || !this.page || this.page.isClosed()) {
      if (this.session.state !== 'not_open') this.setSession('closed');
      return { message: this.session.message, session: this.sessionStatus() };
    }
    const context = this.context;
    this.setSession('checking');
    try {
      let tab = this.sessionPage;
      const pages = new Set([this.page, tab, this.sessionInteractionPage, ...context.pages()]);
      const observations = [];
      for (const candidate of pages) {
        if (!isAutoDLPage(candidate) || [this.catalogTab, this.priceTab, this.imageTab].includes(candidate)) continue;
        let snapshot;
        try { snapshot = await readSessionSnapshot(candidate); }
        catch (error) {
          if (candidate.isClosed()) continue;
          if (!isNavigating(error)) throw error;
          // 用户刚提交登录时，先等待原标签页完成跳转。
          try { ({ snapshot } = await this.waitForSessionSnapshot(candidate)); }
          catch (error) { if (candidate.isClosed()) continue; throw error; }
        }
        const state = classifySessionSnapshot(snapshot, { previouslyReady: this.previouslyReady });
        observations.push({ candidate, snapshot, state });
        if (state === 'human_required') break;
      }
      // 旧核验页中的表格可能来自上一次登录。新打开或正在跳转的子账号页则值得重新核验。
      const mayBeSignedIn = observations.some(({ candidate, snapshot, state }) =>
        !INTERACTIVE_SESSION.has(state) && (isSubAccountHomeUrl(new URL(snapshot.url)) || (candidate !== tab && state === 'ready')));
      const interaction = observations.find(({ state }) => state === 'human_required')
        || (!mayBeSignedIn && observations.find(({ state }) => INTERACTIVE_SESSION.has(state)));
      if (interaction) {
        this.sessionInteractionPage = interaction.candidate;
        this.setSession(interaction.state, { checked: true, imageVerificationFailed: interaction.snapshot.imageVerificationFailed });
        await interaction.candidate.bringToFront();
      } else {
        this.sessionInteractionPage = null;
        // 已登录的标签页可以表明另一个登录表单过时了。把它留在原处，仅刷新可复用的独立核验页。
        const oldTab = observations.find(({ candidate }) => candidate === tab);
        const oldUrl = oldTab && new URL(oldTab.snapshot.url);
        const reusableCheck = oldUrl && (isInstanceListUrl(oldUrl) || isSubAccountHomeUrl(oldUrl)) && !INTERACTIVE_SESSION.has(oldTab.state);
        if (tab === this.page || !reusableCheck) {
          tab = await context.newPage();
          this.sessionPage = tab;
          tab.on('close', () => { if (this.sessionPage === tab) this.sessionPage = null; });
        }
        let accountPage = observations.find(({ candidate, snapshot }) => candidate !== tab && hasSubAccountSession(snapshot))?.candidate;
        let { snapshot, state, status } = await this.navigateForSessionCheck(tab, LIST);
        if (!INTERACTIVE_SESSION.has(state)) {
          const official = new URL(snapshot.url).origin === BASE;
          const missingOrDenied = status === 403 || status === 404;
          if (status >= 400 && !missingOrDenied) state = 'error';
          else if (state !== 'ready' || missingOrDenied) {
            if (status < 400 && hasSubAccountSession(snapshot)) accountPage = tab;
            state = official && accountPage ? 'instance_list_unavailable' : 'unknown';
            if (official && !accountPage && (missingOrDenied || snapshot.listUnavailable)) {
              // 子账号可能停留在无权打开的实例页。仅在核验页只读确认账号信息。
              const account = await this.navigateForSessionCheck(tab, SUB_ACCOUNT_HOME);
              if (INTERACTIVE_SESSION.has(account.state)) {
                ({ state, snapshot } = account);
              } else if (account.status < 400 && hasSubAccountSession(account.snapshot)) {
                accountPage = tab;
                state = 'instance_list_unavailable';
              }
            }
          }
        }
        this.setSession(state, { checked: true, imageVerificationFailed: snapshot.imageVerificationFailed });
        if (INTERACTIVE_SESSION.has(state)) {
          this.sessionInteractionPage = tab;
          await tab.bringToFront();
        } else if (state === 'instance_list_unavailable') {
          this.sessionInteractionPage = accountPage || tab;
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
  async checkPage({ expectInstanceList = false, httpStatus = 200, resourceForm = false, snapshot = null } = {}) {
    snapshot ??= await readSessionSnapshot(this.page);
    let state = classifySessionSnapshot(snapshot, { previouslyReady: this.previouslyReady });
    if (expectInstanceList && state === 'unknown') {
      ({ snapshot, state } = await this.waitForSessionSnapshot(this.page, httpStatus, snapshot));
    }
    if (INTERACTIVE_SESSION.has(state)) {
      this.sessionInteractionPage = this.page;
      this.setSession(state, { checked: true, imageVerificationFailed: snapshot.imageVerificationFailed });
      fail(state === 'human_required' ? 'HUMAN_REQUIRED' : 'LOGIN_REQUIRED', this.session.message);
    }
    if (resourceForm && snapshot.listUnavailable) fail('RESOURCE_FORM_DENIED', 'AutoDL 资源表单不可访问或权限不足，未提交');
    if (resourceForm && snapshot.loading) fail('LOADING', 'AutoDL 资源列表仍在加载，未提交', LIMITED_RETRY);
    if (state === 'ready' && httpStatus < 400) {
      this.setSession('ready', { checked: true });
      return;
    }
    const url = new URL(snapshot.url);
    if (expectInstanceList || isInstanceListUrl(url)) {
      if (isInstanceListUrl(url) && !snapshot.listUnavailable && httpStatus < 400)
        fail('LIST_LOADING', '实例列表尚无可核实的内容或空态，稍后重新读取，不会以空基线提交', { retryable: true });
      const knownAccount = hasSubAccountSession(snapshot) || this.session.state === 'instance_list_unavailable';
      this.setSession(knownAccount ? 'instance_list_unavailable' : 'unknown', { checked: true });
      fail('INSTANCE_LIST_UNAVAILABLE', knownAccount ? this.session.message
        : '无法读取 AutoDL 普通容器实例列表。请在专用浏览器确认可以打开「容器实例」，然后重新检查登录状态', { status: 409 });
    }
    if (this.session.state === 'instance_list_unavailable') fail('INSTANCE_LIST_UNAVAILABLE', this.session.message, { status: 409 });
    if (url.origin !== BASE || this.session.state !== 'ready') {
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
    try {
      const response = await p.goto(url, { waitUntil: 'domcontentloaded' });
      await this.settle();
      await this.checkPage({ expectInstanceList: isInstanceListUrl(new URL(url)), httpStatus: response?.status() });
    }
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
    const labels = this.page.locator('label[role="radio"]:visible');
    return labels.filter({ hasText: new RegExp(`^\\s*${escaped(name)}\\s*$`) })
      .or(labels.filter({ hasText: new RegExp(`^\\s*${escaped(name)}\\s+\\S.{0,15}$`), has: this.page.locator('.region-tag') }));
  }
  async radio(name) {
    const label = this.radioLabel(name);
    const count = await label.count();
    if (count !== 1) fail('DOM_CHANGED', '无法唯一定位选项“' + name + '”，请检查 AutoDL 页面是否更新', { optionMissing: count === 0 });
    const text = await label.evaluate(el => { const copy = el.cloneNode(true); copy.querySelectorAll('.region-tag').forEach(tag => tag.remove()); return copy.textContent.replace(/\s+/g, ' ').trim(); });
    if (text !== String(name).trim()) fail('DOM_CHANGED', `选项“${name}”在页面上显示为“${text.slice(0, 30)}”，与要求不完全一致，未点击`);
    const input = label.locator('input[type="radio"]');
    if (await input.count() !== 1) fail('DOM_CHANGED', `AutoDL 选项“${name}”的单选控件无法核实，未点击`);
    if (!(await input.isEnabled())) fail('OPTION_DISABLED', `AutoDL 选项“${name}”不可用`);
    // 已选中时页面没有变化，不必再等待列表重新加载。
    if (await input.isChecked()) return false;
    await label.click();
    await this.settle();
    if (!(await input.evaluateAll(isSingleCheckedRadio))) fail('OPTION_NOT_SELECTED', `未能选中“${name}”`);
    return true;
  }
  async shouldRecheckGpuCount(count, error) {
    if (error.optionMissing || ['OPTION_DISABLED', 'OPTION_NOT_SELECTED'].includes(error.code)) return true;
    if (error instanceof AppError) return false;
    // 已定位的选项也可能在 Playwright 等待时消失或变灰；其余控件错误保留原诊断。
    try {
      return await this.radioLabel(String(count)).evaluateAll(labels => labels.length === 0
        || (labels.length === 1 && labels[0].querySelectorAll('input[type="radio"]').length === 1
          && labels[0].querySelector('input[type="radio"]').matches(':disabled')));
    } catch { return false; }
  }
  gpuCountControl(radios, count) {
    const options = radios.filter(option => option.name === String(count));
    if (!options.length) return 'missing';
    if (options.length !== 1 || options[0].invalid) return 'invalid';
    return options[0].disabled ? 'disabled' : options[0].selected ? 'selected' : 'unchecked';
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
      const snapshot = await readSessionSnapshot(this.page);
      if (classifySessionSnapshot(snapshot) !== 'ready' || !snapshot.instanceListEmpty)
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
      if (turn || !settled) { await this.settle(); await this.checkPage({ expectInstanceList: true }); }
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
      await this.settle(); await this.checkPage({ expectInstanceList: true });
    }
    fail('PAGE_LIMIT', '实例分页超过100页，请缩小账号中的实例规模后检查');
  }
  // 克隆入口：对源实例只做“更多 → 克隆实例 → 继续”三次点击，打开 AutoDL 的克隆页，不改动源实例。
  // 克隆页地址在内存中保留约10分钟，期间直接打开，不再反复展开源实例的菜单；地址或页面不符时重新走一遍菜单。
  async openClone(t) {
    const c = t.config, key = cloneCacheKey(t), cached = this.freshCloneCache(t);
    if (cached) {
      try { await this.goto(cached.url); return { ...cached.info, ...this.readClonePage(c) }; }
      catch (error) { if (!CLONE_CACHE_ERRORS.includes(error.code)) throw error; }
    }
    this.cloneCache = null;
    const { row, info } = await this.findInstanceRow(c.sourceId, gpuModelsOf(c));
    validateCloneSource(c, info);
    // 点击前再核对这一行仍是源实例，避免列表重排后点到别的实例。
    const [current] = await row.evaluateAll(readInstanceRows);
    const verified = current && parseInstanceRow(current, gpuModelsOf(c));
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
  // 内存中仍有效的克隆页地址（同任务、同源实例、同数据盘选项、未过期）；没有时返回 null。
  // 复制数据盘时另要源数据盘容量在 1 分钟内核对过（打开克隆页时读到，或快速扫描用实例列表接口核对过，见 cloneSource）。
  freshCloneCache(t) {
    const cached = this.cloneCache, now = Date.now();
    if (cached?.key !== cloneCacheKey(t) || now - cached.at >= this.cloneCacheMs) return null;
    return !wantsDataDisk(t.config) || now - (cached.diskAt ?? cached.at) < Math.min(this.cloneCacheMs, CLONE_DISK_MAX_AGE) ? cached : null;
  }
  // 快速扫描（接口）用的源实例信息：克隆页地址仍在有效期内时直接从地址读取，不打开页面；否则照常走克隆菜单打开克隆页。
  // 复制数据盘、源数据盘容量超过 1 分钟没核对时，用实例列表接口核对（只读，不重开克隆页）：源实例仍已关机、规格和数据盘扩容容量都没变，就接着用这个地址。
  // 核对不上或接口出错时照旧走克隆菜单重新打开克隆页；note 记下这次核对的结果，写进本轮扫描摘要。提交前的准备另行核对源实例。
  async cloneSource(t, note = {}) {
    const c = t.config, cached = this.cloneCache;
    if (cached?.key === cloneCacheKey(t) && Date.now() - cached.at < this.cloneCacheMs) {
      try {
        const info = { ...cached.info, ...cloneUrlInfo(new URL(cached.url), c) };
        if (this.freshCloneCache(t)) return info;
        const problem = await this.apiSourceCheck(t, cached);
        if (!problem) { cached.diskAt = Date.now(); note.checked = true; return info; }
        note.problem = problem;
      } catch (error) { if (!CLONE_CACHE_ERRORS.includes(error.code)) throw error; }
      this.cloneCache = null;
    }
    return this.openClone(t);
  }
  // 用实例列表接口核对克隆页地址对应的源实例（见 sourceRowProblem）。返回问题说明，都对得上时为空字符串。
  async apiSourceCheck(t, cached) {
    const page = this.page;
    if (!page || page.isClosed?.() || !page.url().startsWith(BASE + '/')) return '专用浏览器没有打开 AutoDL 页面';
    let read;
    try { read = await this.apiInstances(page); }
    catch (error) {
      if (error instanceof AppError) throw error;
      return isNavigating(error) ? '请求时页面跳转或刷新' : '请求时页面出错';
    }
    if (read.problem) return read.problem;
    const bytes = wantsDataDisk(t.config) ? Number(new URL(cached.url).searchParams.get('expand_size')) : null;
    return sourceRowProblem(read.raw.get(t.config.sourceId), t.config, cached.info, bytes);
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
  // 读取当前克隆页地址中的源实例、数据盘与源环境 CUDA。
  readClonePage(c) { return cloneUrlInfo(new URL(this.page.url()), c); }
  // 同一个型号可能显示完整库存计数，也可能只显示型号名。
  async modelFilter(model) {
    const rows = await this.page.locator('label.el-checkbox:visible').evaluateAll(readCheckboxes);
    return modelOptions(rows, model);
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
          : (() => { const single = onlyTargetModel(options);
            const extra = options.find(option => !option.target && option.checked !== false && !(single && option.kind === 'all' && option.checked === true));
            return extra ? [extra, false] : null; })();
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
    const raw = await this.page.locator('table tbody tr').evaluateAll(rows => rows
      .filter(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible')
      .map(row => {
        const radio = row.querySelector('input[type="radio"]');
        return { id: radio?.value || '', disabled: radio?.matches(':disabled') || false,
          cells: [...row.cells].map(td => td.innerText.trim()) };
      }).filter(row => row.id && row.cells.length >= 7));
    return raw.map(row => parseHostRow(row, region, expectedModel));
  }
  // 快速扫描的候选按空闲 GPU 从多到少排序后再找：有空卡的主机排在最前，不必在约 170 行的滚动列表里往下找。
  // 只点表头「空闲GPU」的排序按钮（页面自己的排序，和手动点击相同）；按钮找不到或点了没有变成降序时，按原顺序找。
  // 每次都让页面重新取一次列表：已是降序时页面不会重取，先点一次取消排序（Element Plus 再点降序箭头会取消），再点回降序。
  // 沿用预热的新建页时列表可能是几分钟前取的（见 prewarm）。点了取消仍是降序，说明页面没有响应，不当作已重新排序。
  idleHeader() { return this.page.locator('.el-table__header-wrapper th:visible').filter({ hasText: /^\s*空闲GPU\s*$/ }); }
  async idleSortable() { const header = this.idleHeader(); return await header.count() === 1 && await header.locator('.sort-caret.descending').count() === 1; }
  async sortByIdle() {
    const header = this.idleHeader(), caret = header.locator('.sort-caret.descending');
    if (await header.count() !== 1) return false;
    const state = () => header.evaluate(th => th.classList.contains('descending') ? 'desc' : th.classList.contains('ascending') ? 'asc' : '');
    const click = async () => { if (await caret.count() !== 1) return false; await caret.click(); await this.settle(); return true; };
    if (await state() === 'desc' && (!await click() || await state() === 'desc')) return false;
    for (let i = 0; i < 2 && await state() !== 'desc'; i++) if (!await click()) return false;
    return await state() === 'desc';
  }
  // 当前列表之后是否还有内容：可用的下一页按钮，或尚未滚到底的表格。
  async moreHosts() {
    const next = this.page.locator('.el-pagination .btn-next:visible');
    if (await next.count() && await next.isEnabled()) return 'page';
    const scrollable = await this.page.locator('.el-table__body-wrapper').evaluateAll(elements =>
      elements.some(el => el.scrollTop + el.clientHeight < el.scrollHeight - 1));
    return scrollable ? 'scroll' : null;
  }
  // 分页器的当前页码与可见的最大页码；没有唯一的分页器或读不出页码时返回 null，不据此判断。
  async pagerState() {
    try {
      return pagerFromNumbers(await this.page.locator('.el-pagination:visible').evaluateAll(pagers => pagers.length !== 1 ? null
        : [...pagers[0].querySelectorAll('.el-pager li, .el-pager .number')].filter(el => el.getClientRects().length > 0)
          .map(el => ({ text: el.innerText.trim(), active: el.matches('.active, .is-active, [aria-current="page"]') }))));
    } catch { return null; }
  }
  // firstPageOnly 只读当前第一页/首屏；untilId 用于提交前精确找回候选，始终可翻页。
  // skip：暂时不选的主机（最近被平台拒绝），不算命中，继续往后找。
  // 返回 exhausted 表示确实读到列表末尾；stalled 表示本轮没有读完（翻页后内容不变、翻页途中列表回到前页，
  // 或超过本轮翻页上限），不能当作已遍历，下一轮重新检查。
  // model：解析型号用的精确名称（未知系列如摩尔线程需要）；accept：自定义“合格主机”判断，默认按任务配置。
  async scanHosts(region, { config = null, source = null, untilId = null, firstPageOnly = false, skip = () => false, model = '', accept = null } = {}) {
    const hosts = new Map(); let previous = null, stable = 0, pages = 0, waiting = 0, furthest = 0, limit = SCAN_TURNS, rewound = false;
    const eligible = accept || (h => !!config && !candidateReasons(h, config, source).length);
    const expected = config?.gpuModel || model;
    for (let turn = 0; turn < limit; turn++) {
      await this.settle();
      // 切换地区或型号后，列表若仍停在后面的页：先回到第 1 页，避免从中间读起而漏掉前面的页。
      // 回翻后与点下一页一样等内容变化再读。按候选 ID 找回时不回翻：候选通常就在当前页，回翻会推迟提交。
      if (turn === 0 && !rewound && !untilId) {
        rewound = true;
        const start = await this.pagerState();
        const first = start?.page > 1 ? this.page.locator('.el-pagination:visible .el-pager li').filter({ hasText: /^\s*1\s*$/ }) : null;
        if (first && await first.count() === 1) {
          previous = (await this.readHosts(region, expected)).map(h => h.id).join('|');
          await first.click(); waiting = 1; turn = -1; continue;
        }
      }
      const current = await this.readHosts(region, expected); current.forEach(h => hosts.set(h.id, h));
      const signature = current.map(h => h.id).join('|'), changed = signature !== previous;
      if (changed) pages++;
      stable = changed ? 0 : stable + 1; previous = signature;
      const result = extra => ({ hosts: [...hosts.values()], pages, exhausted: false, stalled: false, ...extra });
      const found = untilId ? hosts.has(untilId) : current.some(h => !skip(h) && eligible(h));
      if (found) return result({ found: true });
      // 点击下一页后内容还没变化：继续等待加载，不再次点击，以免跳过一页。
      if (waiting) {
        if (changed) waiting = 0;
        else if (waiting++ < 3) continue;
        else return result({ stalled: true });
      }
      const pager = await this.pagerState();
      if (pager?.page) {
        // 翻页途中列表回到了前面的页（页面自动刷新或筛选被重置）：本轮没读完，不再往回翻，下一轮重新检查。
        if (pager.page < furthest) return result({ stalled: true, reset: true });
        furthest = Math.max(furthest, pager.page);
      }
      // 页数较多时按分页器显示的页数放宽本轮上限（每页最多约 4 次读取），仍有总上限。
      if (pager?.last) limit = Math.max(limit, Math.min(SCAN_TURNS_MAX, pager.last * 4 + 20));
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
    // 达到本轮上限：没有读完，不当作已遍历，也不停止任务；下一轮重新检查。
    return { hosts: [...hosts.values()], pages, exhausted: false, stalled: true, limit: true };
  }
  async collectHosts(region, options = {}) { return (await this.scanHosts(region, options)).hosts; }
  // 扫描与准备都在落盘提交意图之前：页面被关闭、跳转或超时只结束本轮，按有限次数自动重试。
  async probe(t, options = {}) {
    try {
      // 有价格上限的任务读页面：接口价格未含会员折扣，可能把预算内的主机误判为超价。
      if (t.config.scanMethod === 'api' && t.config.pricePolicy === 'official') {
        // 迁移克隆先读源实例（克隆页地址仍有效时不打开页面）。这一步与读页面扫描相同：出错照常报告。
        const opening = Date.now(), sourceNote = {}, source = t.config.mode === 'clone' ? await this.cloneSource(t, sourceNote) : null;
        let fast;
        try { fast = await this.apiProbe(t, { ...options, source, openMs: Date.now() - opening, sourceNote }); }
        catch (error) {
          // 本程序自己的错误（登录失效、没有可用型号等）照常抛出；请求途中页面跳转、刷新等只算本轮没读出。
          if (error instanceof AppError) throw error;
          fast = { reason: isNavigating(error) ? '请求时页面跳转或刷新' : '请求时页面出错' };
        }
        if (fast.observation) {
          // 引擎监测的轮次没找到卡：趁这时预热新建页（见 prewarm），结果写进本轮日志。价格预览等其他调用不预热。
          // 接口下单的任务另外先读好官方镜像菜单（见 orderWarm），找到卡时不必再等这次请求。
          if (options.prewarm && !fast.found) await this.orderWarm(t);
          const warmed = options.prewarm && !fast.found ? await this.prewarm(t) : '';
          return warmed ? { ...fast.observation, summary: fast.observation.summary + '；' + warmed } : fast.observation;
        }
        // 接口说没有登录信息或登录已失效：打开新建页按页面核对登录（登录失效、人工验证照常报给用户），不读页面上的主机。
        if (fast.login) await this.goto(`${BASE}/create`);
        // 快速扫描只用接口：本轮读不出时不改读页面（要读页面就选「只读页面」），引擎按出错退避后下一轮再用接口读。
        fail('API_SCAN_FAILED', '快速扫描本轮没读出主机列表（' + fast.reason + '），不改读页面；下一轮继续用接口读', { retryable: true });
      }
      // 有价格上限的快速扫描任务读页面时按引擎给的页面范围：每轮完整检查的任务也只读首页，定期才翻完全部页。
      return await this.probeRound(t, t.config.scanMethod === 'api' && options.pageScope ? { ...options, scope: options.pageScope } : options);
    } catch (error) { throw browserFault(error, this.page); }
  }
  // 在已登录的专用浏览器页面里调用网站自己的接口（快速扫描与接口下单共用）：相邻两次请求至少间隔 apiGapMs。
  async apiCall(page, path, method = 'GET', body = null, timeoutMs = 0) {
    const wait = (this.apiLastAt || 0) + (this.apiGapMs ?? API_GAP_MS) - Date.now();
    if (wait > 0) await sleep(wait);
    this.apiLastAt = Date.now();
    return page.evaluate(pageApiRequest, { path, method, body, ...(timeoutMs ? { timeoutMs } : {}) });
  }
  // 在已登录的专用浏览器页面里调用网站自己的主机列表接口。返回 { observation }，或 { reason, login }（本轮没读出，不改读页面，见 probe）。
  // 只读主机列表，不点击，不下单；登录 Token 不离开浏览器。
  // 迁移克隆传入 source（克隆页读到的源实例）：克隆页与新建页用同一个主机列表接口和查询，按源地区、源环境 CUDA、数据盘容量筛选并排除源主机。
  async apiProbe(t, { scope = 'full', skip = () => false, source = null, openMs = 0, sourceNote = null } = {}) {
    this.prepared = null; this.probed = null;
    const c = t.config, wanted = gpuModelsOf(c);
    // 与读页面相同：跳过与源环境 CUDA 不兼容的型号（例如源镜像 CUDA 低于 12.8 时的 Blackwell 型号）。
    // 全都不兼容时读源实例那一步已经报错（CUDA_ARCH）；这里再挡一次，不当作接口没读出。
    const incompatible = source ? wanted.filter(model => archCudaProblem(model, source.sourceCuda)) : [];
    const models = wanted.filter(model => !incompatible.includes(model));
    if (!models.length) fail('CUDA_ARCH', '所选型号（' + wanted.join('、') + '）都与源环境 CUDA ' + (source?.sourceCuda || '未知') + ' 不兼容；请改选其他 GPU 型号，或先在源实例中升级环境');
    // login：接口说专用浏览器里没有登录信息或登录已失效（见 probe）。
    const failed = (reason, reply = null) => ({ reason, login: apiLoginProblem(reply) });
    const page = await this.browser();
    // 专用浏览器还没打开 AutoDL 页面（例如刚启动）：先打开新建页（同时核对登录），不读页面上的主机，接着用接口读。
    let pageMs = 0;
    if (!page.url().startsWith(BASE + '/')) { const at = Date.now(); await this.goto(`${BASE}/create`); pageMs = Date.now() - at; }
    const started = Date.now();
    let requests = 0;
    const call = async (path, method = 'GET', body = null) => { requests++; return this.apiCall(page, path, method, body); };
    if (!this.regionCache || Date.now() - this.regionCache.at > REGION_LIST_MAX_AGE) {
      const list = await call(REGION_LIST);
      if (!list.ok) return failed('地区列表：' + apiFailure(list), list);
      this.regionCache = { at: Date.now(), data: list.data };
    }
    const { byRegion, bySign } = regionSignMap(this.regionCache.data, c.regions);
    const missing = c.regions.filter(region => !byRegion.get(region).length);
    // 所选地区不在接口地区列表里：本轮没读出，下一轮重新读地区列表。
    if (missing.length) { this.regionCache = null; return failed('接口地区列表里没有 ' + missing.join('、')); }
    const signs = [...bySign.keys()];
    // sort 为 'idle-desc' 时只读第一页（快速轮次）；否则按默认顺序读完全部主机。
    const read = async sort => {
      const rows = new Map();
      let total = null, ended = false;
      for (let pageIndex = 1; requests < API_MAX_REQUESTS; pageIndex++) {
        const result = await call(MACHINE_LIST, 'POST', machineQuery({ signs, models, gpuCount: c.gpuCount, pageIndex, pageSize: API_PAGE_SIZE, sort }));
        if (!result.ok) return { error: apiFailure(result), reply: result };
        const { list, total: count } = machinePage(result.data);
        total = count ?? total;
        list.filter(row => row?.machine_id).forEach(row => rows.set(row.machine_id, row));
        // 不知道总数时只按空页判断读完：服务器可能把每页条数调小。
        if (!list.length || (total !== null && (rows.size >= total || list.length < API_PAGE_SIZE))) { ended = true; break; }
        if (sort) break;
      }
      return { rows, total, ended };
    };
    const quick = scope === 'first-page', result = await read(quick ? 'idle-desc' : null);
    if (result.error) return failed(result.error, result.reply);
    const all = result.ended && (result.total === null || result.rows.size >= result.total);
    // 完整轮次没读全（翻页途中列表有变动，或读到请求上限）：照常用读到的主机找候选，摘要写明读到多少台，不记作完整检查。
    const shortfall = quick || all ? '' : (result.ended ? '' : '达到单轮请求上限，') + '读到 ' + result.rows.size + (result.total !== null ? ' / ' + result.total : '') + ' 台';
    // 网站更新后字段缺失或改名：读出来全是“无货、价格不符”，不能当作已检查完。本轮不用这些数据。
    const raw = [...result.rows.values()];
    const absent = pick => raw.length > 0 && raw.every(row => { const value = pick(row); return value === undefined || value === null || value === ''; });
    const lost = [['空闲 GPU', row => row.gpu_idle_num], ['实例数', row => row.max_instance_num], ['型号', row => row.gpu_name], ['驱动', row => row.driver_version],
      ['价格', row => Array.isArray(row.machine_sku_info) ? row.machine_sku_info[0]?.current_price : undefined]].filter(([, pick]) => absent(pick)).map(([name]) => name);
    if (!c.regions.includes(MUSA_REGION) && absent(row => row.highest_cuda_version)) lost.push('CUDA');
    if (lost.length) return failed('接口返回的主机缺少' + lost.join('、') + '字段');
    const hosts = raw.map(row => ({ row, region: bySign.get(row.region_sign) })).filter(item => item.region)
      .map(({ row, region }) => hostFromMachine(row, region));
    if (raw.length && !hosts.length) return failed('接口返回的主机地区代码对不上');
    if (hosts.length && !hosts.some(host => matchesGpu(host.gpuModel, c))) return failed('接口返回的主机型号与任务不符');
    // 接口下单要用这一轮读到的原始数据（芯片厂商、CPU 架构、扩容单价）：只放在内存里，下一轮覆盖。
    this.apiRows = apiOrderApplies(c) ? { taskId: t.id, at: Date.now(), rows: new Map(raw.map(row => [String(row.machine_id), row])) } : null;
    const combos = c.regions.flatMap(region => wanted.map(model => {
      if (incompatible.includes(model)) return { region, model, incompatible: true };
      const rows = hosts.filter(host => host.region === region && gpuKey(host.gpuModel) === gpuKey(model));
      // 有主机读不出总卡数时不写卡数，免得少算。
      return { region, model, count: rows.length, cards: rows.every(host => Number.isFinite(host.total)) ? rows.reduce((sum, host) => sum + host.total, 0) : null };
    }));
    // 与引擎选候选一致：按任务全部型号、地区、卡数、驱动和容量判断（克隆另按源实例）；最近被拒绝的主机不算命中。
    const found = hosts.some(host => !skip(host) && !candidateReasons(host, c, source).length);
    const ms = Date.now() - started, timing = { openMs: openMs + pageMs, filterMs: 0, scanMs: ms, totalMs: openMs + pageMs + ms, requests };
    const partial = quick && !all;
    const summary = apiScanSummary({ config: c, hosts, combos, found, partial, quick, shortfall, requests, ms, openMs, pageMs, sourceNote });
    // 只有读完全部主机才记作完整检查；快速轮次只读了第一页、完整轮次没读全时，由之后的完整检查兜底。
    return { observation: { source, hosts, summary, scope, complete: !found && all, timing, method: 'api' }, found };
  }
  async prepare(t, candidate, source, options = {}) {
    const startedAt = Date.now();
    // 接口下单（范围见 apiOrderApplies）：不开页面，直接用本轮快速扫描的数据准备。准备不了时什么都还没发出，本轮照常在页面上提交，日志写明原因。
    let apiFallback = '';
    if (!options.previewOnly && apiOrderApplies(t.config)) {
      let api;
      try { api = await this.apiPrepare(t, candidate, source); }
      catch (error) { throw browserFault(error, this.page); }
      if (api.quote) return api.quote;
      const spent = Date.now() - startedAt;
      apiFallback = api.fallback + (spent >= 50 ? '，用时 ' + (spent / 1000).toFixed(1) + ' 秒' : '');
    }
    // 页面报价沿用同一个对象（prepared 记着它），只补上接口下单没用上的原因。
    const noted = quote => { if (apiFallback) quote.timing = { ...quote.timing, apiFallback }; return quote; };
    const pageStarted = Date.now();
    try { return noted(await this.prepareRound(t, candidate, source, { ...options, startedAt: pageStarted })); }
    catch (error) { if (error?.code !== 'WARM_STALE') throw browserFault(error, this.page); }
    // 沿用的预热页面没能重新取列表（这页已丢弃）：本轮马上照常重开新建页再准备一次，最差与不预热时相同；用时从第一次开始算。
    try { return noted(await this.prepareRound(t, candidate, source, { ...options, startedAt: pageStarted, warmLost: true })); }
    catch (error) { throw browserFault(error, this.page); }
  }
  // ---- 接口下单：不开新建页或克隆页，用网站这两个页面自己的下单接口（api/v1/order/instance/create/payg、api/v1/order/instance/clone/payg）直接创建，只发一次 ----
  // 接口下单的官方镜像菜单：没找到卡的轮次先读好（10 分钟内只读一次），找到卡时不必再等这次请求。只读，出错不影响扫描。
  async orderWarm(t) {
    const c = t.config, scan = this.apiRows;
    if (!apiOrderApplies(c) || c.mode !== 'create' || createImageSource(c) !== 'official' || scan?.taskId !== t.id) return;
    const row = [...scan.rows.values()].find(row => row?.chip_corp === 'nvidia' && matchesGpu(String(row.gpu_name || ''), c)), page = this.page;
    if (!row || !page || page.isClosed?.() || !page.url().startsWith(BASE + '/')) return;
    try { await this.officialImageTree(page, imageQuery(row)); } catch {}
  }
  async officialImageTree(page, query) {
    const key = JSON.stringify(query), cached = this.imageTrees?.get(key);
    if (cached && Date.now() - cached.at <= IMAGE_TREE_MAX_AGE) return { data: cached.data, key };
    const result = await this.apiCall(page, OFFICIAL_IMAGES, 'POST', query);
    if (!result.ok) return { problem: '官方镜像列表：' + apiFailure(result) };
    if (!Array.isArray(result.data)) return { problem: '官方镜像列表的格式无法识别' };
    (this.imageTrees ??= new Map()).set(key, { at: Date.now(), data: result.data });
    return { data: result.data, key };
  }
  // 下单用的镜像，与网站一样按这台主机的芯片和架构查询：官方镜像按任务的四级路径在官方镜像菜单里唯一匹配；
  // 我的镜像按 UUID 在新建页的「我的镜像」列表里核对名称和 CUDA。返回 { uuid, label, base 或 private, key } 或 { problem }。
  async orderImage(page, c, row) {
    const query = imageQuery(row);
    if (createImageSource(c) === 'official') {
      const tree = await this.officialImageTree(page, query);
      if (tree.problem) return tree;
      const image = officialImage(tree.data, c.imagePath, c.cuda, row);
      // 对不上时丢掉缓存，下次重读：镜像可能刚上新或下架。
      if (image.problem) { this.imageTrees?.delete(tree.key); return image; }
      return { uuid: image.uuid, label: image.label, base: image.uuid };
    }
    const result = await this.apiCall(page, PRIVATE_IMAGES, 'POST', query);
    if (!result.ok) return { problem: '「我的镜像」列表：' + apiFailure(result) };
    const image = privateImage(result.data, c.imageRef, c.cuda, row);
    if (image.problem) return image;
    return { uuid: image.uuid, label: image.name, private: image.uuid, key: imageRefKey('private', { name: image.name, id: image.uuid }, image.cuda) };
  }
  // 用实例列表接口读全部实例（与实例列表页同一个接口和默认查询），作为下单前的对账基线，也用于被拒后的核对。返回 { rows, raw } 或 { problem }。
  // raw 是实例 ID → 接口原始行，迁移克隆据此核对源实例的状态和数据盘（见 sourceRowProblem）。
  async apiInstances(page) {
    const rows = new Map(), raw = new Map();
    let total = null;
    for (let index = 1; index <= INSTANCE_MAX_PAGES; index++) {
      const result = await this.apiCall(page, INSTANCE_LIST, 'POST', instanceQuery(index, INSTANCE_PAGE_SIZE));
      if (!result.ok) return { problem: '实例列表：' + apiFailure(result) };
      if (!Array.isArray(result.data?.list)) return { problem: '实例列表的格式无法识别' };
      const { list, total: count } = machinePage(result.data), before = rows.size;
      total = count ?? total;
      for (const row of list) {
        const instance = instanceFromRow(row);
        // 读不出实例 ID 就无法对账。
        if (!INSTANCE_ID.test(instance.id)) return { problem: '实例列表接口返回的实例 ID 无法识别' };
        rows.set(instance.id, instance); raw.set(instance.id, row);
      }
      // 读到空页，或已读到总数：读完。不知道总数时只按空页判断读完（服务器可能把每页条数调小）。
      if (list.length && !(total !== null && rows.size >= total)) {
        if (rows.size === before) return { problem: '实例列表接口翻页没有前进' };
        continue;
      }
      if (total !== null && rows.size < total) return { problem: '实例列表接口没有读完（' + rows.size + ' / ' + total + '）' };
      const all = [...rows.values()];
      // 网站更新后字段缺失或改名：读不出地区、型号或卡数就无法识别延迟创建，不能当作读到了。
      const lost = [['地区', i => i.region], ['型号', i => i.gpuModel], ['卡数', i => i.gpuCount]]
        .filter(([, pick]) => all.length && all.every(i => pick(i) === '' || pick(i) === null)).map(([name]) => name);
      if (lost.length) return { problem: '实例列表接口返回的实例缺少' + lost.join('、') + '字段' };
      return { rows: all, raw };
    }
    return { problem: '实例列表读了 ' + INSTANCE_MAX_PAGES + ' 页仍没读完' };
  }
  // 接口下单的准备：不开页面，用本轮快速扫描刚读到的这台主机、镜像列表和实例列表（对账基线）拼好下单请求；核对项与页面提交相同。
  // 迁移克隆不读镜像列表（继承源实例的系统盘），源实例字段取自内存中的克隆页地址（见 cloneOrder），并在同一份实例列表里核对源实例（见 sourceRowProblem）。
  // 返回 { quote }，或 { fallback: 原因 }（什么都没发出，本轮改在页面上提交）。延迟创建保护（SUBMIT_LATE）等照常抛出。
  async apiPrepare(t, candidate, source) {
    this.prepared = null;
    const started = Date.now(), c = forModel(t.config, candidate.gpuModel), scan = this.apiRows, back = fallback => ({ fallback });
    if (!candidate.sign || scan?.taskId !== t.id || started - scan.at > ORDER_SCAN_MAX_AGE) return back('候选不是本轮快速扫描刚读到的主机');
    const row = scan.rows.get(candidate.id), host = row ? hostFromMachine(row, candidate.region) : null;
    if (!host || !sameHostIdentity(host, candidate)) return back('本轮扫描数据里对不上这台主机');
    if (row.chip_corp !== 'nvidia') return back('这台主机的芯片厂商是「' + String(row.chip_corp ?? '').slice(0, 20) + '」，不是 NVIDIA');
    const reasons = candidateReasons(host, c, source);
    if (reasons.length) return back('这台主机已不满足条件：' + reasons.join('、'));
    const clone = c.mode === 'clone' ? this.cloneOrder(t, source, row) : null;
    if (clone?.problem) return back(clone.problem);
    const extraDiskGB = requiredDiskGB(c, source), storageDaily = diskDaily(row, extraDiskGB);
    if (storageDaily === null) return back('读不到这台主机的数据盘扩容单价');
    const page = await this.browser();
    if (page.isClosed?.() || !page.url().startsWith(BASE + '/')) return back('专用浏览器没有打开 AutoDL 页面');
    let image, baseline, imaged;
    try {
      image = clone ? { label: '继承源实例系统盘' } : await this.orderImage(page, c, row);
      imaged = Date.now();
      if (!image.problem) baseline = await this.apiInstances(page);
    } catch (error) {
      if (error instanceof AppError) throw error;
      return back(isNavigating(error) ? '请求时页面跳转或刷新' : '请求时页面出错');
    }
    if (image.problem) return back(image.problem);
    if (baseline.problem) return back(baseline.problem);
    // 与页面提交相同：此前被拒绝或确认未创建的提交之后，实例列表又出现了相符的新实例，可能是延迟创建，停止自动提交。
    this.lateCreation(t, baseline.rows);
    // 与页面提交相同，下单前在这份实例列表里再核对源实例：仍已关机、规格没变，复制数据盘时数据盘扩容容量也没变。对不上时交给页面核对。
    const sourceProblem = clone ? sourceRowProblem(baseline.raw.get(c.sourceId), c, source, clone.diskBytes) : '';
    if (sourceProblem) return back(sourceProblem);
    const listed = Date.now();
    const quote = { host, gpuCount: c.gpuCount, extraDiskGB, copyDataDisk: !!clone?.fields.copyDataDisk,
      // 接口价格未计会员折扣和优惠券，按它估算的费用不低于实际扣费；余额预检按这个估算。
      hourly: Math.round(host.price * c.gpuCount * 1000) / 1000, storageDaily, estimated: true,
      baselineIds: [...new Set(baseline.rows.map(i => i.id))], imageVerified: true, image: image.label, ...(image.uuid ? { imageUuid: image.uuid } : {}),
      ...(image.key ? { imageKey: image.key } : {}), method: 'api', preparedAt: listed,
      timing: { api: true, ...(clone ? {} : { imageMs: imaged - started }), baselineMs: listed - imaged, totalMs: listed - started } };
    const problems = verifyQuote(quote, c, source);
    if (problems.length) return back('核对未通过：' + problems.join('、'));
    this.prepared = { taskId: t.id, quote, source, page, method: 'api', path: clone ? ORDER_CLONE : ORDER_CREATE,
      // 迁移克隆：源实例按这份实例列表核对的时间计，下单前超过 15 秒就不发（见 apiSubmit），与页面提交相同。
      ...(clone ? { sourceCheckedAt: listed } : {}),
      order: clone ? cloneOrderBody({ sourceId: c.sourceId, machineId: host.id, gpuCount: c.gpuCount, extraDiskGB, fields: clone.fields })
        : orderBody({ machineId: host.id, gpuCount: c.gpuCount, extraDiskGB, baseImageUuid: image.base || '', privateImageUuid: image.private || '' }) };
    return { quote };
  }
  // 迁移克隆接口下单用的克隆页字段：克隆页地址必须是本任务内存中仍有效、与本轮读到的源实例一致的那个；源环境 CUDA 不低于 11.3（见 orderCudaOk）；
  // 源镜像的芯片和 CPU 架构适用于这台主机（与新建选镜像的规则相同）。返回 { fields, diskBytes } 或 { problem }。
  cloneOrder(t, source, row) {
    const c = t.config, cached = this.cloneCache;
    if (!source || cached?.key !== cloneCacheKey(t) || Date.now() - cached.at >= this.cloneCacheMs) return { problem: '内存中没有本任务仍有效的克隆页地址' };
    const url = new URL(cached.url);
    let info;
    try { info = cloneUrlInfo(url, c); } catch (error) { return { problem: messageOf(error) }; }
    if (info.sourceCuda !== source.sourceCuda || info.extraDiskGB !== source.extraDiskGB) return { problem: '克隆页地址与本轮读到的源实例不一致' };
    if (!orderCudaOk(source.sourceCuda)) return { problem: '源环境 CUDA ' + source.sourceCuda + ' 低于 11.3，网站会在页面上提示 GPU 架构要求' };
    const parsed = cloneOrderFields(url);
    if (parsed.problem) return parsed;
    const chip = imageHostProblem(parsed.chip, row);
    if (chip) return { problem: '源实例的镜像' + chip };
    return { fields: parsed.fields, diskBytes: wantsDataDisk(c) ? Number(url.searchParams.get('expand_size')) : null };
  }
  // 接口下单：意图落盘（mark）后只发一次下单请求，不重试。成功时直接得到新实例 ID；平台返回失败码时两次读实例列表，确认没有新实例才算未创建；
  // 其余情况（超时、网络错误、HTTP 错误、返回的不是 JSON、页面中途跳走）结果不明，保留提交记录，约 2 分钟后只读核对。
  async apiSubmit(t, quote, mark, beforeClick, { markRejected = () => {} } = {}) {
    this.verifyPreparation(t, quote);
    await beforeClick(quote);
    this.verifyPreparation(t, quote);
    const { page, order, path = ORDER_CREATE, sourceCheckedAt } = this.prepared;
    if (t.state === 'paused' || t.state === 'cancelled') fail('CANCELLED', '任务已暂停或停止，未提交');
    if (!(t.deadlineAt - Date.now() > 0)) fail('TASK_EXPIRED', '监测时限已到，尚未提交租用');
    // 迁移克隆：源实例核对超过 15 秒（例如余额检查等了很久）就不发，下一轮重新核对，与页面提交相同。
    if (t.config.mode === 'clone' && !remainingAge(sourceCheckedAt, CLONE_SOURCE_MAX_AGE, Date.now()))
      throw new AppError('SOURCE_STALE', '源实例状态已过期，重新检查后再提交', RACE);
    const ready = page === this.page && !page.isClosed?.() && page.url().startsWith(BASE + '/')
      && await page.evaluate(() => { try { return !!window.localStorage.getItem('token'); } catch { return false; } }).catch(() => false);
    if (!ready) fail('PREPARATION', '专用浏览器的 AutoDL 页面已关闭、跳走或没有登录信息，未下单', LIMITED_RETRY);
    this.prepared = null;
    mark(); // 从此以后任何异常一律对账，不重试创建。
    let result;
    try { result = await this.apiCall(page, path, 'POST', order, this.orderTimeoutMs); }
    catch (error) {
      fail('SUBMIT_UNCLEAR', '接口下单请求发出时页面' + (isNavigating(error) ? '跳转或刷新' : '出错')
        + '，无法确认是否创建；保留提交记录，约 2 分钟后只读核对实例列表，任务不会再次创建');
    }
    const outcome = orderOutcome(result);
    if (outcome.kind === 'unclear')
      fail('SUBMIT_UNCLEAR', '接口下单请求已发出，但' + outcome.reason + '，无法确认是否创建；保留提交记录，约 2 分钟后只读核对实例列表，任务不会再次创建');
    if (outcome.kind === 'rejected') {
      try { markRejected(); }
      catch { fail('SUBMIT_UNCLEAR', '平台已拒绝下单，保存拒绝标记失败，提交结果需要核对', { noAutoBind: true }); }
      return await this.apiConfirmNotCreated(quote, page, outcome);
    }
    // 返回的实例 ID 已在下单前的列表里：不可能是这次新建的，不绑定，之后按实例列表核对。
    const id = outcome.id && !(quote.baselineIds || []).includes(outcome.id) ? outcome.id : null;
    const receipt = { acceptedAt: Date.now(), instanceId: id, evidence: id ? 'api-order-success' : 'api-order-success-without-id' };
    if (id && await this.apiInstanceExists(page, id)) receipt.evidence = 'api-order-success-exists';
    return receipt;
  }
  // 下单成功后按网站的做法查新实例是否已存在（网站每秒查一次，最多 1 分钟）。这里最多查 orderExistTries 次，只用于日志；之后照常核对实例列表。
  async apiInstanceExists(page, id) {
    for (let i = 0; i < this.orderExistTries; i++) {
      if (i) await sleep(this.orderExistGapMs);
      try {
        const result = await this.apiCall(page, INSTANCE_EXIST + '?instance_uuid=' + encodeURIComponent(id));
        if (result?.ok && result.data) return true;
      } catch { return false; }
    }
    return false;
  }
  // 平台返回了失败码：隔 rejectRecheckMs 两次读完整实例列表，都没有下单前基线之外的实例才认定未创建；否则保留提交记录交给用户核对。
  async apiConfirmNotCreated(quote, page, outcome) {
    const baseline = new Set(quote.baselineIds || []), text = outcome.msg || outcome.known?.text || '';
    const said = '平台拒绝下单：“' + redact(text || outcome.code).slice(0, 160) + '”（接口返回 ' + redact(outcome.code).slice(0, 60) + '）';
    for (let pass = 0; pass < 2; pass++) {
      if (pass) await sleep(this.rejectRecheckMs);
      let read;
      try { read = await this.apiInstances(page); }
      catch (error) { read = { problem: isNavigating(error) ? '页面跳转或刷新' : '页面出错' }; }
      if (read.problem) fail('SUBMIT_UNCLEAR', said + '，但未能完整读取实例列表（' + read.problem + '）；保留提交记录，不自动绑定或再次创建', { noAutoBind: true });
      const extra = read.rows.filter(i => isNew(i, baseline)).map(i => i.id);
      if (extra.length) fail('SUBMIT_UNCLEAR', said + '，但实例列表出现提交前没有的实例 ' + extra.slice(0, 3).join('、')
        + '；不自动绑定（可能属于别的任务或手动创建），请核对后绑定。任务不会再次创建', { noAutoBind: true });
    }
    // 网站认识的码按网站的分类；其余按页面提交时识别拒绝提示的同一套文字规则，判断不了就停下自动提交。
    const kind = outcome.known?.kind || (ACCOUNT_PROBLEM.test(text) ? 'account' : STRONG_FAILURE_TEXT.test(text) ? 'stock' : '');
    const checked = said + '；两次核对实例列表均无新实例，未产生实例';
    if (kind === 'stock') throw new AppError('SUBMIT_REJECTED', checked + '，继续监测', { notCreated: true, race: true });
    if (kind === 'account') throw new AppError('SUBMIT_REJECTED', checked + '。请处理账户问题后恢复任务', { notCreated: true });
    throw new AppError('API_ORDER_REJECTED', checked + '。本程序不认识这个返回，已停止自动提交；请到 AutoDL 看过后再恢复任务', { notCreated: true });
  }
  async probeRound(t, { scope = 'full', skip = () => false } = {}) {
    this.prepared = null; this.probed = null;
    // 读页面要重开页面：本任务自己的预热页面不再沿用（不算被别处打开）。
    if (this.warm?.taskId === t.id) this.warm = null;
    const started = Date.now(), firstPageOnly = scope === 'first-page';
    let source = null;
    if (t.config.mode === 'clone') source = await this.openClone(t);
    else await this.goto(`${BASE}/create`);
    const opened = Date.now();
    const form = await this.captureResourceForm();
    await this.radio('按量计费');
    const c = t.config, models = gpuModelsOf(c), hosts = [], regions = [];
    let scanMs = 0, matched = null;
    const notRead = (region, model, extra) => ({ region, model, pages: 0, exhausted: false, stalled: false, found: false, ...extra });
    for (const region of c.regions) {
      try { await this.radio(region); }
      catch (error) {
        if (error.code !== 'OPTION_DISABLED') throw error;
        regions.push(...models.map(model => notRead(region, model, { unavailable: '地区' })));
        continue;
      }
      for (const model of models) {
        if (source && archCudaProblem(model, source.sourceCuda)) {
          regions.push(notRead(region, model, { incompatible: true, exhausted: true }));
          continue;
        }
        let step = '型号';
        try {
          await this.selectModel(model, c.mode);
          step = '卡数'; await this.radio(String(c.gpuCount));
        } catch (error) {
          if (step === '卡数' && await this.shouldRecheckGpuCount(c.gpuCount, error)) {
            // 卡数可能持续消失、变灰，或刚点完被拨回。必须在同表单复核型号、地区、控件和可见库存。
            const inventory = await this.readFormInventory(form, forModel(c, model), region);
            const control = this.gpuCountControl(inventory.radios, c.gpuCount);
            const unavailable = control === 'missing' || control === 'disabled';
            if (!unavailable && !(control === 'unchecked' && error.code === 'OPTION_NOT_SELECTED')) throw error;
            const current = inventory.hosts;
            const short = inventory.readable && current.length > 0 && new Set(current.map(host => host.id)).size === current.length
              && current.every(host => host.number && gpuKey(host.gpuModel) === gpuKey(model) && knownStock(host) && host.available < c.gpuCount);
            // 有效控件选不中却不能证实库存不足，保留页面诊断。缺失/禁用仍可报告为未核实，不声称读完分页。
            if (!short && !unavailable) throw error;
            regions.push(notRead(region, model, short ? { unavailable: c.gpuCount + ' 卡' } : { unverifiedCount: true }));
            continue;
          }
          if (error.code === 'OPTION_DISABLED') { regions.push(notRead(region, model, { unavailable: step })); continue; }
          // 只有已读到官方菜单、明确缺项时才跳过；读不出来不等于没该型号。
          if (!error.absent || c.regions.length * models.length === 1) throw error;
          regions.push(notRead(region, model, { missing: true, exhausted: true }));
          continue;
        }
        const scanStarted = Date.now();
        const scan = await this.scanHosts(region, { config: forModel(c, model), source, firstPageOnly, skip });
        scanMs += Date.now() - scanStarted;
        // 未核对该型号筛选的主机不能作为另一个已授权型号的候选；仍保留未授权行供诊断。
        hosts.push(...scan.hosts.filter(host => !matchesGpu(host.gpuModel, c) || gpuKey(host.gpuModel) === gpuKey(model)));
        regions.push({ region, model, pages: scan.pages, exhausted: scan.exhausted, stalled: scan.stalled, reset: !!scan.reset, limit: !!scan.limit, found: !!scan.found });
        if (scan.found) { matched = { region, model }; break; }
      }
      if (matched) break;
    }
    const unverifiedCounts = regions.filter(r => r.unverifiedCount);
    if (!matched && unverifiedCounts.length) {
      const combos = unverifiedCounts.map(r => r.region + ' / ' + r.model).join('、');
      fail('GPU_COUNT', combos + ' 的 ' + c.gpuCount + ' 卡选项不可用，但当前资源表无法证实库存不足，未提交', LIMITED_RETRY);
    }
    if (regions.length && regions.every(r => r.missing || r.incompatible))
      fail('MODEL_MISSING', '所选地区（' + c.regions.join('、') + '）没有可用的目标型号（' + models.join('、') + '）。' + modelMenuHelp(c.mode));
    this.lastSource = source;
    const found = !!matched, complete = !found && regions.length === c.regions.length * models.length && regions.every(r => r.exhausted);
    // 只复用实际命中的表单（同任务、地区、型号）。
    if (matched) this.probed = { ...form, taskId: t.id, ...matched, at: Date.now() };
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
  async imageLevel(level, runtime = 'cuda') {
    const heading = imageLevelName(level, runtime);
    const menu = this.page.locator('.el-cascader-menu:visible').nth(level);
    await menu.waitFor({state:'visible'});
    const nodes = menu.locator('.el-cascader-node:visible');
    // 一次读取整级选项，避免逐个节点多次往返。
    const rows = await nodes.evaluateAll(list => list.map(el => ({
      text: (el.querySelector('.el-cascader-node__label') || el).innerText,
      disabled: el.classList.contains('is-disabled') || el.getAttribute('aria-disabled') === 'true' || !!el.querySelector('input:disabled') })));
    const entries = [];
    rows.forEach((row, i) => {
      const label = imageLabel(row.text, level, runtime);
      if (!label || label === heading) return;
      if (entries.some(entry => entry.label === label)) fail('IMAGE_AMBIGUOUS', '官方镜像菜单存在同名选项“'+label+'”，已停止自动选择，请核对页面');
      entries.push({node:nodes.nth(i),label,disabled:row.disabled});
    });
    if (!entries.length) fail('IMAGE_EMPTY', heading+'菜单尚无可读取的选项，请重新同步');
    return entries;
  }
  // expanded：点击非末级选项后的确认，读取同步选项时用于保证下一级菜单属于刚点的分支。
  async chooseImagePath(parts, expanded = null, runtime = 'cuda') {
    for (let level=0; level<parts.length; level++) {
      const entries = await this.imageLevel(level, runtime), label = imageLabel(parts[level], level, runtime);
      const entry = entries.find(item => item.label === label && !item.disabled);
      if (!entry) {
        const available = entries.filter(item => !item.disabled).slice(0,12).map(item => item.label).join('、') || '暂无';
        fail('IMAGE_MISSING', '官方基础镜像的'+imageLevelName(level, runtime)+'不支持“'+parts[level]+'”。当前可选：'+available+'。请在新建表单同步官方镜像，重新选择完整环境；旧任务不会自动更换版本');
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
  // 摩尔线程镜像跟随实际选中的宿主驱动。只在菜单标签页填写筛选和主机，不触碰提交按钮。
  async selectMusaImageHost({ gpuModels, gpuCount }) {
    const form = await this.captureResourceForm();
    await this.radio('按量计费');
    await this.radio(MUSA_REGION);
    for (const model of gpuModels) {
      try {
        await this.selectModel(model);
        await this.radio(String(gpuCount));
      } catch (error) {
        if (error.absent || error.code === 'OPTION_DISABLED') continue;
        throw error;
      }
      const config = { mode: 'create', regions: [MUSA_REGION], gpuModel: model, gpuCount, pricePolicy: 'official', extraDiskGB: 0 };
      const eligible = host => !!musaForDriver(host.driver) && !candidateReasons(host, { ...config, musa: musaForDriver(host.driver) }).length;
      // 先试当前页可核实的主机；都失效（被抢、变灰或消失）时继续往后页找，不只看第一页。
      // 手动同步才会补翻资源页；读取镜像不改变监测任务的表单与扫描策略。
      const tried = new Set();
      let hosts = (await this.readHosts(MUSA_REGION, model)).filter(eligible), stalled = false;
      for (let round = 0; round < 20; round++) {
        for (const host of hosts) {
          if (tried.has(host.id)) continue;
          tried.add(host.id);
          const musa = musaForDriver(host.driver), scoped = { ...config, musa };
          try {
            await this.selectHost(host, scoped, null, form);
            await this.verifyMusaImageHost(host, scoped, form);
            return { host, config: scoped, form };
          } catch (error) {
            if (!error.race && !['OPTION_DISABLED', 'RESOURCE_GONE'].includes(error.code)) throw error;
          }
        }
        const scan = await this.scanHosts(MUSA_REGION, { model, accept: eligible, skip: host => tried.has(host.id) });
        hosts = scan.hosts.filter(host => eligible(host) && !tried.has(host.id));
        if (!scan.found) { stalled = scan.stalled; break; }
      }
      if (stalled) fail('IMAGE_HOST', '摩尔线程资源页没有确认翻页，请稍后重新同步 MUSA 镜像');
    }
    fail('IMAGE_HOST', '所选摩尔线程型号和卡数暂无可选且驱动能核实的主机，无法同步官方 MUSA 镜像；请稍后再试');
  }
  async verifyMusaImageHost(host, config, form) {
    const { inventory } = await this.requireAvailableHost(host, config, null, form);
    if (!inventory.selected(host.id))
      fail('IMAGE_HOST_CHANGED', '原摩尔线程主机不再是当前选中主机，请重新同步官方 MUSA 镜像', RACE);
    this.checkGpuCountKept(config.gpuCount, inventory);
  }
  // 官方镜像菜单在单独标签页中读取，读完保留约2分钟：逐级选择时直接在已打开的菜单上展开下一级，
  // 不再每级重新打开创建页。点“同步官方镜像”（第一级）总是重新打开页面读取最新菜单。
  async imageOptions(prefix = [], musaScope = null) {
    prefix = normalizeImagePrefix(prefix);
    const scopeKey = musaScope ? JSON.stringify([musaScope.gpuModels.map(gpuKey), musaScope.gpuCount]) : '';
    clearTimeout(this.imageTabTimer);
    await this.browser();
    const context = this.context, main = this.page;
    const tab = this.imageTab, reusable = prefix.length > 0 && this.imageReuse !== false && tab && !tab.isClosed() && this.imageTabContext === context && this.imageTabScope === scopeKey;
    try {
      if (reusable) {
        try { return await this.readImageOptions(tab, prefix, { reuse: true, musaScope }); }
        catch (error) {
          // 登录失效等会话问题不靠重新打开页面解决；其余情况（含无法确认展开）改用新页面重读。
          if (SESSION_ERRORS.includes(error.code)) throw error;
          if (error.code === 'IMAGE_REUSE' && !musaScope) this.imageReuse = false;
        }
      }
      await this.closeImageTab();
      const fresh = await context.newPage();
      fresh.setDefaultTimeout(12000); fresh.setDefaultNavigationTimeout(30000);
      this.imageTab = fresh; this.imageTabContext = context; this.imageTabAt = Date.now(); this.imageTabScope = scopeKey;
      return await this.readImageOptions(fresh, prefix, { reuse: false, musaScope });
    } catch (error) { await this.closeImageTab(); throw error; }
    finally {
      if (this.context !== context || !main || main.isClosed()) { this.page = null; this.prepared = null; this.probed = null; await this.closeImageTab(); this.setSession('closed'); }
      else this.scheduleImageTabClose();
    }
  }
  async readImageOptions(tab, prefix, { reuse, musaScope }) {
    const adapter = this;
    const view = Object.create(this, {
      page: { value: tab, writable: true },
      adapter: { value: adapter },
      browser: { value: async () => { if (tab.isClosed()) fail('IMAGE_TAB', '镜像菜单标签页已关闭'); return tab; } },
      setSession: { value: (...args) => adapter.setSession(...args) },
    });
    if (reuse) await view.checkPage(); else await view.goto(BASE+'/create');
    const runtime = musaScope ? 'musa' : 'cuda';
    if (musaScope && !reuse) this.imageTabMusa = await view.selectMusaImageHost(musaScope);
    const musaForm = musaScope ? this.imageTabMusa : null;
    if (musaScope && !musaForm) fail('IMAGE_HOST', '没有可确认的摩尔线程主机，请重新同步');
    if (musaForm) await view.verifyMusaImageHost(musaForm.host, musaForm.config, musaForm.form);
    await view.openImageMenu();
    await view.chooseImagePath(prefix, (node, label) => view.imageExpanded(node, label, { strict: reuse || !!musaForm }), runtime);
    const entries = await view.imageLevel(prefix.length, runtime);
    if (musaForm) await view.verifyMusaImageHost(musaForm.host, musaForm.config, musaForm.form);
    const versionAllowed = label => musaForm ? imageMusa(label) === musaForm.config.musa : !!imageCuda(label);
    return {prefix,level:prefix.length,options:entries.map(({label,disabled}) => ({label,disabled:disabled || (prefix.length===3 && !versionAllowed(label))})),
      ...(musaForm ? {runtime, musaVersion: musaForm.config.musa} : {}),
      source:'AutoDL 官方基础镜像菜单',checkedAt:reuse ? this.imageTabAt : Date.now(),reused:reuse};
  }
  async closeImageTab() {
    clearTimeout(this.imageTabTimer);
    const tab = this.imageTab; this.imageTab = null; this.imageTabMusa = null;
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
      const models = gpuModelsOf(config), options = await view.readModelMenu(models);
      const results = models.map(model => {
        const targets = options.filter(option => option.kind === 'model' && gpuKey(option.model) === gpuKey(model));
        const status = archCudaProblem(model, source.sourceCuda) ? 'incompatible' : targets.length > 1 ? 'ambiguous'
          : !targets.length ? 'missing' : targets[0].disabled ? 'disabled' : 'selectable';
        return { model, status };
      });
      return { region, ...results[0], ...(models.length > 1 ? { models: results } : {}), sourceCuda: source.sourceCuda, checkedAt: Date.now() };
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
  // 快速扫描试读（只读，不提交）：在单独的创建页标签页里，先用网站自己的主机列表接口读完所选组合，
  // 再按页面读一遍并对比；最后试开只列一台主机的创建页地址。最多 2 个地区 × 2 个型号。
  async apiTrial({ regions, gpuModels, gpuCount }) {
    return this.withModelTab(async (view, tab) => {
      const started = Date.now();
      await view.goto(`${BASE}/create`);
      const call = (path, method = 'GET', body = null) => tab.evaluate(pageApiRequest, { path, method, body });
      const regionList = await call(REGION_LIST);
      const report = { checkedAt: started, gpuCount, subUser: !!regionList.subUser,
        regionList: { ok: regionList.ok, ms: regionList.ms, error: apiFailure(regionList) }, combos: [] };
      // 单台主机地址优先用空闲够数的主机测试；都没有时用读到的第一台。
      let free = null, first = null;
      for (const region of regions) {
        const signs = regionList.ok ? regionSigns(regionList.data, region) : [];
        for (const model of gpuModels) {
          const api = await trialApiList(call, { signs, model, gpuCount, region });
          const dom = await trialDomList(view, { region, model, gpuCount });
          const compare = api.hosts && dom.hosts ? compareHosts(api.hosts, dom.hosts) : null;
          free ||= api.hosts?.find(host => !host.disabled && host.available >= gpuCount) || null;
          first ||= api.hosts?.[0] || null;
          report.combos.push({ region, model, signs, api: { ...api, hosts: undefined, sample: api.hosts?.slice(0, 3) },
            dom: { ...dom, hosts: undefined, sample: dom.hosts?.slice(0, 3) }, compare });
        }
      }
      const routeHost = free || (first && { ...first, fallback: true });
      report.route = routeHost ? await trialRoute(view, routeHost, gpuCount) : { ok: false, error: '接口没有读到主机，未测试单台主机地址' };
      report.totalMs = Date.now() - started;
      report.verdict = trialVerdict(report);
      return report;
    }, { slot: 'apiTrialTab', code: 'API_TRIAL', label: '快速扫描试读' });
  }
  async selectImage(c) {
    const cascader = await this.openImageMenu();
    const runtime = c.musa ? 'musa' : 'cuda';
    await this.chooseImagePath(c.imagePath, c.musa ? (node, label) => this.imageExpanded(node, label, { strict: true }) : null, runtime);
    const selected = await cascader.locator('input').inputValue();
    if (!exactImagePath(selected,c.imagePath,runtime)) fail('IMAGE_VERIFY', '所选基础镜像未完整匹配任务路径');
    if (c.musa) {
      if (imageMusa(imageLabel(c.imagePath.at(-1), 3, runtime)) !== c.musa) fail('IMAGE_MUSA', '基础镜像最后一级 MUSA 必须与任务 MUSA 完全一致');
    } else if (imageCuda(c.imagePath.at(-1)) !== c.cuda) fail('IMAGE_CUDA', '基础镜像最后一级 CUDA 必须与任务 CUDA 完全一致');
    return selected;
  }
  // 探测命中后同一轮立即准备：仍是同一任务、同一地区、同一页面且未离开时，可直接复用当前表单。
  canReuseProbe(t, candidate) {
    const p = this.probed;
    return !!p && p.taskId === t.id && p.region === candidate.region && gpuKey(p.model) === gpuKey(candidate.gpuModel) && p.page === this.page && !this.page?.isClosed?.()
      && this.page.url?.() === p.url && Date.now() - p.at < 30000;
  }
  // 新建页预热：快速扫描的自动创建任务本轮没找到卡时，打开新建页选好按量计费、地区、型号和卡数（有多个时选第一个），之后一直沿用。
  // 找到卡时直接在这页重选地区或型号、按空闲重新取列表再选主机核对，不再重开（打开约 10 秒）。开一次约 13 秒，只在没找到卡的轮次做。
  // 别的任务最近还在用的预热页面不抢；页面关闭、跳走或刷新（别的任务、手动操作）、没有可排序的「空闲GPU」表头或预热出错时，
  // 10 分钟内不再预热，照旧在找到卡后打开新建页。登录失效等会话问题照常上报。返回写进本轮日志的说明，没做什么时返回空字符串。
  async prewarm(t) {
    const c = t.config, w = this.warm;
    if (c.mode !== 'create' || c.action !== 'execute' || Date.now() < (this.warmPausedUntil || 0)) return '';
    if (w && w.taskId !== t.id && Date.now() - w.seenAt < WARM_OWNER_MS) return '';
    const pause = note => { this.warm = null; this.warmPausedUntil = Date.now() + WARM_PAUSE_MS; return note + '，10 分钟内不再预热'; };
    if (w?.taskId === t.id) {
      if (!await this.warmForm(t)) return pause('预热的新建页已关闭、跳走或刷新');
      w.seenAt = Date.now();
      return '';
    }
    const started = Date.now();
    try {
      await this.goto(`${BASE}/create`);
      const form = await this.captureResourceForm();
      await this.radio('按量计费');
      await this.radio(c.regions[0]);
      await this.selectModel(gpuModelsOf(c)[0], c.mode);
      // 没有库存时页面可能不给选这个卡数：先不选，找到卡后核对时照常选。
      await this.radio(String(c.gpuCount)).catch(() => {});
      if (!await this.idleSortable()) return pause('新建页上没有可排序的「空闲GPU」表头，没有预热');
      this.warm = { ...form, taskId: t.id, seenAt: Date.now() };
      return '已预热新建页（用时 ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）：找到卡后直接在这页核对并提交';
    } catch (error) {
      if (SESSION_ERRORS.includes(error?.code)) throw error;
      return pause('新建页预热未完成（' + redact(messageOf(error)).slice(0, 80) + '）');
    }
  }
  // 预热的新建页仍可沿用：属于本任务，仍是同一个标签页，地址和文档都没变（没有跳走或刷新）。返回新的表单记录，不带上次核对留下的见证。
  async warmForm(t) {
    const w = this.warm;
    if (!w || w.taskId !== t.id || w.page !== this.page || this.page.isClosed?.() || this.page.url?.() !== w.url) return null;
    const now = await this.captureResourceForm().catch(() => null);
    return now?.url === w.url && now.documentAt === w.documentAt ? now : null;
  }
  // 在另一个标签页读取实例全集，作为提交前对账基线；主标签页同时继续填写表单。
  // Playwright 启动的浏览器中非当前标签页不降频（2026-10-29 本机 Edge 实测），读取与等待可正常进行。
  async startBaseline(model) {
    const main = this.page, tab = await this.context.newPage(), adapter = this;
    tab.setDefaultTimeout(12000); tab.setDefaultNavigationTimeout(30000);
    await main.bringToFront().catch(() => {});
    // 基线与表单并行。不能让基线页的权限异常先把共享会话改成 unknown，
    // 导致主表单只报“尚未确认登录”，也不能用后台页的 ready 覆盖主表单看到的登录失效。
    const initialSession = this.session;
    let sessionUpdate;
    const view = Object.create(this, {
      page: { value: tab, writable: true },
      session: { value: initialSession, writable: true },
      browser: { value: async () => { if (tab.isClosed()) fail('BASELINE', '读取实例基线的标签页已关闭'); return tab; } },
      setSession: { value: function (...args) { sessionUpdate = args; return adapter.setSession.apply(this, args); } },
    });
    const navigatedAt = Date.now();
    const done = view.goto(LIST); done.catch(() => {});
    return {
      navigatedAt,
      collect: async () => {
        try { await done; return await view.scanInstances(model, { settled: true }); }
        catch (error) {
          if (sessionUpdate && sessionUpdate[0] !== 'ready' && (this.session === initialSession || this.session.state === 'ready'))
            this.setSession(...sessionUpdate);
          throw error;
        }
      },
      close: () => tab.close().catch(() => {}),
    };
  }
  async captureResourceForm() {
    const page = this.page;
    return { page, ...await page.evaluate(() => ({ url: location.href, documentAt: performance.timeOrigin })) };
  }
  assertResourceForm(form, c, resource) {
    if (!form || this.page !== form.page || form.page.isClosed?.()) fail('PREPARATION', '用于核验的 AutoDL 表单已关闭或切换，未提交');
    const url = new URL(form.page.url());
    if (c.mode === 'clone') {
      const problem = cloneUrlProblem(url, c);
      if (problem) fail('COPY_DISK', '核验时克隆页面' + problem + '；未提交');
      if (url.href !== form.url) {
        this.readClonePage(c); // 保留无法核实源 CUDA/数据盘容量等更具体的诊断。
        fail('SOURCE_CHANGED', '克隆表单的地址或源实例参数已改变，请重新核验配置');
      }
    } else {
      if (url.origin !== BASE || !/^\/create\/?$/.test(url.pathname)) fail('CREATE_URL', '当前页面已离开 AutoDL 新建表单');
      if (url.href !== form.url) fail('PREPARATION', 'AutoDL 新建表单的地址已改变，未提交');
    }
    if (resource && (resource.url !== form.url || resource.documentAt !== form.documentAt))
      fail('PREPARATION', 'AutoDL 表单在核验期间已刷新或切换，未提交', LIMITED_RETRY);
  }
  async readFormInventory(form, c, region) {
    if (!form || this.page !== form.page || form.page.isClosed?.()) this.assertResourceForm(form, c);
    const snapshot = await readSessionSnapshot(form.page, { resourceForm: true });
    if (this.page !== form.page) this.assertResourceForm(form, c);
    await this.checkPage({ resourceForm: true, snapshot });
    const resource = snapshot.resource;
    if (!resource) fail('PREPARATION', '无法确认正在核验的 AutoDL 资源表单，未提交', LIMITED_RETRY);
    this.assertResourceForm(form, c, resource);
    const selected = name => {
      const inputs = resource.radios.filter(radio => radio.name === name);
      return inputs.length === 1 && inputs[0].selected;
    };
    if (!selected('按量计费')) fail('BILLING', '计费方式已改变或无法核实，未提交');
    if (!selected(region)) fail('REGION_CHANGED', '监测地区选择已改变或无法核实，未提交');
    const options = modelOptions(resource.checkboxes, c.gpuModel);
    if (!exactModelFilter(options)) fail('MODEL_FILTER', 'GPU 型号筛选不再只保留“' + c.gpuModel + '”（' + describeModelFilter(options) + '）；未提交', LIMITED_RETRY);
    // 解析出来的地区是调用方传入值；只有上面同快照的地区控件才能核实选中了该地区。
    const hosts = resource.hostRows.map(row => parseHostRow(row, region, c.gpuModel));
    return { ...resource, selected, hosts };
  }
  async requireAvailableHost(candidate, c, source, form, inventory) {
    inventory ??= await this.readFormInventory(form, c, candidate.region);
    const { hosts, whole } = inventory;
    const rows = hosts.filter(row => row.id === candidate.id), host = rows.length === 1 ? rows[0] : null;
    const complete = whole && hosts.length > 0 && new Set(hosts.map(row => row.id)).size === hosts.length
      && hosts.every(row => row.number && gpuKey(row.gpuModel) === gpuKey(c.gpuModel) && knownStock(row));
    // 仅非空同型号还可能是别的地区的旧表。要在同一表单先见过原候选，且有仍可对上的同行作证。
    const witness = form.hostWitness;
    if (!rows.length && complete && sameHostIdentity(witness?.candidate, candidate)
      && hosts.some(row => witness.peers.some(peer => sameHostIdentity(row, peer))))
      fail('RESOURCE_GONE', '原候选已从同一完整资源表中消失，未提交，继续监测', STOCK_RACE);
    if (!sameHostIdentity(host, candidate) || !knownStock(host))
      fail('HOST_UNVERIFIED', '无法在当前资源表唯一核实原候选主机及库存，未提交', LIMITED_RETRY);
    if (host.available < c.gpuCount)
      fail('RESOURCE_GONE', '原候选只剩 ' + host.available + ' 张空闲 GPU，不足 ' + c.gpuCount + ' 张，未提交，继续监测', STOCK_RACE);
    if (host.disabled) fail('HOST_DISABLED', '原候选不可选，但没有确认库存不足，未提交', LIMITED_RETRY);
    const reasons = candidateReasons(host, c, source);
    if (reasons.length) fail('QUOTE_CHANGED', '候选主机的配置或价格已变化：' + reasons.join('、') + '；未提交，重新监测', RACE);
    if (complete) form.hostWitness = { candidate, peers: hosts.filter(row => row !== host) };
    return { host, inventory };
  }
  async selectHost(candidate, c, source, form, before) {
    let changed;
    try {
      // 翻回候选所在页或滚动段，再精确选中主机。
      await this.locateHost(candidate.id);
      changed = await this.radio(candidate.id);
    } catch (error) {
      await this.requireAvailableHost(candidate, c, source, form);
      throw error;
    }
    const { inventory } = await this.requireAvailableHost(candidate, c, source, form);
    this.checkHostSelection(inventory, candidate, c, { afterHostSelection: changed === true && !!before });
  }
  async prepareDisk(extraDiskGB) {
    const expand = this.page.locator('label.el-checkbox').filter({hasText:/^\s*需要扩容\s*$/});
    // 仅主机明确不接受扩容时改试其他主机，找不到控件并不证明这台主机不支持扩容。
    try {
      await this.checkbox(expand, extraDiskGB > 0, '需要扩容');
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
  }
  async prepareRound(t, candidate, source, { previewOnly = false, startedAt = Date.now(), warmLost = false } = {}) {
    const started = startedAt, reuse = this.canReuseProbe(t, candidate);
    const probedForm = reuse ? this.probed : null;
    // 快速扫描的候选可沿用本任务预热的新建页（见 prewarm）：不限时间，地区或型号不同就在这页上重选，再按空闲重新取列表。
    const warm = !reuse && candidate.sign ? await this.warmForm(t) : null;
    const taskConfig = t.config;
    if (!matchesGpu(candidate.gpuModel, taskConfig) || !taskConfig.regions.includes(candidate.region))
      fail('RESOURCE_GONE', '候选主机型号或地区不在任务范围内，未提交，继续监测', RACE);
    const c = forModel(taskConfig, candidate.gpuModel);
    this.prepared = null;
    this.probed = null;
    // 提交前保存实例全集作为对账基线：与表单准备并行，在点击前读取完成。
    const baseline = await this.startBaseline(gpuModelsOf(taskConfig));
    let imageCheck = null;
    try {
      // 我的镜像：在另一个标签页重读目录核对 UUID、名称、状态与 CUDA，与填表并行。
      if (c.mode === 'create' && createImageSource(c) === 'private') imageCheck = await this.startPrivateImageCheck(c);
      // 快速扫描的候选也打开普通创建页（迁移克隆照常打开克隆页）：只列一台主机的地址（/create/地区/主机ID/…）会隐藏地区、型号和卡数筛选，
      // 无法按任务核对这些选项（2026-12-01 真实页面：报“无法唯一定位选项「北京B区」”，未点击）。
      if (!reuse && !warm) {
        if (c.mode === 'clone') source = await this.openClone(t);
        else await this.goto(`${BASE}/create`);
      }
      // 各步结束的时间点，写进报价的 timing，日志据此写出各步用时。
      const opened = Date.now();
      const form = probedForm ?? warm ?? await this.captureResourceForm();
      // 复用时这些选项通常已是所需状态，只核对、不点击也不等待。
      await this.radio('按量计费');
      await this.radio(candidate.region);
      await this.selectModel(c.gpuModel, c.mode);
      try { await this.radio(String(c.gpuCount)); }
      catch (error) {
        // 控件消失、变灰或被拨回本身不是缺货证据；同一表单中原候选的库存也要核实。
        if (await this.shouldRecheckGpuCount(c.gpuCount, error)) {
          const inventory = await this.readFormInventory(form, c, candidate.region);
          const control = this.gpuCountControl(inventory.radios, c.gpuCount);
          if (control === 'missing' || control === 'disabled' || control === 'unchecked' && error.code === 'OPTION_NOT_SELECTED')
            await this.requireAvailableHost(candidate, c, source, form, inventory);
        }
        throw error;
      }
      const filtered = Date.now();
      // 快速扫描的候选只知道主机 ID，不在当前页：先按空闲排序，让它排到最前再找。
      const sorted = candidate.sign ? await this.sortByIdle() : false;
      // 预热的页面没能重新取列表：列表可能是几分钟前的，不能据此找主机。丢掉这页、10 分钟内不再预热，由 prepare 本轮马上照常重开新建页再准备一次。
      if (warm && !sorted) {
        this.warmPausedUntil = Date.now() + WARM_PAUSE_MS;
        fail('WARM_STALE', '沿用的预热新建页没能按空闲重新读取主机列表，未找主机、未提交', LIMITED_RETRY);
      }
      const scan = await this.scanHosts(candidate.region, { config: c, source, untilId: candidate.id });
      if (!scan.found && scan.stalled) fail('PAGE_STUCK', '提交前找回候选主机时资源列表没有读完（翻页没有前进或列表被刷新）；本次未提交', LIMITED_RETRY);
      if (!scan.found && candidate.sign) {
        // 接口刚看到这台主机有空卡，页面列表里却找不到：多半是刚被租走后页面不再列出，按库存变化处理，换其他主机。
        fail('RESOURCE_GONE', '快速扫描找到的 ' + (candidate.number || '候选主机') + ' 不在页面列表中（' + (sorted ? '已按空闲排序，' : '')
          + '读了 ' + scan.hosts.length + ' 台），可能刚被租走；未提交，继续监测', STOCK_RACE);
      }
      const { inventory: beforeHost } = await this.requireAvailableHost(candidate, c, source, form);
      this.checkGpuCountKept(c.gpuCount, beforeHost);
      // 选中主机后这页带上了本次的主机、扩容和镜像，预热页面到此用完，之后照常重开（点过创建按钮也就不再沿用）。
      if (warm) this.warm = null;
      await this.selectHost(candidate, c, source, form, beforeHost);
      const picked = Date.now();
      const extraDiskGB = requiredDiskGB(c,source);
      let image = '继承源实例系统盘', imageKey;
      try {
        await this.prepareDisk(extraDiskGB);
        if (c.mode === 'create') ({ image, imageKey } = await this.prepareImage(c, imageCheck));
      } catch (error) {
        // 库存还可能在扩容或选镜像时减少，导致依赖控件消失。没有原候选缺货证据时保留原诊断。
        const controlErrors = ['CHECKBOX_STATE', 'DOM_CHANGED', 'OPTION_DISABLED', 'OPTION_NOT_SELECTED', 'DISK_DOM', 'DISK_HOST', 'IMAGE_DOM', 'IMAGE_EMPTY', 'IMAGE_MISSING'];
        if (controlErrors.includes(error.code) || error.name === 'TimeoutError')
          await this.requireAvailableHost(candidate, c, source, form);
        throw error;
      }
      await this.settle();
      const formed = Date.now();
      const before = await baseline.collect();
      this.lateCreation(t, before);
      if (c.mode === 'clone') {
        const row = before.find(i => hasId(i, c.sourceId));
        this.checkCloneSourceSnapshot(c, row && { ...row, id: c.sourceId }, source);
      }
      const listed = Date.now();
      let buttonError;
      if (!previewOnly) {
        try { await this.readySubmitButton(); }
        catch (error) { buttonError = error; }
      }
      const { host, inventory } = await this.requireAvailableHost(candidate, c, source, form);
      if (buttonError) throw buttonError;
      if (!previewOnly) this.checkSubmitControl(inventory.buttons);
      this.checkHostSelection(inventory, candidate, c);
      const money = parseQuoteText(inventory.body);
      const ended = Date.now();
      const quote = { host, gpuCount:c.gpuCount, extraDiskGB, copyDataDisk: c.mode === 'clone' && !!new URL(this.page.url()).searchParams.get('copy_data_disk'),
        ...money, baselineIds: [...new Set(before.map(instance => instance.id))], imageVerified:true, image, ...(imageKey ? { imageKey } : {}), preparedAt:Date.now(),
        timing:{ reused:reuse || !!warm, warm:!!warm, ...(warmLost ? { warmLost } : {}), openMs:opened - started, filterMs:filtered - opened, hostMs:picked - filtered, setupMs:formed - picked,
          baselineMs:listed - formed, checkMs:ended - listed, formMs:formed - started, totalMs:ended - started } };
      const reasons = verifyQuote(quote,c,source);
      if (reasons.length) fail('QUOTE', `最终费用或配置校验失败：${reasons.join('、')}`);
      if (previewOnly) return quote;
      this.prepared = { taskId:t.id, quote, source, form, sourceCheckedAt: c.mode === 'clone' ? baseline.navigatedAt : null };
      return quote;
    } catch (error) {
      // 沿用预热页面时出错：只有候选本身变了（库存或配置变化）才保留这页，下次接着用；页面异常时丢弃，下次照常重开。
      if (warm && error?.race !== true) this.warm = null;
      throw error;
    } finally { await baseline.close(); await imageCheck?.close(); }
  }
  // 此前被拒绝或确认未创建的点击之后（30分钟内），实例列表出现了与任务相符的新实例：可能是平台延迟创建，停止并请用户核对，不再点击。
  // 不限于被拒绝时的那台主机，否则延迟创建在 A 主机、下一次在 B 主机点击成功，会多租一台。别的任务已绑定的实例不算。
  lateCreation(t, instances) {
    const claimed = this.claimedIds(t);
    for (const rejection of (t.submitRejections || []).filter(r => Date.now() - r.at < 30 * 60000 && Array.isArray(r.baselineIds))) {
      const baseline = new Set(rejection.baselineIds);
      const late = instances.filter(i => isNew(i, baseline))
        .filter(i => !claimed.has(i.id) && matchesRejection(i, t.config, rejection));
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
    return instances.filter(i => isNew(i, now) && recent.some(r => isNew(i, new Set(r.baselineIds)) && matchesRejection(i, t.config, r)))
      .filter(i => i.id !== boundId && !claimed.has(i.id) && !known.has(i.id)).map(i => i.id);
  }
  checkGpuCountKept(count, inventory, { afterHostSelection = false } = {}) {
    const control = this.gpuCountControl(inventory.radios, count);
    if (control === 'selected') return;
    if (afterHostSelection && control !== 'invalid') {
      const counts = inventory.radios.filter(radio => radio.selected && /^[1-9]\d?$/.test(radio.name));
      // 只有刚选中原主机且页面明确切到更大的唯一卡数，才当作该主机的起租限制。
      if (counts.length === 1 && inventory.selected(counts[0].name) && Number(counts[0].name) > count)
        fail('GPU_COUNT', '选中这台主机后 GPU 数量由 ' + count + ' 卡变为 ' + counts[0].name + ' 卡，可能是该主机的起租限制；未提交，改试其他主机', { ...RACE, hostProblem: true });
    }
    fail('GPU_COUNT', 'GPU 卡数已改变或无法核实，未提交', LIMITED_RETRY);
  }
  // 唯一定位“创建并开机”；找不到时列出页面上的按钮文字，便于判断平台是否改名。
  async submitButton() {
    const button = this.page.getByRole('button',{name:'创建并开机',exact:true}), count = await button.count();
    if (count === 1) return button;
    const names = await this.page.evaluate(() => [...document.querySelectorAll('button, [role="button"]')]
      .filter(el => el.getClientRects().length).map(el => (el.innerText || '').trim()).filter(Boolean).slice(0, 8)).catch(() => []);
    fail('SUBMIT_DOM', '页面上' + (count ? '有 ' + count + ' 个' : '没有') + '“创建并开机”按钮' + (names.length ? '（可见按钮：' + names.join('、') + '）' : '') + '，请检查 AutoDL 页面是否更新');
  }
  checkSubmitControl(buttons) {
    const named = buttons.filter(button => button.name === '创建并开机');
    if (named.length !== 1) fail('SUBMIT_DOM', '页面上' + (named.length ? '有 ' + named.length + ' 个' : '没有') + '“创建并开机”按钮，未提交，请检查 AutoDL 页面是否更新');
    if (!named[0].enabled) fail('SUBMIT_DISABLED', 'AutoDL 的“创建并开机”按钮不可用，请检查余额、镜像与配置');
  }
  checkHostSelection(inventory, host, c, options) {
    if (!inventory.selected(host.id)) fail('SELECTION_CHANGED', '无法确认原候选仍为选中主机，未提交', LIMITED_RETRY);
    this.checkGpuCountKept(c.gpuCount, inventory, options);
  }
  async readySubmitButton() {
    const button = await this.submitButton();
    if (!(await button.isEnabled()) || await button.evaluate(el => el.classList.contains('is-disabled') || el.classList.contains('is-loading')
      || el.getAttribute('aria-busy') === 'true' || !!el.querySelector('.el-icon-loading, .is-loading')))
      fail('SUBMIT_DISABLED', 'AutoDL 的“创建并开机”按钮不可用，请检查余额、镜像与配置');
    return button;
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
      const { info } = await this.findInstanceRow(t.config.sourceId, gpuModelsOf(t.config));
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
  async verifyPreparedForm(t, quote, pinButton) {
    this.verifyPreparation(t, quote);
    const { form, source } = this.prepared, c = forModel(t.config, quote.host.gpuModel);
    const official = c.mode === 'create' && createImageSource(c) === 'official';
    let formError;
    try {
      this.assertResourceForm(form, c);
      const button = await this.readySubmitButton();
      if (pinButton) await pinButton(button);
      if (c.mode === 'create' && !official) await this.verifyCustomImage(t.config, quote);
    } catch (error) { formError = error; }
    // 卡数/按钮失效可能跟随库存变化；按钮仍可用也要在同一快照中最终核验原候选以及填好的表单。
    const { host, inventory } = await this.requireAvailableHost(quote.host, c, source, form);
    if (formError) throw formError;
    this.checkSubmitControl(inventory.buttons);
    this.checkHostSelection(inventory, quote.host, c);
    const expand = inventory.checkboxes.filter(row => row.name === '需要扩容');
    if (expand.length !== 1 || expand[0].checked !== (quote.extraDiskGB > 0)) fail('DISK_CHANGED', '扩容开关已改变或状态无法确认');
    if (quote.extraDiskGB > 0 && (inventory.disk.length !== 1 || Number(inventory.disk[0]) !== quote.extraDiskGB)) fail('DISK_CHANGED', '扩容容量已改变');
    if (official && (inventory.image.length !== 1 || inventory.image[0] !== quote.image || !inventory.selected('基础镜像')))
      fail('IMAGE_CHANGED', '官方基础镜像来源或选择已改变，未提交');
    if (c.mode === 'clone') {
      const current = this.readClonePage(c);
      if (current.sourceCuda !== source?.sourceCuda || (wantsDataDisk(c) && current.extraDiskGB !== source?.extraDiskGB))
        fail('SOURCE_CHANGED', '克隆页面的源环境 CUDA 或数据盘容量已改变，请重新核验配置');
    }
    const freshQuote = { ...quote, host, ...parseQuoteText(inventory.body) };
    if (verifyQuote(freshQuote, t.config, source).length) fail('QUOTE_CHANGED', '点击前费用或配置已改变，未提交，重新监测', RACE);
    return freshQuote;
  }
  async submit(t, quote, mark, beforeClick = async () => {}, { markRejected = () => {} } = {}) {
    // 接口准备的报价（prepared 里记着同一个对象）走接口下单，不点页面。
    if (quote?.method === 'api') return this.apiSubmit(t, quote, mark, beforeClick, { markRejected });
    const freshQuote = await this.verifyPreparedForm(t, quote);
    await beforeClick(freshQuote);
    let sourceCheckedAt = this.prepared?.sourceCheckedAt;
    // 源实例快照按发起页面读取的时间计。页面变慢时也必须在点击前重新核对时效。
    if (t.config.mode === 'clone' && !remainingAge(sourceCheckedAt, CLONE_SOURCE_MAX_AGE, Date.now())) {
      sourceCheckedAt = Date.now();
      const current = await this.revalidateSource(t);
      this.checkCloneSourceSnapshot(t.config, current, this.prepared?.source);
    }
    const form = this.prepared.form;
    let outcome, button;
    try {
      const attemptId = await this.markClickSignals();
      const finalQuote = await this.verifyPreparedForm(t, quote, async locator => {
        // 先固定本轮核验的节点。Locator 在 click 时会重新查找，可能点到核验后才换上的同名按钮。
        const handles = await locator.elementHandles();
        if (handles.length !== 1) {
          await Promise.all(handles.map(handle => handle.dispose().catch(() => {})));
          fail('SUBMIT_DOM', '提交按钮已消失或不再唯一，未提交，请检查 AutoDL 页面');
        }
        [button] = handles;
      });
      if (finalQuote.hourly !== freshQuote.hourly || finalQuote.storageDaily !== freshQuote.storageDaily)
        fail('QUOTE_CHANGED', '余额/源实例检查期间报价改变，未提交，重新监测', RACE);
      await this.bindClickSignals(form, attemptId, button);
      if (t.state === 'paused' || t.state === 'cancelled') fail('CANCELLED', '任务已暂停或停止，未提交');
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
      outcome = await this.clickOutcome(form, attemptId);
      if (outcome.kind === 'rejected' || (outcome.kind === 'dialog' && outcome.canReject)) {
        // 先保存拒绝信号；对账时保留原表单和观察器，直到排除迟到的冲突信号。
        try { markRejected(); }
        catch { fail('SUBMIT_UNCLEAR', '平台已提示拒绝，保存拒绝标记失败，提交结果需要核对', { noAutoBind: true }); }
        return await this.confirmNotCreated(t, quote, outcome.message, {
          form, attemptId, archBlocked: outcome.kind === 'dialog' && ARCH_DIALOG.test(outcome.message),
        });
      }
    } finally {
      await this.clearClickSignals(form.page);
      if (button) await button.dispose().catch(() => {});
    }
    const seconds = Math.round((outcome.waitedMs ?? this.clickOutcomeMs) / 1000);
    // 其余情况（按钮仍在加载、没有识别出结果、未识别的弹窗）：请求可能仍在处理，保留提交记录，点击约 2 分钟后再读实例列表核对；
    // 不立即判定“未创建”，避免实例延迟出现时被当成未创建、下一轮又点一次而多租。
    if (outcome.kind !== 'accepted') {
      this.prepared = null;
      const seen = outcome.kind === 'dialog' ? '点击后出现未识别的弹窗：' + redact(outcome.message).slice(0, 80)
        : outcome.processing ? '点击后页面提示已受理或仍在处理'
        : outcome.uncertain ? '点击后页面提示超时、通信异常或结果待确认，暂无法确认是否创建'
        : outcome.busy ? '点击后 ' + seconds + ' 秒按钮仍在加载，平台可能仍在处理'
        : '点击后 ' + seconds + ' 秒内页面没有回到实例列表，也未确认平台明确拒绝' + (outcome.others?.length ? '（新出现：' + redact(outcome.others.join('；')).slice(0, 160) + '）' : '（页面上没有新出现的提示）');
      fail('SUBMIT_UNCLEAR', seen + '；保留提交记录，约 2 分钟后只读核对实例列表，任务不会再次创建');
    }
    this.prepared = null;
    // 页面已跳回实例列表：平台已受理。之后读取实例列表失败也保留“已受理”，不会被当成结果不明而在之后判为未创建。
    const receipt = { acceptedAt: Date.now(), instanceId: null, evidence: 'accepted-navigation-only' };
    try {
      const instances = await this.scanInstances(gpuModelsOf(t.config));
      // 仅有一个位于指定主机的精确匹配新增实例时自动绑定；缺少主机号或出现多个候选时必须人工核对。
      const candidates = this.newTargets(instances, t);
      if (candidates.length === 1) {
        const [instance] = candidates;
        Object.assign(receipt, { instanceId: instance.id, evidence: 'unique-new-instance-on-selected-host',
          lateIds: this.strays(t, instances, instance.id), initialInstance: { ...instance, gpuVerified: true } });
      }
    } catch {}
    return receipt;
  }
  // 点击后的页面结果：回到实例列表=已受理；表单页新出现失败提示=平台拒绝；新弹窗或超时=不明。
  // markClickSignals 仅安装观察器；只有实际点击后出现的提示才能作为本次拒绝的证据。
  async markClickSignals() {
    const id = randomUUID();
    await this.page.evaluate(clickSignals, ['mark', ...this.signalPatterns, id]);
    return id;
  }
  async bindClickSignals(form, attemptId, button) {
    if (this.page !== form.page || !await form.page.evaluate(clickSignals, ['bind', ...this.signalPatterns, attemptId, button, form.url, form.documentAt]))
      fail('SUBMIT_DOM', '提交按钮或原表单在最终核验时发生变化，未提交，请检查 AutoDL 页面');
  }
  async clearClickSignals(page) { try { await page.evaluate(clickSignals, ['clear', ...this.signalPatterns]); } catch {} }
  clickSignals(page = this.page) { return page.evaluate(clickSignals, ['read', ...this.signalPatterns]).catch(() => ({ toasts: [], dialogs: [], others: [], button: null, path: '' })); }
  get signalPatterns() { return [FAILURE_TEXT, STRONG_FAILURE_TEXT, SUBMIT_PROGRESS, SUBMIT_UNCERTAIN, ARCH_DIALOG].map(({ source, flags }) => ({ source, flags })); }
  // 平台提示拒绝后，原表单还能否核实：返回不满足的条件（空数组表示可以继续核对）。写进诊断，便于找出把明确拒绝判为结果不明的原因。
  // 同地址刷新也是新文档；原页面、原观察器、实际点击与恢复的原按钮必须同时成立。
  rejectionBlockers(form, attemptId, signals) {
    const { page } = form, reasons = [];
    if (this.page !== page || page.isClosed?.()) return ['浏览器标签页已切换或关闭'];
    if (page.url() !== form.url || signals.url !== form.url) reasons.push('页面地址已变化');
    else if (signals.documentAt !== form.documentAt) reasons.push('页面已刷新');
    if (!attemptId || signals.attemptId !== attemptId) reasons.push('无法确认是本次点击的观察记录');
    if (signals.processing) reasons.push('页面提示处理中');
    if (signals.uncertain) reasons.push('页面提示超时或结果待确认');
    if (signals.others?.length) reasons.push('出现未识别的提示：' + redact(signals.others.join('；')).slice(0, 80));
    else if (signals.unrecognized) reasons.push('出现过未识别的提示或弹窗');
    if (!signals.button) reasons.push('提交按钮已重新渲染或不再唯一');
    else {
      if (signals.button.disabled !== false) reasons.push('提交按钮不可用');
      if (signals.button.loading !== false) reasons.push(signals.button.pageMaskOnly === true ? PAGE_LOADING : '提交按钮仍在加载');
    }
    if (!Array.isArray(signals.dialogs)) reasons.push('无法读取页面弹窗');
    else if (!signals.dialogs.every(dialog => !SUBMIT_PROGRESS.test(dialog) && !SUBMIT_UNCERTAIN.test(dialog)
      && (ARCH_DIALOG.test(dialog) || STRONG_FAILURE_TEXT.test(dialog)))) reasons.push('出现无法确认含义的弹窗');
    return reasons;
  }
  canConfirmRejection(form, attemptId, signals) { return !this.rejectionBlockers(form, attemptId, signals).length; }
  async clickOutcome(form, attemptId) {
    const { page } = form, samePage = () => this.page === page && !page.isClosed?.();
    const accepted = () => { try { const url = new URL(page.url()); return samePage() && url.href !== form.url && isInstanceListUrl(url); } catch { return false; } };
    let last = { others: [], button: null, path: '' };
    // 按钮仍在加载时继续等到 clickLoadingMs：AutoDL 下单后会每秒查一次实例，最长约1分钟，成功跳回实例列表、失败给出提示。
    // 按钮仍在加载时出现的失败提示不立即当作结果（请求可能还没返回），等加载结束再判断。
    const started = Date.now(), busy = s => s.button?.loading === true || s.button?.disabled === true;
    let processing = false, uncertain = false, unrecognized = false, rejection = null;
    const observe = now => {
      if (now.others?.length || now.button || now.path) last = { others: now.others?.length ? now.others : last.others, button: now.button, path: now.path };
      processing ||= now.processing === true;
      uncertain ||= now.uncertain === true;
      unrecognized ||= now.unrecognized === true || !!now.others?.length;
    };
    const canReject = now => !processing && !uncertain && !unrecognized && this.canConfirmRejection(form, attemptId, now);
    for (let deadline = started + this.clickOutcomeMs; ; await sleep(this.clickPollMs)) {
      if (accepted()) return { kind: 'accepted' };
      if (!samePage()) break;
      const now = await this.clickSignals(page), toast = now.toasts[0], dialog = now.dialogs[0];
      if (accepted()) return { kind: 'accepted' };
      observe(now);
      if (dialog && !canReject(now)) return { kind: 'dialog', message: dialog, canReject: false };
      if (!canReject(now)) rejection = null;
      else if (!rejection && (dialog || toast)) {
        const result = dialog ? { kind: 'dialog', message: dialog, canReject: true } : { kind: 'rejected', message: toast };
        rejection = { result, until: Date.now() + this.rejectGraceMs };
      }
      if (rejection && Date.now() >= rejection.until) {
        // 防止观察结果刚读出，页面就刷新或出现新的处理中提示；只能用同一文档的现状结束拒绝观察。
        const latest = await this.clickSignals(page);
        if (accepted()) return { kind: 'accepted' };
        observe(latest);
        if (canReject(latest)) return rejection.result;
        break;
      }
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
  async confirmNotCreated(t, quote, message, { form, attemptId, archBlocked = false }) {
    this.prepared = null;
    const baseline = new Set(quote.baselineIds || []), shown = redact(message).slice(0, 160);
    let settleLeft = this.rejectSettleMs;
    const checkForm = async () => {
      let blockers = this.rejectionBlockers(form, attemptId, await this.clickSignals(form.page));
      // 只差页面加载遮罩（没有盖住提交按钮，例如平台拒绝后刷新主机列表）时，等遮罩消失再按同样条件核实一次；
      // 处理中、结果待确认等提示一旦出现就一直记着，等待期间出现也会保留记录。其余情况立即保留记录。
      while (blockers.length === 1 && blockers[0] === PAGE_LOADING && settleLeft > 0) {
        const started = Date.now(), wait = Math.min(this.clickPollMs, settleLeft);
        await sleep(wait);
        blockers = this.rejectionBlockers(form, attemptId, await this.clickSignals(form.page));
        settleLeft -= Math.max(wait, Date.now() - started);
      }
      if (blockers.length)
        fail('SUBMIT_UNCLEAR', '平台提示“' + shown + '”，但原表单无法核实（' + blockers.join('；') + '）；保留提交记录，不自动绑定或再次创建', { noAutoBind: true });
    };
    for (let pass = 0; pass < 2; pass++) {
      if (pass) await sleep(this.rejectRecheckMs);
      let rows;
      for (let attempt = 0; ; attempt++) {
        await checkForm();
        let reader;
        try {
          // 在独立标签页完整读取，不导航发生点击的原表单，以免漏掉对账期间才到的处理信号。
          reader = await this.startBaseline(gpuModelsOf(t.config));
          rows = await reader.collect();
        } catch (error) {
          if (error.code !== 'LIST_LOADING' || attempt >= 2)
            fail('SUBMIT_UNCLEAR', '平台提示“' + shown + '”，但未能完整读取实例列表；保留提交记录，不自动绑定或再次创建', { noAutoBind: true });
        } finally { await reader?.close(); }
        await checkForm();
        if (rows) break;
        await sleep(1500);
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
    const target = submittedIdentity(t);
    return !!target?.model && matchesTaskIdentity(instance, t.config) && gpuKey(instance.gpuModel) === gpuKey(target.model)
      && (!target.region || instance.region === target.region) && (!target.number || instance.hostNumber === target.number);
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
    const instances = await this.instances(gpuModelsOf(t.config));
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
    if (Date.now() - (op.clickedAt || op.at) < 2 * 60000) return { pending: true, reason: (op.quote?.method === 'api' ? '下单' : '点击') + '结果暂不明确，约 2 分钟后自动核对实例列表；不会再次创建' };
    const baseline = new Set(op.baselineIds || []);
    let rows = await this.instances(gpuModelsOf(t.config));
    if (!rows.some(i => isNew(i, baseline))) { await sleep(this.rejectRecheckMs); rows = await this.instances(gpuModelsOf(t.config)); }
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
    const found = (await this.instances(gpuModelsOf(t.config))).find(i => hasId(i, id)), instance = found && { ...found, id };
    if (!this.verifyIdentity(instance,t)) fail('INSTANCE','目标实例的地区、精确 GPU 型号、数量或主机与本次提交不匹配，或选中了源实例');
    if ((t.operation.baselineIds || []).includes(id)) fail('INSTANCE','目标实例已存在于提交前基线，请避免将原有实例错误绑定为此次新实例');
    return {instanceId:id,acceptedAt:t.operation.at,manual:true};
  }
  // 重新读取完整实例列表，返回提交前基线之外的全部实例（不限型号，任何新增都不能当作“未创建”）。
  async recheckSubmission(t) {
    const baseline = new Set(t.operation.baselineIds || []);
    const rows = await this.instances(gpuModelsOf(t.config));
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
