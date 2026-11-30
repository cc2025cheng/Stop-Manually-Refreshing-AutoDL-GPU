import { syntheticImageOptions, selectSyntheticImage } from '../tests/fixtures/images.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createApplication } from '../src/server.mjs';
import { SyntheticAdapter } from '../tests/fixtures/synthetic-adapter.mjs';
import { seedGpuCatalog } from '../tests/fixtures/gpu-catalog.mjs';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { SESSION_DETAILS, readSessionSnapshot, classifySessionSnapshot, hasSubAccountSession } from '../src/adapters/autodl-session.mjs';

// 隔离的 UI/文档夹具：所有会话都是合成数据，浏览器禁止请求非本地地址。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-login-ui-isolated-'));
const errors = [], blocked = [];
let app, browser, opens = 0, checks = 0, nextState = 'login_required', releaseCheck;
let session = { state: 'not_open', ...SESSION_DETAILS.not_open, checkedAt: null, browserOpen: false };
function setSession(state, browserOpen = true) {
  session = { state, ...SESSION_DETAILS[state], message: '本地合成测试：' + SESSION_DETAILS[state].message,
    checkedAt: ['not_open','unchecked'].includes(state) ? null : Date.now(), browserOpen };
  return { ...session };
}
try {
  const autodl = Object.assign(new SyntheticAdapter(), {
    imageOptions: syntheticImageOptions,
    sessionStatus: () => ({ ...session }),
    login: async () => { opens++; const result = setSession('unchecked'); return { message: result.message, session: result }; },
    checkLogin: async () => {
      checks++; setSession('checking');
      if (releaseCheck) await releaseCheck.promise;
      const result = setSession(nextState);
      return { message: result.message, session: result };
    },
    probe: async () => { throw Error('isolated login UI must never start monitoring'); },
  });
  app = createApplication({ runtimeDir: dir, startEngine: false,
    adapters: { autodl },
    aiOptions: { fetchImpl: async () => { throw Error('login UI must not call model services'); } } });
  // 模拟上次“同步 AutoDL 型号”保存在本机的合成目录。
  seedGpuCatalog(app.store);
  await new Promise((resolve, reject) => { app.server.once('error', reject); app.server.listen(0, '127.0.0.1', resolve); });
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const candidates = [process.env.AI_TEST_BROWSER, chromium.executablePath(),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
  const executablePath = candidates.find(candidate => fs.existsSync(candidate));
  if (!executablePath) throw Error('未找到浏览器，请安装Playwright Chromium或用AI_TEST_BROWSER指定测试浏览器路径');
  browser = await chromium.launch({ executablePath, headless: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 1080 }, serviceWorkers: 'block' });
  let interceptNextState = null;
  const localOnly = route => {
    const url = new URL(route.request().url());
    if (url.origin !== base) { blocked.push(url.href); return route.abort(); }
    if (url.pathname === '/api/state' && interceptNextState) {
      const intercept = interceptNextState;
      interceptNextState = null;
      return intercept(route);
    }
    return route.continue();
  };
  await context.route('**/*', localOnly);
  const page = await context.newPage(); page.on('pageerror', error => errors.push(error.message));
  await page.goto(base); await page.waitForFunction(() => document.querySelector('#connection').textContent === '已连接');
  await page.locator('#task-form [name=gpuModel]').selectOption('RTX 4090');
  const account = page.getByRole('button', { name: 'AutoDL 账户', exact: true });
  const drawer = page.getByRole('dialog', { name: 'AutoDL 账户', exact: true });
  assert.equal(await drawer.isHidden(), true);
  await account.focus();
  await account.press('Enter');
  await drawer.waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.id), 'close-account');
  assert.equal(await page.locator('#browser-session-badge').textContent(), '未打开登录');
  assert.equal(await page.locator('#check-browser').isDisabled(), true);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  assert.equal(await page.evaluate(() => document.activeElement.id), 'open-account');
  assert.equal(checks, 0); assert.equal(opens, 0);
  // 点付费启动按钮后仍要通过登录核验。
  const action = page.locator('#task-form [name=action]');
  assert.equal(await action.inputValue(), 'execute');
  await page.getByRole('button', { name: '启动自动创建并开机', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('请先登录 AutoDL'));
  assert.equal(await drawer.locator('#toast').isVisible(), true);
  assert.equal(app.store.tasks().length, 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'open-browser');
  await page.locator('#open-browser').click();
  await page.waitForFunction(() => document.querySelector('#browser-session-badge').textContent === '登录待检查');
  assert.equal(opens, 1); assert.equal(checks, 0);
  assert.equal(await page.locator('#check-browser').isEnabled(), true);
  assert.equal(await page.locator('#connection').textContent(), '已连接');

  async function checkState(state, label) {
    nextState = state; await page.locator('#check-browser').click();
    await page.waitForFunction(expected => document.querySelector('#browser-session-badge').textContent === expected, label);
    assert.equal(await page.locator('#connection').textContent(), '已连接');
    assert.equal(await page.locator('#check-browser').isEnabled(), true);
  }
  await checkState('login_required', '未登录');
  assert.equal(await page.locator('#open-browser').textContent(), '重新登录');
  assert.match(await page.locator('#browser-status').textContent(), /专用浏览器.*子账号登录/);
  await checkState('instance_list_unavailable', '已登录 · 实例列表不可用');
  assert.match(await page.locator('#browser-status').textContent(), /普通「容器实例」.*主账号检查子账号设置/);
  assert.match(await page.locator('#browser-session-badge').getAttribute('class'), /warning/);
  assert.equal(await page.locator('#open-browser').textContent(), '打开专用浏览器');
  await page.locator('#close-account').click();
  await page.getByRole('button', { name: '启动自动创建并开机', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('主账号检查子账号设置'));
  assert.equal(await drawer.locator('#toast').isVisible(), true);
  assert.equal(app.store.tasks().length, 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'check-browser');
  await checkState('human_required', '待人工验证');
  assert.equal(await page.locator('#open-browser').textContent(), '处理人工验证');
  await checkState('network_blocked', '网络访问受限');
  assert.match(await page.locator('#browser-status').textContent(), /核对任务和提交记录.*Ctrl\+C 正常停止/);
  assert.equal(await page.locator('#open-browser').textContent(), '重试打开登录');
  assert.match(await page.locator('#browser-session-badge').getAttribute('class'), /warning/);
  await checkState('unknown', '无法确认');
  await checkState('error', '检查未完成');
  assert.match(await page.locator('#browser-status').textContent(), /不等于登录已失效/);

  let release; releaseCheck = { promise: new Promise(resolve => { release = resolve; }) }; releaseCheck.resolve = release; nextState = 'ready';
  await page.locator('#check-browser').click();
  await page.waitForFunction(() => document.querySelector('#check-browser').textContent === '正在检查…');
  assert.equal(await page.locator('#open-browser').isDisabled(), true);
  assert.equal(await page.locator('#check-browser').isDisabled(), true);
  assert.equal((await page.request.get(base + '/api/health')).status(), 200);
  release(); releaseCheck = null;
  await page.waitForFunction(() => document.querySelector('#browser-session-badge').textContent === '会话可用');
  assert.match(await page.locator('#browser-checked-at').textContent(), /最近核验/);
  assert.equal(await page.locator('#open-browser').textContent(), '打开专用浏览器');
  await page.locator('#close-account').click();
  await action.selectOption('observe');
  await selectSyntheticImage(page);
  await page.locator('#task-form [name=name]').fill('合成测试：登录核验后建立的仅监测任务');
  await page.locator('#submit-task').click();
  await page.waitForFunction(() => document.querySelector('#task-count').textContent === '1');
  assert.equal(app.store.tasks()[0].state, 'queued'); assert.equal(app.store.tasks()[0].attempts, 0);
  await account.click();
  let releaseState, stateCaptured;
  const heldState = new Promise(resolve => { releaseState = resolve; });
  const capturedState = new Promise(resolve => { stateCaptured = resolve; });
  interceptNextState = async route => {
    const response = await route.fetch();
    const snapshot = await response.json();
    assert.equal(snapshot.browser.session.state, 'ready');
    stateCaptured();
    await heldState;
    await route.fulfill({ response, json: snapshot });
  };
  await capturedState;
  await page.evaluate(() => {
    window.sessionUpdates = [];
    window.addEventListener('appstatechange', () => window.sessionUpdates.push(appState.browser.session.state));
  });
  try { await checkState('expired', '登录已失效'); }
  finally { releaseState(); }
  await page.waitForFunction(() => window.sessionUpdates.length > 0);
  assert.ok((await page.evaluate(() => window.sessionUpdates)).every(state => state === 'expired'), '旧轮询不能让过期会话重新显示可用');
  await page.locator('#close-account').click();
  await page.locator('#submit-task').click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('请先登录 AutoDL'));
  assert.equal(app.store.tasks().length, 1);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'check-browser');
  await checkState('ready', '会话可用');
  assert.equal(await page.locator('#browser-status').textContent(), '本地合成测试：已确认专用浏览器能访问 AutoDL 实例列表。');
  await page.locator('#close-account').click();

  // 真实 Chromium DOM 检测也只读取本地合成 HTML，不访问官方页面或登录账号。
  const documentPage = await context.newPage();
  const listUrl = 'https://www.autodl.com/console/instance/list';
  const subLoginUrl = 'https://www.autodl.com/subAccountLogin';
  const subHomeUrl = 'https://www.autodl.com/console/subHome';
  const documentView = url => ({
    isClosed: () => documentPage.isClosed(), url: () => url,
    evaluate: (fn, arg) => documentPage.evaluate(fn, arg),
    bringToFront: () => documentPage.bringToFront(),
  });
  const headers = '<table><thead><tr><th>实例ID /名称</th><th>配置</th><th>状态</th><th>操作</th></tr></thead></table>';
  const table = '<div class="el-table">' + headers + '<table><tbody></tbody></table><span class="el-table__empty-text">暂无数据</span></div>';
  async function snapshot(html, url = listUrl) {
    await documentPage.setContent('<!doctype html><html lang="zh-CN"><body><p>仅供隔离合成测试，未连接真实账号</p>' + html + '</body></html>');
    return readSessionSnapshot(documentView(url));
  }
  assert.equal(classifySessionSnapshot(await snapshot(table)), 'ready');
  assert.equal(classifySessionSnapshot(await snapshot(table + '<div style="display:none"><input type="password"><button>登录</button></div>')), 'ready');
  const sms = await snapshot('<h1>验证码登录</h1><input type="tel" placeholder="手机号"><input placeholder="验证码"><button>登录</button>');
  assert.equal(sms.humanRequired, false); assert.equal(classifySessionSnapshot(sms), 'login_required');
  assert.equal(classifySessionSnapshot(await snapshot(table + '<div role="dialog"><h2>安全验证</h2><p>请完成安全验证</p></div>')), 'human_required');
  const imageFailure = '<div class="el-notification"><p>图片验证失败</p></div>';
  const failedImage = await snapshot(table + imageFailure);
  assert.equal(classifySessionSnapshot(failedImage), 'human_required');
  assert.equal(failedImage.imageVerificationFailed, true);
  assert.equal(classifySessionSnapshot(await snapshot(table + '<p>历史记录：图片验证失败</p>')), 'ready');
  assert.equal(classifySessionSnapshot(await snapshot(table + '<div class="el-loading-mask" style="position:fixed;inset:0">加载中</div>')), 'unknown');
  assert.equal(classifySessionSnapshot(await snapshot('<h1>容器实例</h1>')), 'unknown');
  const splitTable = '<div class="el-table">' + headers + '<table><tbody><tr><td>合成实例</td><td>RTX 4090</td><td>关机</td><td>操作</td></tr></tbody></table></div>';
  assert.equal(classifySessionSnapshot(await snapshot(splitTable)), 'ready');
  assert.equal(classifySessionSnapshot(await snapshot(headers + '<p role="status">暂无数据</p>')), 'unknown');
  assert.equal(classifySessionSnapshot(await snapshot(table + '<div class="not-found">页面不存在</div>')), 'unknown');
  const subLogin = await snapshot('<h1>子账号登录</h1><input type="password"><button>子账号登录</button>', subLoginUrl);
  assert.equal(subLogin.loginForm, true);
  assert.equal(classifySessionSnapshot(subLogin), 'login_required');
  assert.equal(classifySessionSnapshot(subLogin, { previouslyReady: true }), 'expired');
  const accountInfo = name => `<div class="title">账号信息</div><div><span class="label">昵称：</span><span></span></div><div><span class="label">登录用户名：</span><span>${name}</span></div>`;
  const accountSnapshot = await snapshot(accountInfo('synthetic-subaccount-name'), subHomeUrl);
  assert.equal(hasSubAccountSession(accountSnapshot), true);
  assert.equal(classifySessionSnapshot(accountSnapshot), 'unknown');
  assert.doesNotMatch(JSON.stringify(accountSnapshot), /synthetic-subaccount-name/);
  assert.equal(hasSubAccountSession(await snapshot(accountInfo(''), subHomeUrl)), false);
  assert.equal(hasSubAccountSession(await snapshot(accountInfo('synthetic-subaccount-name'), listUrl)), false);
  // 在拦截的网页中走子账号登录、跳转、空列表加载及权限变化，直接使用真实适配器。
  const subContext = await browser.newContext({ serviceWorkers: 'block' });
  try {
    let listAllowed = true;
    await subContext.route('**/*', route => {
      const url = route.request().url();
      const html = (body, status = 200) => route.fulfill({ status, contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8">' + body });
      if (url === subLoginUrl) return html('<form action="/console/subHome"><h1>子账号登录</h1><button>子账号登录</button></form>');
      if (new URL(url).pathname === '/console/subHome' && new URL(url).origin === new URL(subHomeUrl).origin)
        return html(accountInfo('synthetic-subaccount-name'));
      if (url === listUrl) {
        if (!listAllowed) return html('<h2>无访问权限</h2>', 403);
        return html('<main aria-busy="true">加载中</main><template>' + table + '</template>'
          + '<script>setTimeout(() => { const main = document.querySelector("main"); main.replaceChildren(document.querySelector("template").content.cloneNode(true)); main.removeAttribute("aria-busy"); }, 750)</script>');
      }
      if (url === 'https://www.autodl.com/favicon.ico') return route.fulfill({ status: 204, body: '' });
      blocked.push(url);
      return route.abort();
    });
    const subPage = await subContext.newPage();
    await subPage.goto(subLoginUrl);
    const subAdapter = new AutoDLBrowserAdapter(path.join(dir, 'unused-subaccount-profile'));
    Object.assign(subAdapter, { context: subContext, page: subPage });
    assert.equal((await subAdapter.checkLogin()).session.state, 'login_required');
    assert.equal(subContext.pages().length, 1);
    await subPage.getByRole('button', { name: '子账号登录' }).click();
    await subPage.waitForURL('**/console/subHome*');
    assert.equal((await subAdapter.checkLogin()).session.state, 'ready');
    assert.ok((await readSessionSnapshot(subAdapter.sessionPage)).instanceListEmpty);
    const checkTab = subAdapter.sessionPage;
    listAllowed = false;
    assert.equal((await subAdapter.checkLogin()).session.state, 'instance_list_unavailable');
    listAllowed = true;
    assert.equal((await subAdapter.checkLogin()).session.state, 'ready');
    assert.equal(subAdapter.sessionPage, checkTab);
    assert.equal(subContext.pages().length, 2);
    assert.equal(new URL(subPage.url()).pathname, '/console/subHome');
  } finally {
    await subContext.close();
  }

  // 真实DOM中的人工验证和已填合成输入必须跨多次检查保留。
  await snapshot('<h1>登录</h1><input type="password"><input placeholder="验证码"><button>登录</button><p id="synthetic-challenge">图片验证失败</p>');
  await documentPage.locator('input[type=password]').fill('synthetic-local-password');
  await documentPage.locator('input[placeholder=验证码]').fill('123456');
  const manualAdapter = new AutoDLBrowserAdapter(path.join(dir, 'unused-manual-profile'));
  manualAdapter.page = {
    ...documentView('https://www.autodl.com/'),
    goto: async () => { throw Error('manual page must not reload'); },
  };
  manualAdapter.context = {
    pages: () => [manualAdapter.page],
    newPage: async () => { throw Error('manual verification must not open another login page'); },
  };
  for (let i = 0; i < 3; i++) {
    const result = await manualAdapter.checkLogin();
    assert.equal(result.session.state, 'human_required');
    assert.match(result.message, /图片验证失败.*重新验证/);
    assert.equal(JSON.stringify(result).includes('synthetic-local-password'), false);
    assert.equal(await documentPage.locator('#synthetic-challenge').count(), 1);
    assert.equal(await documentPage.locator('input[type=password]').inputValue(), 'synthetic-local-password');
    assert.equal(await documentPage.locator('input[placeholder=验证码]').inputValue(), '123456');
  }
  await documentPage.locator('#synthetic-challenge').evaluate(node => node.remove());
  assert.equal((await manualAdapter.checkLogin()).session.state, 'login_required');
  assert.equal(await documentPage.locator('input[type=password]').inputValue(), 'synthetic-local-password');
  await documentPage.close();

  for (const width of [1440, 1280, 1024, 768, 760, 600, 520, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const view of ['dashboard','task-queue','notifications','ai','settings']) {
      await page.locator(`[data-view=${view}]`).click();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
      assert.equal(overflow, false, `horizontal overflow: ${width}px ${view}`);
    }
  }
  await page.locator('[data-view=dashboard]').click();
  // 截图等待提示自然消失，不改变正常交互时的提示时长。
  await page.locator('#toast').waitFor({ state: 'hidden', timeout: 10000 });
  await page.setViewportSize({ width: 1440, height: 1080 });
  await page.screenshot({ path: path.join(root, 'docs', 'dashboard-light.png'), fullPage: true });
  await account.click();
  await page.locator('#autodl-connection').screenshot({ path: path.join(root, 'docs', 'autodl-login.png') });
  await page.locator('#close-account').click();

  const mobile = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' });
  await mobile.route('**/*', localOnly);
  const phone = await mobile.newPage();
  phone.on('pageerror', error => errors.push(error.message));
  await phone.goto(base);
  await phone.waitForFunction(() => document.querySelector('#connection').textContent === '已连接');
  await phone.screenshot({ path: path.join(root, 'docs', 'dashboard-mobile.png'), fullPage: true });
  await phone.locator('#open-account').tap();
  const mobileDrawer = phone.getByRole('dialog', { name: 'AutoDL 账户', exact: true });
  await mobileDrawer.waitFor();
  assert.ok((await phone.locator('#close-account').boundingBox()).height >= 44);
  await phone.locator('#autodl-connection').screenshot({ path: path.join(root, 'docs', 'autodl-login-mobile.png') });
  await phone.locator('#close-account').tap();
  await mobileDrawer.waitFor({ state: 'hidden' });
  const queueTab = phone.locator('[data-view=task-queue]');
  await queueTab.tap();
  assert.equal(await queueTab.getAttribute('aria-current'), 'page');
  await phone.locator('#task-queue').waitFor();
  await phone.locator('#dashboard').waitFor({ state: 'hidden' });
  await mobile.close();
  assert.deepEqual(errors, []); assert.deepEqual(blocked, []);
  console.log('登录页面回归通过：未打开/待检查/未登录/人工验证/无法确认/网络错误/可用/失效、子账号已登录但列表不可用、重复点击防护、真实任务前置检查、子账号登录跳转、列表加载及权限变化、人工验证与合成输入保留、账户面板键盘和触屏操作、45组响应式布局。所有会话及任务为合成数据，无AutoDL、模型或外部通知请求。');
} finally {
  releaseCheck?.resolve?.();
  await browser?.close(); await app?.close();
  const resolved = path.resolve(dir), parent = path.resolve(os.tmpdir()) + path.sep;
  if (!resolved.startsWith(parent) || !path.basename(resolved).startsWith('autodl-login-ui-isolated-')) throw Error('invalid isolated cleanup target');
  fs.rmSync(resolved, { recursive: true, force: true });
}
