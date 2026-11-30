// 登录检测仅使用网页可见信号，不读取输入值、Cookie 或账号资料。
export const SESSION_DETAILS = Object.freeze({
  not_open: { label: '未打开登录', message: '先打开专用浏览器，在 AutoDL 官方页面完成登录。' },
  unchecked: { label: '登录待检查', message: '浏览器已打开。完成登录后，请点击“检查登录状态”。' },
  checking: { label: '正在检查', message: '正在只读检查 AutoDL 实例列表，不会创建、开机或租用 GPU。' },
  ready: { label: '会话可用', message: '已确认专用浏览器能访问 AutoDL 实例列表。' },
  instance_list_unavailable: { label: '已登录 · 实例列表不可用', message: '已确认 AutoDL 登录。请在专用浏览器打开普通「容器实例」。如果没有权限，请让主账号检查子账号设置，再重新检查。' },
  login_required: { label: '未登录', message: '请在候机室打开的专用浏览器登录 AutoDL。子账号请选「子账号登录」，然后再次检查。' },
  expired: { label: '登录已失效', message: '先前可用的会话已失效或已退出。请重新登录、检查，然后手动恢复任务。' },
  human_required: { label: '待人工验证', message: 'AutoDL 要求人工验证。请先在当前专用浏览器中完成验证与登录，再检查状态；检查会保留正在进行的验证页面。' },
  unknown: { label: '无法确认', message: '页面尚未加载完成或结构无法识别。请查看专用浏览器，稍后重新检查；不会按已登录处理。' },
  network_blocked: { label: '网络访问受限', message: '专用浏览器访问 AutoDL 被网络策略拒绝。请检查浏览器的代理、防火墙或组织网络策略。有旧服务在运行时，先核对任务和提交记录，再从原启动窗口按 Ctrl+C 正常停止，用对应系统的脚本启动后重试登录。' },
  error: { label: '检查未完成', message: '网络或页面异常导致检查未完成。请稍后重试；这不等于登录已失效。' },
  closed: { label: '浏览器已关闭', message: '专用浏览器已关闭，本机保存的会话未删除。重新打开后请检查登录。' },
});

// 仅识别 Chromium 的访问拒绝码，不把超时、DNS 故障或登录过期混为一谈。
export function isNetworkAccessDenied(error) {
  return /\b(?:net::)?ERR_(?:NETWORK_ACCESS_DENIED|ACCESS_DENIED|BLOCKED_BY_ADMINISTRATOR)\b/.test(String(error?.message || ''));
}

export const IMAGE_VERIFICATION_MESSAGE = 'AutoDL 提示图片验证失败。请在当前专用浏览器按页面提示重新验证，登录后再检查状态。';

const ORIGIN = 'https://www.autodl.com';
export const isInstanceListUrl = url => url.origin === ORIGIN && /^\/console\/instance\/list\/?$/.test(url.pathname);
export const isSubAccountHomeUrl = url => url.origin === ORIGIN && /^\/console\/subHome\/?$/i.test(url.pathname);

// 账号信息仅证明登录。普通容器实例的访问权限需要独立验证。
export function hasSubAccountSession(snapshot) {
  return URL.canParse(snapshot.url) && isSubAccountHomeUrl(new URL(snapshot.url))
    && snapshot.subAccountReady === true && !snapshot.loading
    && !snapshot.listUnavailable && !snapshot.loginForm && !snapshot.humanRequired && !snapshot.imageVerificationFailed;
}

export function classifySessionSnapshot(snapshot, { previouslyReady = false } = {}) {
  let url;
  try { url = new URL(snapshot.url); } catch { return 'unknown'; }
  // 非官方页面、错误页和仅有控制台地址均不能成为登录成功的证据。
  if (url.origin !== ORIGIN) return 'unknown';
  if (snapshot.humanRequired || snapshot.imageVerificationFailed) return 'human_required';
  const loginRoute = /\/(?:login|register|signin|subaccountlogin)(?:[/.]|$)/i.test(url.pathname)
    || /(?:^#\/?|\/)(?:login|register|signin|subaccountlogin)(?:[/?]|$)/i.test(url.hash);
  if (loginRoute || snapshot.loginForm) return previouslyReady ? 'expired' : 'login_required';
  return isInstanceListUrl(url) && snapshot.consoleReady && !snapshot.loading && !snapshot.listUnavailable ? 'ready' : 'unknown';
}

export async function readSessionSnapshot(page, { resourceForm = false } = {}) {
  const safeUrl = () => {
    const url = new URL(page.url());
    if (url.origin !== ORIGIN) return url.origin === 'null' ? url.protocol : url.origin;
    return `${url.origin}${url.pathname}${url.hash.split('?')[0]}`;
  };
  const before = safeUrl();
  const pageUrl = new URL(before);
  if (pageUrl.origin !== ORIGIN) return { url: before };
  const signals = await page.evaluate(({ subAccountHome, instanceList, resourceForm }) => {
    const visible = node => {
      const style = getComputedStyle(node);
      return node.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const nodes = selector => [...document.querySelectorAll(selector)].filter(visible);
    const textOf = node => (node.innerText || node.textContent || '').trim();
    const loginButton = nodes('button, [role="button"], input[type="submit"]').some(node =>
      /^(?:登\s*录|立即登录|子[账帐]号登录|登录\s*[\/／]\s*注册|登录并注册)$/.test(textOf(node)));
    const loginFields = loginButton && nodes('input[type="password"], input[type="tel"], input[autocomplete="username"], input[placeholder*="手机号"], input[placeholder*="验证码"]').length > 0;
    const loginText = loginButton ? document.body?.innerText || '' : '';
    const loginCopy = /验证码登录|密码登录|[账帐]号登录|扫码登录|微信登录|手机登录|手机号登录/.test(loginText);
    // 短信“验证码登录”是正常登录方式，不等于滑块/人机验证。
    const loginForm = loginButton && (loginFields || loginCopy);
    const outsideTable = node => !node.closest('tr, [role="row"]');
    const notices = nodes('[role="dialog"], [role="alertdialog"], [role="alert"], .el-dialog, .el-message-box, .el-message, .el-notification, .geetest_panel, .geetest_window, .nc-container, .yidun_modal').filter(outsideTable);
    const humanPrompt = /请(?:先)?完成.{0,12}(?:安全|人机)?验证|拖动滑块|向右滑动.{0,12}验证|拖动.{0,12}拼图|安全验证|人机验证/;
    const humanRequired = notices.some(node => humanPrompt.test(textOf(node)))
      || nodes('.geetest_panel iframe, .geetest_window iframe, .nc-container iframe, .yidun_modal iframe').length > 0;
    const imageFailure = /图片\s*验证\s*失败/;
    const imageVerificationFailed = notices.some(node => imageFailure.test(textOf(node)))
      || (loginForm && imageFailure.test(loginText));
    const loading = nodes('.el-loading-mask, [aria-busy="true"]').length > 0;
    const headings = nodes('h1, h2, h3, [role="heading"], .title').map(textOf);
    const deniedText = /^(?:(?:您|当前子[账帐]号)?(?:无权访问|无访问权限|没有(?:访问)?权限|暂无权限|权限不足|禁止访问)(?:(?:该|此)页面)?|您没有访问(?:该|此)页面的权限)[。！!\s]*$/;
    const listUnavailable = nodes('.not-found').length > 0 || headings.some(value => deniedText.test(value))
      || notices.some(node => deniedText.test(textOf(node)));

    // Element 的表头和表体可能是两张 table，使用外层 .el-table 归组。
    const tableRoot = node => node.closest('.el-table') || node.closest('[role="table"], [role="grid"], table');
    const headersByTable = new Map();
    for (const header of instanceList ? nodes('th, [role="columnheader"]') : []) {
      const root = tableRoot(header);
      if (root) headersByTable.set(root, (headersByTable.get(root) || '') + ' ' + textOf(header));
    }
    // 账号权限或窄屏布局可隐藏标题栏。用普通实例路由和同一张表的列名确认归属。
    const instanceTables = new Set([...headersByTable].filter(([, headers]) =>
      /实例\s*(?:ID|名称)/i.test(headers) && /状态|配置|规格|GPU|操作/i.test(headers)).map(([root]) => root));
    const rows = instanceTables.size > 0 && nodes('table tbody tr, [role="rowgroup"] [role="row"]').some(node =>
      instanceTables.has(tableRoot(node)) && textOf(node).length > 0);
    const empty = instanceTables.size > 0 && nodes('.el-table__empty-text, .ant-empty-description, [role="status"]').some(node =>
      instanceTables.has(tableRoot(node)) && /^(?:暂无数据|暂无实例|暂无记录|无数据)$/.test(textOf(node)));
    const instanceListEmpty = empty && !rows;
    const consoleReady = rows || empty;

    // 账号页的静态标题和标签也可出现在加载的空壳中。仅检查用户名旁的字段是否已渲染，不提取实际值。
    const labels = subAccountHome ? nodes('span.label') : [];
    const subAccountReady = headings.includes('账号信息') && labels.some(node => /^昵称\s*[:：]?$/.test(textOf(node)))
      && labels.some(node => {
        if (!/^登录用户名\s*[:：]?$/.test(textOf(node))) return false;
        const value = node.nextElementSibling;
        return !!value?.matches('span:not(:empty)') && visible(value) && value.getBoundingClientRect().width > 0;
      });
    let form;
    if (resourceForm) {
      // 同一浏览器事件循环读取表单：不能把变化前的筛选与变化后的库存或选中主机拼成一个结果。
      const radios = nodes('label[role="radio"]').map(label => {
        const copy = label.cloneNode(true);
        copy.querySelectorAll('.region-tag').forEach(tag => tag.remove());
        const inputs = label.querySelectorAll('input[type="radio"]'), input = inputs[0];
        const disabled = inputs.length === 1 && (input.matches(':disabled') || label.matches('.is-disabled, [aria-disabled="true"]'));
        return { name: copy.textContent.replace(/\s+/g, ' ').trim(), disabled, invalid: inputs.length !== 1,
          selected: inputs.length === 1 && input.checked && !disabled };
      });
      const checkboxes = nodes('label.el-checkbox').map(label => {
        const inputs = label.querySelectorAll('input[type="checkbox"]'), input = inputs[0], wrap = label.querySelector('.el-checkbox__input');
        const styled = wrap ? label.classList.contains('is-checked') || wrap.classList.contains('is-checked') : input?.checked;
        return { name: textOf(label), checked: inputs.length === 1 && input.checked === styled ? input.checked : null };
      });
      const shown = nodes('table tbody tr');
      const hostRows = shown.flatMap(row => {
        const inputs = row.querySelectorAll('input[type="radio"]'), radio = inputs[0];
        if (inputs.length !== 1 || !radio.value || row.cells.length < 7) return [];
        return [{ id: radio.value, disabled: radio.matches(':disabled') || !!radio.closest('label.is-disabled, label[aria-disabled="true"]'),
          cells: [...row.cells].map(td => td.innerText.trim()) }];
      });
      const readable = hostRows.length > 0 && shown.length === hostRows.length && new Set(shown.map(row => row.closest('table'))).size === 1;
      // 空表、分页、滚动分段和不完整表都不能证明某行在同一完整列表中消失。
      const whole = readable && !nodes('.el-pagination').length && !nodes('.el-table__body-wrapper').some(el => el.scrollTop > 0 || el.scrollHeight > el.clientHeight + 1);
      const buttons = nodes('button, [role="button"], input[type="submit"]').map(node => ({
        name: (node.getAttribute('aria-label') || (node.matches('input') ? node.value : textOf(node))).replace(/\s+/g, ' ').trim(),
        enabled: !node.matches(':disabled, .is-disabled, .is-loading, [aria-busy="true"]')
          && !node.closest('[aria-disabled="true"]') && !node.querySelector('.el-icon-loading, .is-loading'),
      }));
      form = { url: location.href, documentAt: performance.timeOrigin, radios, checkboxes, hostRows, readable, whole, buttons,
        body: document.body?.innerText || '', image: nodes('.el-cascader').flatMap(el => [...el.querySelectorAll('input')].map(input => input.value)),
        disk: nodes('input[type="number"], [role="spinbutton"]').map(input => input.value) };
    }
    return { humanRequired, imageVerificationFailed, loginForm, loading, consoleReady, instanceListEmpty, listUnavailable, subAccountReady,
      ...(form ? { resource: form } : {}) };
  }, { subAccountHome: isSubAccountHomeUrl(pageUrl), instanceList: isInstanceListUrl(pageUrl), resourceForm });
  // 避免把刚跳转前的页面信号和新地址混在一起。
  const url = safeUrl();
  return url === before ? { ...signals, url } : { url };
}
