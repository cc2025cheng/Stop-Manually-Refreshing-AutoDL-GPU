// 登录检测仅使用网页可见信号，不读取输入值、Cookie 或账号资料。
export const SESSION_DETAILS = Object.freeze({
  not_open: { label: '未打开登录', message: '先打开专用浏览器，在 AutoDL 官方页面完成登录。' },
  unchecked: { label: '登录待检查', message: '浏览器已打开。完成登录后，请点击“检查登录状态”。' },
  checking: { label: '正在检查', message: '正在只读检查 AutoDL 实例列表，不会创建、开机或租用 GPU。' },
  ready: { label: '会话可用', message: '已确认专用浏览器能访问 AutoDL 实例列表。' },
  login_required: { label: '未登录', message: '请在专用浏览器完成 AutoDL 登录，然后再次检查。' },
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

export const IMAGE_VERIFICATION_MESSAGE = 'AutoDL 提示图片验证失败。请在当前专用浏览器按页面提示重新验证，登录后再检查状态。'

export const isInstanceListUrl = url => url.origin === 'https://www.autodl.com' && /^\/console\/instance\/list\/?$/.test(url.pathname);

export function classifySessionSnapshot(snapshot, { previouslyReady = false } = {}) {
  let url;
  try { url = new URL(snapshot.url); } catch { return 'unknown'; }
  // 非官方页面、错误页和仅有控制台地址均不能成为登录成功的证据。
  if (url.origin !== 'https://www.autodl.com') return 'unknown';
  if (snapshot.humanRequired || snapshot.imageVerificationFailed) return 'human_required';
  const loginRoute = /\/(?:login|register|signin)(?:[/.]|$)/i.test(url.pathname)
    || /(?:^#\/?|\/)(?:login|register|signin)(?:[/?]|$)/i.test(url.hash);
  if (loginRoute || snapshot.loginForm) return previouslyReady ? 'expired' : 'login_required';
  return isInstanceListUrl(url) && snapshot.consoleReady && !snapshot.loading ? 'ready' : 'unknown';
}

export async function readSessionSnapshot(page) {
  const signals = await page.evaluate(() => {
    const visible = node => {
      const style = getComputedStyle(node);
      return node.getClientRects().length > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const nodes = selector => [...document.querySelectorAll(selector)].filter(visible);
    const textOf = node => (node.innerText || node.textContent || '').trim();
    const text = document.body?.innerText || '';
    const loginButton = nodes('button, [role="button"], input[type="submit"]').some(node =>
      /^(?:登\s*录|立即登录|登录\s*[\/／]\s*注册|登录并注册)$/.test(textOf(node)));
    const loginFields = nodes('input[type="password"], input[type="tel"], input[autocomplete="username"], input[placeholder*="手机号"], input[placeholder*="验证码"]').length > 0;
    const loginCopy = /验证码登录|密码登录|账号登录|扫码登录|微信登录|手机登录|手机号登录/.test(text);
    // 短信“验证码登录”是正常登录方式，不等于滑块/人机验证。
    const loginForm = loginButton && (loginFields || loginCopy);
    const outsideTable = node => !node.closest('tr, [role="row"]');
    const notices = nodes('[role="dialog"], [role="alertdialog"], [role="alert"], .el-dialog, .el-message-box, .el-message, .el-notification, .geetest_panel, .geetest_window, .nc-container, .yidun_modal').filter(outsideTable);
    const humanPrompt = /请(?:先)?完成.{0,12}(?:安全|人机)?验证|拖动滑块|向右滑动.{0,12}验证|拖动.{0,12}拼图|安全验证|人机验证/;
    const humanRequired = notices.some(node => humanPrompt.test(textOf(node)))
      || nodes('.geetest_panel iframe, .geetest_window iframe, .nc-container iframe, .yidun_modal iframe').length > 0;
    const imageFailure = /图片\s*验证\s*失败/;
    const imageVerificationFailed = notices.some(node => imageFailure.test(textOf(node)))
      || (loginForm && imageFailure.test(text));
    const loading = nodes('.el-loading-mask, [aria-busy="true"]').length > 0;
    const headers = nodes('th, [role="columnheader"]').map(textOf).join(' ');
    const instanceHeaders = /实例/.test(headers) && /状态|配置|GPU|操作/i.test(headers);
    const instanceHeading = /容器实例|实例列表|我的实例/.test(text);
    const rows = nodes('table tbody tr, [role="rowgroup"] [role="row"]').some(node => textOf(node).length > 0);
    const empty = nodes('.el-table__empty-text, .ant-empty-description, [role="status"]').some(node =>
      /^(?:暂无数据|暂无实例|暂无记录|无数据)$/.test(textOf(node)));
    return { humanRequired, imageVerificationFailed, loginForm, loading, consoleReady: instanceHeading && instanceHeaders && (rows || empty) };
  });
  // 不向调用者返回正文、输入值、账户信息或查询参数。
  const url = new URL(page.url());
  return { ...signals, url: `${url.origin}${url.pathname}${url.hash.split('?')[0]}` };
}
