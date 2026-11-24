import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { createApplication } from '../src/server.mjs';
import { seedGpuCatalog } from '../tests/fixtures/gpu-catalog.mjs';
import { selectSyntheticImage, syntheticImageOptions } from '../tests/fixtures/images.mjs';
import { cloneDialogHtml } from '../tests/fixtures/clone-dialog.mjs';
import { stockChangedMessage, submitFormHtml, submitImage, submitListHtml, submitSource, submitTarget, submitHostId } from '../tests/fixtures/submit-flow.mjs';

// 真实浏览器中的合成页面：所有请求由本脚本拦截并返回本地夹具，域名解析全部禁用，不会访问 AutoDL 或任何网站。
// 验证并行实例基线、点击结果，以及新建和克隆的任务状态。所有点击仅在合成表单上进行。
const blocked = [], errors = [];
let listMode = 'ready';
const rows = [[['synthetic01-abc123', '922机'], ['synthetic02-abc123', '923机']], [['synthetic03-abc123', '924机']]];
const listPage = () => listMode === 'login'
  ? '<!doctype html><meta charset="utf-8"><body><h2>账号登录</h2><input type="password"><button>登录</button></body>'
  : '<!doctype html><meta charset="utf-8"><body><h2>容器实例</h2><table><thead><tr><th>实例 ID</th><th>地区</th><th>配置</th><th>主机</th><th>状态</th></tr></thead><tbody id="rows"></tbody></table>'
    + '<div class="el-pagination"><button class="btn-next">下一页</button></div><script>const pages=' + JSON.stringify(rows) + ';let p=0;'
    + 'function render(){document.getElementById("rows").innerHTML=pages[p].map(r=>"<tr><td>"+r[0]+"</td><td>北京B区</td><td>RTX 4090 × 1</td><td>"+r[1]+"</td><td>已关机</td></tr>").join("");'
    + 'document.querySelector(".btn-next").disabled=p===pages.length-1;}'
    + 'document.querySelector(".btn-next").onclick=()=>setTimeout(()=>{p++;render();},150);render();</script></body>';
const createPage = '<!doctype html><meta charset="utf-8"><body><div id="old" class="el-message el-message--error" style="display:none">旧的错误提示</div>'
  + '<button type="button" id="submit">创建并开机</button><script>const mode=new URLSearchParams(location.search).get("mode");'
  // 按用户截图复现 AutoDL 的“错误”通知：Element 通知结构、标题“错误”、没有类型图标。
  + 'const notify="<div class=\\"el-notification__group\\"><h2 class=\\"el-notification__title\\">错误</h2><div class=\\"el-notification__content\\"><p>该主机已租满，请更换主机重新创建实例</p></div><div class=\\"el-notification__closeBtn el-icon-close\\"></div></div>";'
  + 'if(mode==="stale")document.getElementById("old").style.display="block";'
  + 'if(mode==="stale-repeat"){const n=document.createElement("div");n.className="el-notification right";n.innerHTML=notify;document.body.append(n);}'
  + 'if(mode==="nobutton")document.getElementById("submit").textContent="立即创建";'
  + 'const add=(cls,html)=>setTimeout(()=>{const n=document.createElement("div");n.className=cls;n.innerHTML=html;document.body.append(n);},120);'
  + 'document.getElementById("submit").onclick=()=>{'
  + 'if(mode==="accept")setTimeout(()=>{location.href="/console/instance/list";},100);'
  + 'if(mode==="detail")setTimeout(()=>{location.href="/console/instance/list/detail";},100);'
  + 'if(["progress-overlap","progress-grace","network-overlap"].includes(mode))add("el-message el-message--error","GPU资源不足，请稍后再试");'
  + 'if(mode==="progress-overlap")add("el-message el-message--warning","实例创建中，请稍候");'
  + 'if(["network","network-overlap"].includes(mode))add("el-message el-message--error","创建失败：请求超时，结果待确认");'
  + 'if(mode==="toast")add("el-message el-message--error","<p class=\\"el-message__content\\">GPU资源不足，请稍后再试</p>");'
  + 'if(mode==="notify"||mode==="stale-repeat")add("el-notification right",notify);'
  + 'if(["stock-changed","stock-timeout"].includes(mode))add("el-notification right","<h2>错误</h2><div class=\\"el-notification__content\\"><p>GPU库存发生变更，请刷新后重新选择</p></div>");'
  + 'if(mode==="stock-timeout")add("el-message el-message--error","请求超时，结果待确认");'
  + 'if(mode==="info")setTimeout(()=>{const n=document.createElement("div");n.className="el-notification right";n.innerHTML="<div class=\\"el-notification__group\\"><h2 class=\\"el-notification__title\\">提示</h2><div class=\\"el-notification__content\\"><p>实例创建中</p></div></div>";document.body.append(n);setTimeout(()=>{location.href="/console/instance/list";},150);},50);'
  + 'if(mode==="dialog")add("el-message-box__wrapper","<div class=\\"el-message-box\\"><span>提示</span><p>是否继续？</p><button>确定</button></div>");'
  // 不是 Element 组件的浮层提示（自定义类名、fixed 定位），只靠新加入的元素和明确失败文字识别。
  + 'if(mode==="custom")setTimeout(()=>{const n=document.createElement("div");n.className="ad-toast";n.style.cssText="position:fixed;top:10px;right:10px";n.innerHTML="<b>错误</b><span>该主机已租满，请更换主机重新创建实例</span>";document.body.append(n);},120);'
  // 表单校验错误也算本次没有提交成功。
  + 'if(mode==="formerror")setTimeout(()=>{const n=document.createElement("div");n.className="el-form-item__error";n.textContent="请选择主机";document.body.append(n);},80);'
  + 'if(mode==="loading")document.getElementById("submit").classList.add("is-loading");};</script></body>';
const candidates = [process.env.AI_TEST_BROWSER, chromium.executablePath(), 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
async function startSyntheticTask(context, base, label, mode, copyDataDisk) {
  const page = await context.newPage();
  await page.goto(base);
  await page.waitForFunction(() => document.querySelector('#connection').textContent === '已连接');
  const field = name => page.locator(`#task-form [name="${name}"]`);
  const region = name => field('region').filter({ visible: true }).and(page.locator(`input[value="${name}"]`));
  if (mode === 'clone') {
    await page.locator('[data-mode="clone"]').click();
    await page.locator('#refresh-sources').click();
    await field('sourceId').locator(`option[value="${submitSource.id}"]`).waitFor({ state: 'attached' });
    await field('sourceId').selectOption(submitSource.id);
    assert.equal(await field('gpuModel').inputValue(), submitSource.gpuModel, label);
    assert.equal(await field('gpuCount').inputValue(), String(submitSource.gpuCount), label);
    assert.equal(await region(submitSource.region).isChecked(), true, label);
    assert.equal(await region(submitSource.region).isDisabled(), true, label);
    await field('copyDataDisk').setChecked(copyDataDisk);
  } else {
    await region(submitTarget.region).check();
    await region('北京B区').uncheck();
    await selectSyntheticImage(page, submitImage);
  }
  await field('gpuModel').selectOption(submitTarget.gpuModel);
  await field('gpuCount').selectOption(String(submitTarget.gpuCount));
  await field('balanceGuard').uncheck();
  await field('action').selectOption('execute');
  const taskResponse = page.waitForResponse(response => new URL(response.url()).pathname === '/api/tasks' && response.request().method() === 'POST');
  await page.locator('#submit-task').click();
  const response = await taskResponse;
  const { task, message } = await response.json();
  assert.equal(response.status(), 201, `${label}: ${message ?? ''}`);
  const payload = response.request().postDataJSON();
  for (const value of [payload, task.config]) {
    assert.equal(value.mode, mode, label);
    assert.equal(value.action, 'execute', label);
    assert.equal(value.paidConsent, true, label);
    assert.deepEqual(value.regions, [submitTarget.region], label);
    assert.equal(value.gpuModel, submitTarget.gpuModel, label);
    assert.equal(Number(value.gpuCount), submitTarget.gpuCount, label);
    if (mode === 'create') assert.deepEqual(value.imagePath, submitImage, label);
    else {
      assert.equal(value.sourceId, submitSource.id, label);
      assert.equal(value.copyDataDisk, copyDataDisk, label);
    }
  }
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('任务已建立'));
  await page.locator('[data-view="task-queue"]').click();
  return { page, id: task.id };
}

async function verifySubmitFlow(browser, runtime, mode, scenario, { copyDataDisk = mode === 'clone' } = {}) {
  const label = `${mode}/${scenario}/${copyDataDisk ? 'with-data' : 'system-only'}`;
  const runtimeDir = fs.mkdtempSync(path.join(runtime, 'flow-'));
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const ui = await browser.newContext({ serviceWorkers: 'block' });
  let app, clicked = 0, formLoads = 0, postClickListReads = 0, forbiddenCalls = 0;
  let copying = copyDataDisk, stockRestored = false;
  const getSavedTask = () => JSON.parse(fs.readFileSync(app.store.file, 'utf8')).tasks[0];
  const clickChecks = [];
  const forbidden = async () => { forbiddenCalls++; throw Error('提交回归禁止真实网络请求'); };
  try {
    await context.exposeFunction('recordSyntheticSubmit', form => {
      clicked++;
      // 捕获 DOM 点击当刻的磁盘记录，浏览器事件处理完后再统一断言。
      clickChecks.push({ form, saved: getSavedTask() });
    });
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      const html = body => route.fulfill({ contentType: 'text/html; charset=utf-8', body });
      if (url.origin === 'https://www.autodl.com') {
        if (url.pathname === (mode === 'create' ? '/create' : '/cloneInstance')) {
          formLoads++;
          const formScenario = formLoads === 1 ? scenario : stockRestored ? 'accept' : 'no-stock';
          return html(submitFormHtml(mode, formScenario));
        }
        if (url.pathname === '/console/instance/list') {
          if (mode === 'clone' && !clicked) {
            return html(cloneDialogHtml(submitSource, { regionSlug: 'synthetic-region' }).replace('<body>', '<body><h2>容器实例</h2>'));
          }
          if (clicked) postClickListReads++;
          const accepted = scenario === 'accept' || stockRestored;
          const lateTarget = ['accept-late', 'reject-extra', 'uncertain-late'].includes(scenario) && postClickListReads >= 2;
          const target = clicked > 0 && (accepted || lateTarget);
          return html(submitListHtml({ target, copying, copyComplete: copyDataDisk && !copying }));
        }
        if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204, body: '' });
      }
      blocked.push(`${label}: ${url.href}`);
      return route.abort();
    });
    for (const isolated of [context, ui]) {
      isolated.on('page', page => page.on('pageerror', error => errors.push(`${label}: ${error.message}`)));
    }
    const page = await context.newPage();
    page.setDefaultTimeout(2000);
    const adapter = new AutoDLBrowserAdapter(runtimeDir);
    Object.assign(adapter, { context, page, clickOutcomeMs: 900, clickPollMs: 50, rejectGraceMs: 300, rejectRecheckMs: 120,
      imageOptions: syntheticImageOptions });
    adapter.setSession('ready', { checked: true });
    if (scenario === 'before-count-disabled') {
      const prepare = adapter.prepare.bind(adapter);
      adapter.prepare = async (...args) => {
        if (!stockRestored) {
          await page.locator('#host-row').evaluate((row, gpuCount) => {
            row.querySelector('#stock').textContent = '0 / 8';
            document.querySelector('input[name=count][value="' + gpuCount + '"]').disabled = true;
          }, submitTarget.gpuCount);
        }
        return prepare(...args);
      };
    }
    const disableSubmitForStock = () => page.locator('#submit').evaluate(button => {
      button.disabled = true;
      document.getElementById('stock').textContent = '0 / 8';
    });
    if (scenario === 'before-prepare-button-disabled') {
      const readHost = adapter.requireAvailableHost.bind(adapter);
      adapter.requireAvailableHost = async (...args) => {
        const host = await readHost(...args);
        if (!stockRestored) await disableSubmitForStock();
        return host;
      };
    }
    if (scenario === 'before-submit-missing') {
      const submit = adapter.submit.bind(adapter);
      adapter.submit = async (...args) => {
        assert.equal(getSavedTask().operation?.stage, 'intent', label);
        await page.locator('#host-row').evaluate(row => row.remove());
        return submit(...args);
      };
    }
    if (scenario === 'before-submit-button-disabled') {
      const markSignals = adapter.markClickSignals.bind(adapter);
      adapter.markClickSignals = async () => {
        const result = await markSignals();
        assert.equal(getSavedTask().operation?.stage, 'intent', label);
        if (!stockRestored) await disableSubmitForStock();
        return result;
      };
    }
    app = createApplication({ runtimeDir, startEngine: false, adapters: { autodl: adapter },
      aiOptions: { fetchImpl: forbidden }, walletOptions: { fetchImpl: forbidden }, notifierOptions: { fetchImpl: forbidden } });
    seedGpuCatalog(app.store, { checkedAt: Date.now(), regions: [{ region: submitTarget.region, models: [
      { model: submitSource.gpuModel, available: 0, total: 8, disabled: false },
      { model: submitTarget.gpuModel, available: submitTarget.gpuCount, total: 8, disabled: false },
    ] }] });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    await ui.route('**/*', route => {
      if (new URL(route.request().url()).origin === base) return route.continue();
      blocked.push(`${label}: ${route.request().url()}`);
      return route.abort();
    });
    const { page: dashboard, id } = await startSyntheticTask(ui, base, label, mode, copyDataDisk);
    const task = app.store.get(id), { engine, store } = app;
    assert.deepEqual(getSavedTask().config, task.config, label);
    const observed = () => `${label}: ${task.logs.map(log => log.message).join(' | ')}`;
    let clockOffset = 0;
    const clock = () => Date.now() + clockOffset;
    engine.clock = store.clock = clock;
    engine.random = () => 0;
    const tickDue = async () => { clockOffset += Math.max(0, task.nextCheckAt - clock() + 1); await engine.tick(); };
    const listState = state => dashboard.locator('#tasks .task-card').filter({ has: dashboard.locator(`[data-detail="${id}"]`) })
      .getByText(state, { exact: true }).waitFor({ state: 'visible' });
    const verifyCompleted = async ({ delayedInstance = false } = {}) => {
      assert.equal(task.operation?.stage, 'accepted', observed());
      assert.equal(task.operation?.receipt?.instanceId, delayedInstance ? null : submitTarget.id, label);
      if (copyDataDisk || delayedInstance) {
        assert.equal(task.state, 'verifying', observed());
        await listState('验证实例与数据');
      }
      if (copyDataDisk) {
        await tickDue();
        assert.equal(task.state, 'verifying', observed());
        assert.match(task.lastProgress, /复制中/);
        copying = false;
      }
      if (task.state === 'verifying') await tickDue();
      assert.equal(task.state, 'completed', observed());
      assert.equal(task.result?.id, submitTarget.id, label);
      assert.equal(task.result?.gpuVerified, true, label);
      assert.equal(clicked, 1, label);
      await listState('已完成');
    };
    await engine.tick();
    if (scenario.startsWith('before')) {
      assert.equal(task.state, 'watching', observed());
      assert.equal(getSavedTask().operation, null, label);
      assert.equal(task.raceLosses, 1, label);
      await tickDue();
      assert.equal(formLoads, 2, label);
      assert.equal(task.state, 'watching', observed());
      assert.equal(clicked, 0, label);
      await listState('监测库存');
      if (['before-count-disabled', 'before-prepare-button-disabled', 'before-submit-button-disabled'].includes(scenario)) {
        stockRestored = true;
        await tickDue();
        assert.equal(formLoads, 3, label);
        await verifyCompleted();
      }
    } else if (scenario.startsWith('accept')) {
      await verifyCompleted({ delayedInstance: scenario === 'accept-late' });
    } else if (scenario === 'reject') {
      assert.equal(task.state, 'watching', observed());
      assert.equal(task.operation, null, label);
      assert.equal(task.raceLosses, 1, label);
      assert.equal(postClickListReads, 2, label);
      assert.match(task.submitRejections[0].message, new RegExp(stockChangedMessage));
      await tickDue();
      assert.equal(formLoads, 2, label);
      assert.equal(task.state, 'watching', observed());
      assert.equal(clicked, 1, label);
      await listState('监测库存');
    } else {
      assert.equal(task.state, 'verifying', observed());
      assert.equal(getSavedTask().operation?.stage, 'click_started', label);
      assert.equal(task.operation.noAutoBind === true, scenario === 'reject-extra', label);
      assert.equal(postClickListReads, scenario === 'reject-extra' ? 2 : 0, label);
      // 任务调度用测试时钟，适配器读实际时钟。为临时记录模拟等待满两分钟。
      store.patch(task, { operation: { ...task.operation, clickedAt: Date.now() - 2 * 60000 - 1000 } });
      await tickDue();
      if (scenario === 'uncertain-late') {
        assert.equal(task.operation.receipt?.instanceId, submitTarget.id, observed());
        if (copyDataDisk) { copying = false; await tickDue(); }
        assert.equal(task.state, 'completed', observed());
        await listState('已完成');
      } else {
        assert.equal(task.state, 'reconciling', observed());
        assert.equal(task.operation.receipt?.instanceId, undefined, label);
        await tickDue();
        assert.equal(getSavedTask().operation?.stage, 'click_started', label);
        await listState('等待绑定核对');
      }
      assert.equal(formLoads, 1, label);
      assert.equal(clicked, 1, label);
    }
    for (const { form, saved } of clickChecks) {
      assert.equal(saved.operation?.stage, 'click_started', label);
      assert.deepEqual(saved.operation.baselineIds, [submitSource.id], label);
      const quote = saved.operation.quote;
      assert.deepEqual([quote.host.region, quote.host.gpuModel, quote.gpuCount], [submitTarget.region, submitTarget.gpuModel, submitTarget.gpuCount], label);
      assert.deepEqual([form.region, form.models, form.count, form.host], [submitTarget.region, [submitTarget.gpuModel], submitTarget.gpuCount, submitHostId], label);
      if (mode === 'create') assert.equal(form.image, submitImage.join(' / '), label);
      else {
        const url = new URL(form.href);
        assert.equal(url.searchParams.get('id'), submitSource.id, label);
        assert.equal(url.searchParams.get('copy_data_disk'), copyDataDisk ? '1' : '', label);
        assert.equal(form.image, null, label);
        assert.equal(quote.copyDataDisk, copyDataDisk, label);
        assert.equal(quote.extraDiskGB, copyDataDisk ? 100 : 0, label);
        assert.equal(form.disk, quote.extraDiskGB, label);
      }
    }
    assert.equal(forbiddenCalls, 0, label);
    console.log('新建与克隆流程回归通过：' + label);
  } finally {
    await ui.close();
    await app?.close();
    await context.close();
  }
}

const executablePath = candidates.find(candidate => fs.existsSync(candidate));
if (!executablePath) throw Error('未找到浏览器，请安装 Playwright Chromium 或用 AI_TEST_BROWSER 指定测试浏览器');
const browser = await chromium.launch({ executablePath, headless: true, args: ['--no-proxy-server', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'] });
try {
  const context = await browser.newContext();
  await context.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin === 'https://www.autodl.com' && url.pathname === '/console/instance/list') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: listPage() });
    if (url.origin === 'https://www.autodl.com' && url.pathname === '/console/instance/list/detail') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>合成实例详情</title>' });
    if (url.origin === 'https://www.autodl.com' && url.pathname === '/create') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: createPage });
    if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204, body: '' });
    blocked.push(url.href); return route.abort();
  });
  const main = await context.newPage(); main.on('pageerror', error => errors.push(error.message));
  await main.goto('https://www.autodl.com/create?mode=accept');
  const adapter = new AutoDLBrowserAdapter(path.join(os.tmpdir(), 'autodl-submit-ui-unused-profile'));
  adapter.context = context; adapter.page = main; adapter.setSession('ready', { checked: true });
  adapter.clickOutcomeMs = 1500; adapter.clickLoadingMs = 2500; adapter.rejectGraceMs = 300; adapter.clickPollMs = 50;

  // 并行实例基线：另一个标签页加载并翻页读取，主标签页同时可操作；结束后标签页关闭。
  const baseline = await adapter.startBaseline('RTX 4090');
  assert.equal(context.pages().length, 2);
  assert.equal(await main.locator('#submit').textContent(), '创建并开机');
  const instances = await baseline.collect();
  assert.deepEqual(instances.map(i => i.id), ['synthetic01-abc123', 'synthetic02-abc123', 'synthetic03-abc123']);
  assert.equal(instances[2].hostNumber, '924机'); assert.equal(adapter.session.state, 'ready');
  await baseline.close(); assert.equal(context.pages().length, 1); assert.equal(adapter.page, main);

  // 基线页发现登录失效时，状态写回同一个会话，主任务据此停止。
  listMode = 'login';
  const expired = await adapter.startBaseline('RTX 4090');
  await assert.rejects(expired.collect(), error => error.code === 'LOGIN_REQUIRED');
  assert.equal(adapter.session.state, 'expired'); await expired.close();
  listMode = 'ready'; adapter.setSession('ready', { checked: true });

  // 点击结果：跳回实例列表、新出现报错、AutoDL“已租满”通知、新弹窗、点击前已存在的旧报错、同一句通知再次弹出、中性提示后跳转。
  const outcomes = {};
  const readSignals = adapter.clickSignals.bind(adapter);
  for (const mode of ['accept', 'toast', 'notify', 'dialog', 'stale', 'stale-repeat', 'info', 'custom', 'formerror', 'loading', 'progress-overlap', 'progress-grace', 'detail', 'network', 'network-overlap', 'stock-changed', 'stock-timeout']) {
    await main.goto('https://www.autodl.com/create?mode=' + mode);
    const formUrl = main.url();
    await adapter.markClickSignals();
    await main.locator('#submit').click();
    let progressShown = false;
    if (mode === 'progress-grace') adapter.clickSignals = async () => {
      const snapshot = await readSignals();
      // 在读到报错后加入非 Element 处理中提示，只保留一个观察周期。
      if (!progressShown && snapshot.toasts.length) {
        await main.evaluate(() => {
          const popup = document.createElement('div');
          popup.id = 'synthetic-progress';
          popup.style.position = 'fixed';
          popup.textContent = '实例正在处理，请稍候';
          document.body.append(popup);
        });
        progressShown = true;
      } else if (snapshot.processing) await main.locator('#synthetic-progress').evaluate(el => el.remove());
      return snapshot;
    };
    try { outcomes[mode] = await adapter.clickOutcome(formUrl); }
    finally { adapter.clickSignals = readSignals; }
  }
  assert.deepEqual(outcomes.accept, { kind: 'accepted' });
  assert.deepEqual(outcomes.toast, { kind: 'rejected', message: 'GPU资源不足，请稍后再试' });
  assert.deepEqual(outcomes.notify, { kind: 'rejected', message: '该主机已租满，请更换主机重新创建实例' });
  assert.deepEqual(outcomes['stock-changed'], { kind: 'rejected', message: 'GPU库存发生变更，请刷新后重新选择' });
  assert.equal(outcomes['stock-timeout'].kind, 'unknown');
  assert.equal(outcomes['stock-timeout'].uncertain, true);
  assert.equal(outcomes.dialog.kind, 'dialog'); assert.match(outcomes.dialog.message, /是否继续/);
  assert.equal(outcomes.stale.kind, 'unknown'); assert.equal(outcomes.stale.busy, false); assert.deepEqual(outcomes.stale.others, []);
  assert.deepEqual(outcomes['stale-repeat'], { kind: 'rejected', message: '该主机已租满，请更换主机重新创建实例' });
  assert.deepEqual(outcomes.info, { kind: 'accepted' });
  assert.equal(outcomes.custom.kind, 'rejected'); assert.match(outcomes.custom.message, /该主机已租满/);
  assert.deepEqual(outcomes.formerror, { kind: 'rejected', message: '请选择主机' });
  assert.equal(outcomes.loading.kind, 'unknown'); assert.equal(outcomes.loading.busy, true);
  for (const mode of ['progress-overlap', 'progress-grace']) {
    assert.equal(outcomes[mode].kind, 'unknown', mode);
    assert.equal(outcomes[mode].processing, true, mode);
  }
  assert.equal(outcomes.detail.kind, 'unknown');
  assert.equal(outcomes.detail.path, '/console/instance/list/detail');
  assert.equal(outcomes.network.kind, 'unknown');
  assert.equal(outcomes['network-overlap'].kind, 'unknown');

  // 找不到“创建并开机”时列出页面上的按钮文字。
  await main.goto('https://www.autodl.com/create?mode=nobutton');
  await assert.rejects(adapter.submitButton(), error => error.code === 'SUBMIT_DOM' && error.message.includes('立即创建'));
  assert.equal((await adapter.submitButton({ race: false }).catch(error => error)).code, 'SUBMIT_DOM');
  await main.goto('https://www.autodl.com/create?mode=accept');
  assert.equal(await (await adapter.submitButton()).count(), 1);
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-submit-flow-'));
  const modes = ['create', 'clone'];
  const scenarios = ['accept', 'accept-late', 'before', 'before-missing', 'before-count-disabled', 'before-prepare-button-disabled',
    'before-submit-missing', 'before-submit-button-disabled', 'reject', 'uncertain', 'uncertain-late', 'reject-extra'];
  try {
    for (const mode of modes) {
      for (const scenario of scenarios) {
        await verifySubmitFlow(browser, runtime, mode, scenario);
      }
    }
    await verifySubmitFlow(browser, runtime, 'clone', 'accept', { copyDataDisk: false });
  } finally {
    const tempRoot = fs.realpathSync(os.tmpdir());
    const tempRun = fs.realpathSync(runtime);
    assert.equal(path.dirname(tempRun).toLowerCase(), tempRoot.toLowerCase());
    assert.match(path.basename(tempRun), /^autodl-submit-flow-[a-z\d]+$/i);
    fs.rmSync(tempRun, { recursive: true, force: true });
  }
  assert.deepEqual(blocked, []); assert.deepEqual(errors, []);
  console.log(`提交页面回归通过，覆盖并行实例基线、登录状态、17 种点击结果、创建按钮缺失和 ${modes.length * scenarios.length + 1} 组从网页启动的新建与克隆任务流程。点击结果包括处理中与报错并存、短暂处理中、实例子页、请求超时及超时与库存报错并存。合成页面已禁用域名解析。`);
} finally { await browser.close(); }
