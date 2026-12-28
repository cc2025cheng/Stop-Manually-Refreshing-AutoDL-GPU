import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { createApplication } from '../src/server.mjs';
import { seedGpuCatalog } from '../tests/fixtures/gpu-catalog.mjs';
import { selectSyntheticImage, syntheticImageOptions } from '../tests/fixtures/images.mjs';
import { SYNTHETIC_APP_INFO, cloneDialogHtml } from '../tests/fixtures/clone-dialog.mjs';
import { stockChangedMessage, submitFormHtml, submitImage, submitListHtml, submitSource, submitTarget, submitHostId, nextSubmitHostId } from '../tests/fixtures/submit-flow.mjs';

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
  + 'if(["stock-changed","stock-timeout","stock-pending-result"].includes(mode))add("el-notification right","<h2>错误</h2><div class=\\"el-notification__content\\"><p>GPU库存发生变更，请刷新后重新选择</p></div>");'
  + 'if(mode==="stock-timeout")add("el-message el-message--error","请求超时，结果待确认");'
  + 'if(mode==="stock-pending-result")add("el-message el-message--error","创建失败：结果待确认");'
  + 'if(mode==="info")setTimeout(()=>{const n=document.createElement("div");n.className="el-notification right";n.innerHTML="<div class=\\"el-notification__group\\"><h2 class=\\"el-notification__title\\">提示</h2><div class=\\"el-notification__content\\"><p>实例创建中</p></div></div>";document.body.append(n);setTimeout(()=>{location.href="/console/instance/list";},150);},50);'
  + 'if(mode==="dialog")add("el-message-box__wrapper","<div class=\\"el-message-box\\"><span>提示</span><p>是否继续？</p><button>确定</button></div>");'
  // 不是 Element 组件的浮层提示（自定义类名、fixed 定位），只靠新加入的元素和明确失败文字识别。
  + 'if(mode==="custom")setTimeout(()=>{const n=document.createElement("div");n.className="ad-toast";n.style.cssText="position:fixed;top:10px;right:10px";n.innerHTML="<b>错误</b><span>该主机已租满，请更换主机重新创建实例</span>";document.body.append(n);},120);'
  // 表单校验错误也算本次没有提交成功。
  + 'if(mode==="formerror")setTimeout(()=>{const n=document.createElement("div");n.className="el-form-item__error";n.textContent="请选择主机";document.body.append(n);},80);'
  + 'if(mode==="loading")document.getElementById("submit").classList.add("is-loading");};</script></body>';
const candidates = [process.env.AI_TEST_BROWSER, chromium.executablePath(), 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
async function startSyntheticTask(context, base, label, mode, copyDataDisk, { target, models, regions, image, musa, scanMethod }) {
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
    if (!regions.includes('北京B区')) await region('北京B区').uncheck();
    for (const name of regions) await region(name).check();
  }
  await field('gpuModel').selectOption(models[0]);
  for (const model of models.slice(1)) {
    await page.locator('#add-gpu-model').click();
    await page.locator('#extra-gpu-models select').last().selectOption(model);
  }
  await field('gpuCount').selectOption(String(target.gpuCount));
  if (mode === 'create') {
    if (musa) assert.equal(await page.locator('#image-runtime-label').textContent(), 'MUSA 版本', label);
    await selectSyntheticImage(page, image);
    if (musa) assert.equal(await page.locator('#image-cuda option[value="5.2.0"]').evaluate(option => option.disabled), true, label);
  }
  // 新建实例与迁移克隆都可选扫描方式（表单默认快速扫描）。
  assert.equal(await field('scanMethod').isDisabled(), false, label);
  await field('scanMethod').selectOption(scanMethod);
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
    assert.deepEqual(value.regions, regions, label);
    assert.equal(value.gpuModel, models[0], label);
    assert.deepEqual(value.gpuModels ?? [value.gpuModel], models, label);
    assert.equal(Number(value.gpuCount), target.gpuCount, label);
    assert.equal(value.scanMethod ?? 'page', scanMethod, label);
    if (mode === 'create') {
      assert.deepEqual(value.imagePath, image, label);
      if (musa) { assert.equal(value.musa, image[3], label); assert.ok(!value.cuda, label); }
    } else {
      assert.equal(value.sourceId, submitSource.id, label);
      assert.equal(value.copyDataDisk, copyDataDisk, label);
    }
  }
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('任务已建立'));
  await page.locator('[data-view="task-queue"]').click();
  return { page, id: task.id };
}

async function verifySubmitFlow(browser, runtime, mode, scenario, { copyDataDisk = mode === 'clone',
  target = submitTarget, alternate = '', regions = [target.region], image = submitImage, driver, recoverTo = null,
  initialStock = target.gpuCount, remainingStock, scanMethod = 'page', zoneMenu = false } = {}) {
  const stockCase = remainingStock == null ? '' : `/${initialStock}→${remainingStock} 要 ${target.gpuCount}`;
  const label = `${mode}/${scenario}/${target.region}/${copyDataDisk ? 'with-data' : 'system-only'}${stockCase}${scanMethod === 'api' ? '/接口' : ''}${zoneMenu ? '/专区型号菜单' : ''}`;
  const musa = target.region === '摩尔线程专区', models = alternate ? [alternate, target.gpuModel] : [target.gpuModel];
  const replacement = recoverTo && { ...target, hostNumber: '924机', ...recoverTo };
  // 迁移克隆用快速扫描时，首轮先走菜单打开克隆页读源实例，准备提交时再按克隆页地址打开一次；两次都是首个表单。
  const firstLoads = mode === 'clone' && scanMethod === 'api' ? 2 : 1;
  const catalogRegions = regions.map(region => ({ region, models: [
    { model: submitSource.gpuModel, available: 0, total: 8, disabled: false },
    ...models.map(model => ({ model, available: model === target.gpuModel && region === target.region ? initialStock : 0, total: 8, disabled: false })),
  ] }));
  // 列表权限异常后恢复 ready 时，仪表盘可能再次自动同步目录。这个独立页只提供只读筛选。
  const catalogPage = `<!doctype html><meta charset="utf-8"><body>
    <label role="radio"><input type="radio" checked>按量计费</label>
    ${catalogRegions.map(({ region, models }, index) => `<label role="radio"><input name="region" type="radio" value="${index}"
      ${index === 0 ? 'checked' : ''}>${region}</label><div data-models="${index}" ${index === 0 ? '' : 'hidden'}>
      ${models.map(({ model, available, total }) => `<label class="el-checkbox"><input type="checkbox">${model}(${available}/${total})</label>`).join('')}
      </div>`).join('')}
    <script>document.querySelectorAll('input[name=region]').forEach(input => input.onchange = () => {
      document.querySelectorAll('[data-models]').forEach(menu => { menu.hidden = menu.dataset.models !== input.value; });
    });</script></body>`;
  const runtimeDir = fs.mkdtempSync(path.join(runtime, 'flow-'));
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const ui = await browser.newContext({ serviceWorkers: 'block' });
  let app, clicked = 0, formLoads = 0, postClickListReads = 0, forbiddenCalls = 0, routeLoads = 0, apiCalls = 0, apiInstanceReads = 0, apiImageReads = 0;
  // 接口下单（快速扫描的自动新建与迁移克隆）：合成的官方镜像菜单、实例列表与下单接口。api-order 场景的新建菜单里有任务的镜像、克隆页地址带齐克隆下单字段，
  // 程序直接用接口下单；其余快速扫描场景的新建菜单里没有这个镜像、克隆页地址缺克隆下单字段，程序写明原因后照旧在页面提交，借此继续覆盖页面提交这条后备路径。
  const apiOrder = scanMethod === 'api' && scenario.startsWith('api-order');
  const orderChecks = [], ordered = () => orderChecks.length > 0, orderAccepted = () => scenario === 'api-order' && ordered();
  const imageMenu = apiOrder ? [{ label: image[0], children: [{ label: image[1], children: [{ label: image[2], children: [{ label: image[3],
    label_name: { uuid: 'synthetic-base-image', v: image[3], is_desktop: false, chip_corp: 'nvidia', cpu_arch: 'x86' } }] }] }] }]
    : [{ label: 'TensorFlow', children: [] }];
  // 源实例已关机（status 为 shutdown），数据盘扩容 100 GB（与合成克隆对话框写进地址的 expand_size 相同）；新实例运行中。
  const apiInstanceRows = () => [submitSource, ...(orderAccepted() ? [target] : [])].map(instance => ({ uuid: instance.id, region_name: instance.region,
    machine_alias: instance.hostNumber || '923机', snapshot_gpu_alias_name: instance.gpuModel, req_gpu_amount: instance.gpuCount,
    status: instance === submitSource ? 'shutdown' : 'running', expand_data_disk_size: instance === submitSource ? 100 * 1024 ** 3 : 0 }));
  // 快速扫描（接口）：合成的地区列表与主机列表，按页面同样的库存变化返回；只在本测试的合成页面中可见。
  const apiRegions = [...new Set(['北京B区', ...regions])].map((name, index) => ({ region_name: name, region_sign: 'syn-r' + index }));
  const apiSign = name => apiRegions.find(row => row.region_name === name)?.region_sign;
  const apiMachines = () => [
    { machine_id: 'synthetic-other-host', machine_alias: '923机', region_sign: apiSign(target.region), gpu_name: target.gpuModel, gpu_idle_num: 0 },
    { machine_id: submitHostId, machine_alias: target.hostNumber, region_sign: apiSign(target.region), gpu_name: target.gpuModel,
      gpu_idle_num: !apiStockShown || ((clicked > 0 || ordered()) && !stockRestored) ? 0 : initialStock },
    // 替代主机（另一地区或型号）到货后才出现在接口列表里。
    ...(replacement && stockRestored ? [{ machine_id: nextSubmitHostId, machine_alias: replacement.hostNumber,
      region_sign: apiSign(replacement.region), gpu_name: replacement.gpuModel, gpu_idle_num: replacement.gpuCount }] : []),
  ].map(row => ({ gpu_number: 8, on_line: 1, max_instance_num: 8, binding_instance_num: 0, driver_version: driver || '550.54.15', highest_cuda_version: '12.8',
    chip_corp: 'nvidia', cpu_arch: 'x86', max_data_disk_expand_size: 200 * 1024 ** 3, data_disk_expand_price: { daily_price: 7 }, machine_sku_info: [{ current_price: 1800 }], ...row }));
  const apiReply = (route, data) => route.fulfill({ contentType: 'application/json; charset=utf-8', body: JSON.stringify({ code: 'Success', msg: '', data }) });
  const dataFirst = scenario === 'accept-data-first';
  let copyState = copyDataDisk ? dataFirst ? 'complete' : scenario === 'accept-late' ? 'copying' : '' : '';
  let gpuRunning = !copyDataDisk || !['accept-late', 'accept-data-first'].includes(scenario);
  let stockRestored = false, deniedListReads = 0, refreshedAfterClick = false, lateSignalShown = false;
  // 预热流程：首轮接口里目标主机没有空卡（页面照常显示），让程序先预热新建页，下一轮接口才报有卡。
  let apiStockShown = scenario !== 'api-warm';
  // 接口出错一轮（api-retry）：只有第一次接口请求返回 502，之后接口恢复正常。
  let apiFailuresLeft = scenario === 'api-retry' ? 1 : 0;
  // 快速扫描的自动创建任务：首个没找到卡的一轮会试着预热新建页，多打开一次。合成表单（预热流程除外）没有可排序的「空闲GPU」表头，
  // 预热不成，10 分钟内不再试，之后找到卡照常重开新建页。
  const warmTried = mode === 'create' && scanMethod === 'api' ? 1 : 0;
  const getSavedTask = () => JSON.parse(fs.readFileSync(app.store.file, 'utf8')).tasks[0];
  const clickChecks = [];
  const forbidden = async () => { forbiddenCalls++; throw Error('提交回归禁止真实网络请求'); };
  try {
    await context.exposeFunction('recordSyntheticSubmit', form => {
      clicked++;
      // 捕获 DOM 点击当刻的磁盘记录，浏览器事件处理完后再统一断言。
      clickChecks.push({ form, saved: getSavedTask() });
    });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      const html = body => route.fulfill({ contentType: 'text/html; charset=utf-8', body });
      if (url.origin === 'https://www.autodl.com') {
        if (url.pathname === '/create' && route.request().method() === 'GET'
          && route.request().frame().page() === adapter.catalogTab) return html(catalogPage);
        if (scanMethod === 'api' && url.pathname.startsWith('/api/v1/')) {
          apiCalls++;
          assert.equal(route.request().headers().authorization, 'synthetic-login-token', label);
          if (apiFailuresLeft > 0) { apiFailuresLeft--; return route.fulfill({ status: 502, contentType: 'text/plain', body: 'synthetic failure' }); }
          if (url.pathname === '/api/v1/region/list' && route.request().method() === 'GET') return apiReply(route, apiRegions);
          if (url.pathname === '/api/v1/user/machine/list' && route.request().method() === 'POST') {
            const query = route.request().postDataJSON();
            let list = apiMachines().filter(row => query.region_sign_list.includes(row.region_sign) && query.gpu_type_name.includes(row.gpu_name));
            if (query.gpu_idle_type === 'desc') list = list.sort((a, b) => b.gpu_idle_num - a.gpu_idle_num);
            return apiReply(route, { list: list.slice((query.page_index - 1) * query.page_size, query.page_index * query.page_size), result_total: list.length });
          }
          // 接口下单用到的接口：官方镜像菜单（按主机的芯片和架构查询，迁移克隆不读）、实例列表、下单（新建与迁移克隆各用对应页面的那一个）、实例是否存在。
          if (url.pathname === '/api/v1/image/all' && route.request().method() === 'POST') {
            apiImageReads++;
            assert.deepEqual(route.request().postDataJSON(), { cpu_arch: ['x86'], chip_corp: ['nvidia'] }, label);
            return apiReply(route, imageMenu);
          }
          if (url.pathname === '/api/v1/instance' && route.request().method() === 'POST') {
            apiInstanceReads++;
            const query = route.request().postDataJSON(), rows = apiInstanceRows();
            return apiReply(route, { list: rows.slice((query.page_index - 1) * query.page_size, query.page_index * query.page_size), result_total: rows.length });
          }
          if (url.pathname === `/api/v1/order/instance/${mode === 'clone' ? 'clone' : 'create'}/payg` && route.request().method() === 'POST') {
            orderChecks.push({ body: route.request().postDataJSON(), type: route.request().headers()['content-type'], saved: getSavedTask() });
            if (scenario === 'api-order-unclear') return route.fulfill({ status: 502, contentType: 'text/plain', body: 'synthetic order failure' });
            // 被抢：新建用网站认识的库存失败码；克隆页只认充值、实名两种码，其余直接显示返回的说明，这里用真实克隆被抢时页面上的那句话（码是合成的）。
            if (scenario === 'api-order-reject') return route.fulfill({ contentType: 'application/json; charset=utf-8',
              body: JSON.stringify(mode === 'clone' ? { code: 'SyntheticStockChanged', msg: stockChangedMessage, data: null }
                : { code: 'MachineGpuNumUpdateFailed', msg: '该主机空闲GPU数量不足，请更换主机', data: null }) });
            return apiReply(route, target.id);
          }
          if (url.pathname === '/api/v1/instance/exist' && route.request().method() === 'GET')
            return apiReply(route, orderAccepted() && url.searchParams.get('instance_uuid') === target.id);
        }
        const hostRoute = mode === 'create' && /^\/create\/syn-r\d+\/[\w-]+\/\d+\/payg$/.test(url.pathname);
        if (hostRoute) routeLoads++;
        if (url.pathname === (mode === 'create' ? '/create' : '/cloneInstance') || hostRoute) {
          // 镜像标签页可以访问同一路由，但不算重开任务表单。
          const requestPage = route.request().frame().page();
          const mainForm = requestPage === page;
          const imageSync = requestPage === adapter.imageTab;
          if (mainForm) formLoads++;
          const firstForm = scenario.startsWith('list-denied-') || apiOrder || ['accept-stock', 'api-accept', 'api-retry', 'api-warm'].includes(scenario) || dataFirst ? 'accept' : scenario;
          const emptyForm = ['before-count-missing', 'before-count-detached'].includes(scenario) ? 'no-stock-no-count'
            : scenario === 'before-count-reset' ? 'no-stock-reset-count' : 'no-stock';
          const formScenario = !mainForm ? 'accept' : formLoads <= firstLoads ? firstForm : stockRestored ? 'accept' : emptyForm;
          const active = (mainForm && stockRestored && replacement) || target;
          return html(submitFormHtml(mode, formScenario, { target: active, regions, alternate: models.find(model => model !== active.gpuModel),
            image, driver: imageSync && musa ? '2.7.0' : driver, initialStock: active === replacement ? replacement.gpuCount : initialStock, zoneMenu,
            idleSort: scenario === 'api-warm',
            ...(active === replacement ? { hostId: nextSubmitHostId,
              staleHost: replacement.region === target.region && replacement.gpuModel === target.gpuModel ? target : null } : {}) }));
        }
        if (url.pathname === '/console/instance/list') {
          const blockedBaseline = scenario === 'list-denied-before-click' && route.request().frame().page() !== page;
          if (clicked > 0) postClickListReads++;
          if (scenario === 'reject-late-uncertain' && postClickListReads === 2 && route.request().frame().page() !== page) {
            // 对账期间原表单中的现有浮层短暂改文案，第二次列表返回前已消失。
            await page.evaluate(async () => {
              const notice = document.querySelector('.el-notification__content');
              notice.textContent = '请求超时，结果待确认';
              await new Promise(resolve => setTimeout(resolve, 20));
              notice.parentElement.remove();
            });
            lateSignalShown = true;
          }
          const blockedReconcile = clicked > 0 && (scenario === 'list-denied-after-click'
            || (scenario === 'reject-list-denied' && postClickListReads === 2));
          if (blockedBaseline || blockedReconcile) {
            deniedListReads++;
            return route.fulfill({ status: 403, contentType: 'text/html; charset=utf-8',
              body: '<!doctype html><meta charset="utf-8"><h2>无访问权限</h2>' });
          }
          // 下单前列表页是带“更多 → 克隆实例”的源实例；接口下单的场景，克隆页地址带齐克隆下单字段。
          if (mode === 'clone' && !clicked && !ordered()) {
            return html(cloneDialogHtml(submitSource, { regionSlug: 'synthetic-region', orderFields: apiOrder }).replace('<body>', '<body><h2>容器实例</h2>'));
          }
          // 替代候选到货并不等于已创建；首次拒绝的点击不能替替代主机生成新实例。
          const accepted = clickChecks.some(({ form }) => stockRestored ? form.host === nextSubmitHostId
            : ['accept', 'accept-stock', 'accept-data-first', 'api-accept', 'api-retry', 'api-warm'].includes(scenario) && form.host === submitHostId);
          const lateTarget = ['accept-late', 'reject-extra', 'uncertain-late'].includes(scenario) && postClickListReads >= 2;
          const targetInstance = (stockRestored && replacement) || target, created = (clicked > 0 && (accepted || lateTarget)) || orderAccepted();
          const otherModel = clicked > 0 && scenario === 'uncertain-wrong-model' ? alternate : '';
          return html(submitListHtml({ target: created, actual: targetInstance, running: gpuRunning,
            copying: copyState === 'copying', copyComplete: copyState === 'complete', otherModel }));
        }
        if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204, body: '' });
      }
      blocked.push(`${label}: ${url.href}`);
      return route.abort();
    });
    for (const isolated of [context, ui]) {
      isolated.on('page', page => page.on('pageerror', error => errors.push(`${label}: ${error.message}`)));
    }
    // 合成的 AutoDL 页面里放一个假的登录 Token，快速扫描在页面内用它请求合成接口。
    if (scanMethod === 'api') await context.addInitScript(() => { try { localStorage.setItem('token', 'synthetic-login-token'); } catch {} });
    const page = await context.newPage();
    page.setDefaultTimeout(2000);
    // 元素等待保持短超时；隔离 Chromium 的页面导航单独留足时间。
    page.setDefaultNavigationTimeout(15000);
    const adapter = new AutoDLBrowserAdapter(runtimeDir);
    Object.assign(adapter, { context, page, clickOutcomeMs: 900, clickLoadingMs: 2000, clickPollMs: 50, rejectGraceMs: 300, rejectRecheckMs: 120,
      ...(!musa ? { imageOptions: syntheticImageOptions } : {}) });
    adapter.setSession('ready', { checked: true });
    const changeForm = change => page.evaluate(({ change, gpuCount, gpuModel, region }) => {
      const count = document.querySelector('input[name=count][value="' + gpuCount + '"]');
      const button = document.getElementById('submit');
      if (change.stock != null) document.getElementById('stock').textContent = change.stock + ' / 8';
      if (change.count === 'disabled') count.disabled = true;
      if (change.count === 'missing') count.closest('label').remove();
      if (change.count === 'duplicate') count.closest('label').after(count.closest('label').cloneNode(true));
      if (change.count === 'invalid') count.remove();
      if (['reset', 'detached', 'reverted'].includes(change.count)) document.querySelector('input[name=count][value="1"]').checked = true;
      if (change.count === 'reverted') {
        count.addEventListener('change', () => {
          if (change.dropOnCount) document.getElementById('stock').textContent = '1 / 8';
          document.querySelector('input[name=count][value="1"]').checked = true;
        }, { once: true });
      }
      if (change.count === 'detached') {
        count.addEventListener('change', () => {
          document.getElementById('stock').textContent = '1 / 8';
          count.closest('label').remove();
        }, { once: true });
      }
      if (change.table) {
        const body = document.querySelector('table tbody');
        document.getElementById('host-row').remove();
        if (change.table === 'empty') body.replaceChildren();
        if (change.table === 'partial') body.insertRow().insertCell().textContent = '主机信息不完整';
        if (change.table === 'paged') {
          const pages = document.createElement('div'); pages.className = 'el-pagination';
          pages.innerHTML = '<button class="btn-next">下一页</button>'; document.body.append(pages);
        }
      }
      if (change.permission) {
        const notice = document.createElement('h2'); notice.textContent = '无访问权限'; document.body.prepend(notice);
      }
      if (change.button === 'disabled') button.disabled = true;
      if (change.button === 'missing') button.remove();
      if (change.button === 'renamed') button.textContent = '立即创建';
      if (change.button === 'duplicate') button.after(button.cloneNode(true));
      if (change.loading) {
        const mask = document.createElement('p'); mask.className = 'el-loading-mask'; mask.textContent = '正在读取'; document.body.append(mask);
      }
      if (change.model) [...document.querySelectorAll('input[name=model]')].forEach(input => { input.checked = input.value !== gpuModel; });
      if (change.region) [...document.querySelectorAll('input[name=region]')].forEach(input => { input.checked = input.value !== region; });
      if (change.notice) {
        const notice = document.createElement('p'); notice.className = 'el-message'; notice.textContent = change.notice; document.body.append(notice);
      }
    }, { change, gpuCount: target.gpuCount, gpuModel: target.gpuModel, region: target.region });
    const countChange = { 'before-count-disabled': 'disabled', 'before-count-missing': 'missing', 'before-count-detached': 'detached',
      'before-count-reset': 'reverted', 'guard-prepare-count-reset': 'reverted',
       'guard-prepare-count-duplicate': 'duplicate', 'guard-prepare-count-invalid': 'invalid' }[scenario];
    if (countChange) {
      const prepare = adapter.prepare.bind(adapter);
      adapter.prepare = async (...args) => {
        if (!stockRestored) await changeForm({ stock: { missing: 1, disabled: 0, duplicate: 1, invalid: 1 }[countChange], count: countChange,
          dropOnCount: scenario === 'before-count-reset' });
        return prepare(...args);
      };
    }
    const prepareButtonChange = { 'before-prepare-button-disabled': 'disabled', 'before-prepare-button-missing': 'missing' }[scenario];
    if (prepareButtonChange) {
      const getButton = adapter.submitButton.bind(adapter);
      adapter.submitButton = async (...args) => {
        if (!stockRestored) await changeForm({ stock: 0, button: prepareButtonChange });
        return getButton(...args);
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
    const submitChange = {
      'before-submit-button-disabled': { stock: 0, button: 'disabled' },
      'before-submit-button-vanished': { stock: 0, button: 'missing' },
      'before-submit-stock-only': { stock: 1 },
      'before-submit-stock-zero': { stock: 0 },
      'accept-stock': { stock: remainingStock },
      'before-stock-insufficient': { stock: remainingStock },
      'uncertain-stale-notice': { notice: stockChangedMessage },
      'guard-button-renamed': { button: 'renamed' },
      'guard-button-duplicate': { button: 'duplicate' },
      'guard-button-disabled': { button: 'disabled' },
      'guard-loading': { stock: 0, button: 'missing', loading: true },
      'guard-model-reset': { model: true },
      'guard-region-reset': { region: true },
      'guard-count-reset': { count: 'reset' },
      'guard-count-missing': { count: 'missing' },
      'guard-permission': { stock: 0, permission: true },
      'guard-table-empty': { table: 'empty' },
      'guard-table-old': { table: 'old' },
      'guard-table-paged': { table: 'paged' },
      'guard-table-partial': { table: 'partial' },
    }[scenario];
    if (submitChange) {
      const markSignals = adapter.markClickSignals.bind(adapter);
      adapter.markClickSignals = async () => {
        const result = await markSignals();
        assert.equal(getSavedTask().operation?.stage, 'intent', label);
        if (!stockRestored) await changeForm(submitChange);
        return result;
      };
    }
    if (scenario === 'uncertain-button-replaced') {
      const submit = adapter.submit.bind(adapter);
      adapter.submit = async (task, quote, mark, ...rest) => {
        let replace;
        try {
          return await submit(task, quote, () => {
            mark();
            replace = page.evaluate(() => {
              const original = document.getElementById('submit');
              const sameName = original.cloneNode(true);
              sameName.onclick = original.onclick;
              original.replaceWith(sameName);
            });
            replace.catch(() => {});
          }, ...rest);
        } finally { await replace; }
      };
    }
    if (scenario === 'reject-late-progress') {
      const clickOutcome = adapter.clickOutcome.bind(adapter);
      adapter.clickOutcome = async (...args) => {
        const outcome = await clickOutcome(...args);
        assert.equal(outcome.kind, 'rejected', label);
        // 超过拒绝观察窗之后，原表单才显示受理；不能只凭先到的库存提示重租。
        await changeForm({ notice: '平台已受理，正在创建实例，请稍候' });
        lateSignalShown = true;
        return outcome;
      };
    }
    if (scenario === 'uncertain-same-url-reload') {
      const clickSignals = adapter.clickSignals.bind(adapter);
      adapter.clickSignals = async () => {
        const result = await clickSignals();
        if (!refreshedAfterClick && result.toasts.length) {
          refreshedAfterClick = true;
          // 先观测到本次提示，再在拒绝观察窗内以相同地址替换文档。
          await page.reload({ waitUntil: 'domcontentloaded' });
        }
        return result;
      };
    }
    app = createApplication({ runtimeDir, startEngine: false, adapters: { autodl: adapter },
      aiOptions: { fetchImpl: forbidden }, walletOptions: { fetchImpl: forbidden }, notifierOptions: { fetchImpl: forbidden } });
    seedGpuCatalog(app.store, { checkedAt: Date.now(), regions: catalogRegions });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${app.server.address().port}`;
    await ui.route('**/*', route => {
      if (new URL(route.request().url()).origin === base) return route.continue();
      blocked.push(`${label}: ${route.request().url()}`);
      return route.abort();
    });
    const { page: dashboard, id } = await startSyntheticTask(ui, base, label, mode, copyDataDisk, { target, models, regions, image, musa, scanMethod });
    // 快速扫描要在已打开的 AutoDL 页面里发请求：先停在合成实例列表页。
    if (scanMethod === 'api') await page.goto('https://www.autodl.com/console/instance/list');
    const task = app.store.get(id), { engine, store } = app;
    assert.deepEqual(getSavedTask().config, task.config, label);
    const observed = () => `${label}: ${task.logs.map(log => log.message).join(' | ')}`;
    // 预热没成的记录（合成表单没有可排序的「空闲GPU」表头）：试过一次后 10 分钟内不再试，所以最多一条。
    const warmNotes = () => task.logs.filter(log => /新建页上没有可排序的「空闲GPU」表头，没有预热，10 分钟内不再预热/.test(log.message)).length;
    let clockOffset = 0;
    const clock = () => Date.now() + clockOffset;
    engine.clock = store.clock = clock;
    engine.random = () => 0;
    const tickDue = async () => { clockOffset += Math.max(0, task.nextCheckAt - clock() + 1); await engine.tick(); };
    const card = dashboard.locator('#tasks .task-card').filter({ has: dashboard.locator(`[data-detail="${id}"]`) });
    const listState = state => card.getByText(state, { exact: true }).waitFor({ state: 'visible' });
    const notices = event => store.data.notifications.filter(n => n.taskId === id && n.event === event);
    const verifyCompleted = async ({ delayedInstance = false, expectedClicks = 1 } = {}) => {
      assert.equal(task.operation?.stage, 'accepted', observed());
      assert.equal(task.operation?.receipt?.instanceId, delayedInstance ? null : target.id, label);
      assert.equal(getSavedTask().operation.receipt.initialInstance, undefined, label);
      assert.equal(notices('submitted').length, 1, label);
      assert.match(notices('submitted')[0].message, delayedInstance ? /等待实例列表出现目标/ : /已找到目标实例/);
      // 复制数据盘的克隆：目标 GPU 实例一运行任务就完成，不等「正在拷贝数据盘」出现（它可能很快消失或没被检查到），也不要人工核验。
      // 先确认数据盘复制完成（accept-data-first），或目标出现时仍在开机、显示复制中（accept-late）时，才先停在「验证实例与数据」。
      if (dataFirst || delayedInstance) {
        assert.equal(task.state, 'verifying', observed());
        await listState('验证实例与数据');
      }
      if (dataFirst) {
        assert.equal(task.result?.running, false, label);
        assert.equal(task.result?.copyEvidence, 'platform', label);
        assert.match(task.lastProgress, /GPU 运行状态待确认.*数据盘复制已确认完成/);
        await card.getByText(task.lastProgress, { exact: true }).waitFor({ state: 'visible' });
        assert.equal(notices('data-copied').length, 1, label);
        assert.equal(notices('gpu-running').length, 0, label);
        assert.equal(notices('completed').length, 0, label);
        copyState = ''; // 完成提示消失，但此前已为同一个目标确认过。
        gpuRunning = true;
        await tickDue();
      } else if (delayedInstance) {
        // 先看到目标和拷盘，未看到运行；不能把找到实例或拷盘本身当成 GPU 已运行。
        assert.equal(notices('gpu-running').length, 0, label);
        await tickDue();
        assert.equal(task.operation.receipt.instanceId, target.id, label);
        if (copyDataDisk) {
          assert.equal(task.result?.running, false, label);
          assert.match(task.lastProgress, /已找到目标实例.*GPU 运行状态待确认.*数据盘复制中/);
          await card.getByText(task.lastProgress, { exact: true }).waitFor({ state: 'visible' });
          assert.equal(notices('gpu-running').length, 0, label);
          assert.equal(notices('completed').length, 0, label);
          // 目标 GPU 运行：任务立即完成，不等数据盘复制结束，也不要人工核验。
          gpuRunning = true;
          await tickDue();
          assert.equal(task.lastProgress, '目标 GPU 实例已运行，数据盘正在复制', observed());
        }
      } else if (apiOrder) {
        // 接口下单后不读实例列表页（已用接口确认实例存在），首次对账在下一轮：此前仍是「验证实例与数据」，不报完成。
        assert.equal(task.state, 'verifying', observed());
        assert.match(task.lastProgress, /GPU 运行状态待确认/);
        assert.equal(notices('completed').length, 0, label);
        await listState('验证实例与数据');
        await tickDue();
      }
      assert.equal(task.state, 'completed', observed());
      assert.equal(task.result?.id, target.id, label);
      assert.equal(task.result?.gpuVerified, true, label);
      assert.equal(notices('completed').length, 1, label);
      assert.equal(notices('gpu-running').length, 0, label);
      assert.equal(notices('data-copied').length, dataFirst ? 1 : 0, label);
      // 目标 GPU 运行就完成：看到复制中写「正在复制」，没看到写「可能已经拷完」；都提醒复制完成前别写目标数据盘、别动源实例。
      if (copyDataDisk) {
        if (dataFirst) {
          assert.equal(task.lastProgress, '数据盘复制完成，目标 GPU 实例已运行', observed());
          assert.match(notices('completed')[0].message, /^数据盘复制完成，目标 GPU 实例已运行。实例 ID：/);
        } else if (delayedInstance) {
          assert.match(notices('completed')[0].message,
            /^目标 GPU 实例已运行，数据盘正在复制。实例 ID：.*「正在拷贝数据盘」消失前）不要写入目标数据盘，也不要开机或改动源实例/);
        } else {
          assert.equal(task.lastProgress, '目标 GPU 实例已运行；实例列表没有显示「正在拷贝数据盘」，可能已经拷完', observed());
          assert.match(notices('completed')[0].message,
            /^目标 GPU 实例已运行；实例列表没有显示「正在拷贝数据盘」，可能已经拷完。实例 ID：.*数据盘复制完成前（AutoDL 实例列表上的「正在拷贝数据盘」消失前）不要写入目标数据盘，也不要开机或改动源实例/);
        }
      }
      assert.equal(clicked, expectedClicks, label);
      await listState('已完成');
    };
    await engine.tick();
    if (alternate) {
      assert.ok(task.lastScan.summary.includes(regions[0] + ' / ' + alternate), observed());
      assert.deepEqual([task.lastScan.candidate.region, task.lastScan.candidate.gpuModel], [target.region, target.gpuModel], label);
    }
    if (scenario === 'incompatible-musa') {
      assert.equal(task.state, 'watching', observed());
      assert.equal(getSavedTask().operation, null, label);
      assert.equal(task.lastScan.candidate, null, label);
      assert.equal(clicked, 0, label);
      await listState('监测库存');
    } else if (scenario === 'list-denied-before-click') {
      assert.ok(deniedListReads > 0, label);
      assert.equal(task.state, 'attention', observed());
      assert.match(task.lastError, /无法读取 AutoDL 普通容器实例列表/);
      assert.equal(getSavedTask().operation, null, label);
      assert.equal(clicked, 0, label);
      await listState('需要处理');
    } else if (scenario === 'list-denied-after-click') {
      assert.ok(deniedListReads > 0, label);
      assert.equal(task.state, 'verifying', observed());
      const accepted = structuredClone(getSavedTask().operation);
      assert.equal(accepted.stage, 'accepted', label);
      assert.equal(accepted.receipt.evidence, 'accepted-navigation-only', label);
      assert.equal(accepted.receipt.instanceId, null, label);
      await tickDue();
      assert.equal(task.state, 'reconciling', observed());
      assert.match(task.lastError, /无法读取 AutoDL 普通容器实例列表/);
      await tickDue();
      assert.deepEqual(getSavedTask().operation, accepted, label);
      assert.equal(clicked, 1, label);
      assert.equal(formLoads, 1, label);
      await listState('等待绑定核对');
    } else if (scenario.startsWith('guard-')) {
      const diagnostic = { 'guard-button-renamed': /没有.*创建并开机/, 'guard-button-duplicate': /2 个.*创建并开机/,
        'guard-button-disabled': /创建并开机.*不可用/, 'guard-loading': /仍在加载/, 'guard-model-reset': /型号筛选/,
        'guard-region-reset': /地区选择/, 'guard-count-reset': /GPU 卡数/, 'guard-count-missing': /GPU 卡数/,
        'guard-prepare-count-reset': /未能选中/, 'guard-prepare-count-duplicate': /无法唯一定位选项/,
        'guard-prepare-count-invalid': /单选控件无法核实/,
        'guard-permission': /资源表单不可访问或权限不足/, 'guard-table-empty': /无法在当前资源表唯一核实/,
        'guard-table-old': /无法在当前资源表唯一核实/, 'guard-table-paged': /无法在当前资源表唯一核实/,
        'guard-table-partial': /无法在当前资源表唯一核实/ }[scenario];
      assert.match(task.lastError || '', diagnostic, observed());
      assert.equal(task.raceLosses || 0, 0, observed());
      assert.equal(getSavedTask().operation, null, label);
      assert.equal(clicked, 0, label);
    } else if (scenario.startsWith('before')) {
      assert.equal(task.state, 'watching', observed());
      assert.equal(getSavedTask().operation, null, label);
      assert.equal(task.raceLosses, 1, label);
      assert.equal(task.lastError, null, observed());
      assert.ok(task.hostCooldowns?.some(host => host.hostNumber === target.hostNumber), observed());
      const emptyRounds = ['before-count-missing', 'before-count-detached', 'before-count-reset', 'before-submit-stock-zero'].includes(scenario) ? 2 : 1;
      // 读页面：每轮空检查都要重开创建页。快速扫描：空轮只读接口，没有合格主机就不打开创建页（新建任务首个空轮试着预热一次，见 warmTried）。
      const apiScan = scanMethod === 'api';
      for (let round = 1; round <= emptyRounds; round++) {
        const apiBefore = apiCalls;
        await tickDue();
        assert.equal(formLoads, apiScan ? firstLoads + warmTried : 1 + round, label);
        if (apiScan) assert.ok(apiCalls > apiBefore, label);
        assert.equal(task.state, 'watching', observed());
        assert.equal(task.lastError, null, observed());
        assert.equal(task.raceLosses, 1, observed());
        assert.equal(getSavedTask().operation, null, label);
        assert.equal(clicked, 0, label);
      }
      assert.equal(warmNotes(), warmTried, observed());
      await listState('监测库存');
      if (replacement) {
        stockRestored = true;
        await tickDue();
        assert.equal(formLoads, apiScan ? firstLoads + warmTried + 1 : 2 + emptyRounds, label);
        assert.ok(task.hostCooldowns.some(host => host.hostNumber === target.hostNumber), observed());
        assert.deepEqual([task.lastScan.candidate.region, task.lastScan.candidate.gpuModel, task.lastScan.candidate.number],
          [replacement.region, replacement.gpuModel, replacement.hostNumber], label);
        await verifyCompleted();
      }
    } else if (apiOrder) {
      // 接口下单：不打开新建页或克隆页提交（迁移克隆只有首轮走菜单打开克隆页读源实例那一次），意图落盘后只发一次下单请求；请求体与网站新建页、克隆页一致。
      assert.equal(clicked, 0, label); assert.equal(formLoads, mode === 'clone' ? 1 : 0, observed()); assert.equal(routeLoads, 0, label);
      assert.equal(orderChecks.length, 1, observed());
      const [{ body, type, saved }] = orderChecks;
      assert.match(type || '', /^application\/json/, label);
      assert.equal(saved.operation?.stage, 'click_started', label);
      assert.deepEqual(saved.operation.baselineIds, [submitSource.id], label);
      assert.deepEqual([saved.operation.quote.method, saved.operation.quote.host.number, saved.operation.quote.gpuCount],
        ['api', target.hostNumber, target.gpuCount], label);
      if (mode === 'clone') {
        // 迁移克隆：instance_uuid 为源实例，源实例字段取自克隆页地址；复制数据盘时扩容到源数据盘的 100 GB（按字节），不转自定义服务地址；不读镜像菜单。
        const expand = copyDataDisk ? 100 * 1024 ** 3 : 0;
        assert.deepEqual(body, { instance_uuid: submitSource.id, instance_info: { machine_id: submitHostId, charge_type: 'payg', req_gpu_amount: target.gpuCount,
          base_image_uuid: 'synthetic-image', instance_name: '', private_image_uuid: '', reproduction_uuid: '', cg_application_uuid: '',
          cg_application_info: SYNTHETIC_APP_INFO, expand_data_disk: expand, copy_data_disk_after_clone: copyDataDisk,
          keep_src_user_service_address_after_clone: false, reproduction_id: 0, ft_sparse: false },
          price_info: { coupon_id_list: [], machine_id: submitHostId, charge_type: 'payg', duration: 1, num: target.gpuCount, expand_data_disk: expand } }, label);
        assert.deepEqual([saved.operation.quote.copyDataDisk, saved.operation.quote.extraDiskGB], [copyDataDisk, copyDataDisk ? 100 : 0], label);
        assert.equal(apiImageReads, 0, label);
        assert.match(observed(), /接口下单准备用时 \d+\.\d 秒（读实例列表 \d+\.\d）/);
      } else {
        assert.deepEqual(body, { instance_info: { machine_id: submitHostId, charge_type: 'payg', req_gpu_amount: target.gpuCount,
          base_image_uuid: 'synthetic-base-image', private_image_uuid: '', reproduction_uuid: '', cg_application_uuid: '',
          cg_application_info: { image_name: '', current_version_id: 0, current_version: '', image_id: 0 }, instance_name: '', expand_data_disk: 0, reproduction_id: 0 },
          price_info: { coupon_id_list: [], machine_id: submitHostId, charge_type: 'payg', duration: 1, num: target.gpuCount, expand_data_disk: 0 } }, label);
        assert.match(observed(), /接口下单准备用时 \d+\.\d 秒（镜像 \d+\.\d、读实例列表 \d+\.\d）/);
      }
      if (scenario === 'api-order') {
        assert.match(observed(), new RegExp((mode === 'clone' ? '克隆' : '新建')
          + '请求已通过接口提交（本轮开始到下单 \\d+\\.\\d 秒）；已找到目标实例 syntheticnew-abc123（AutoDL 已确认实例存在）'));
        await verifyCompleted({ expectedClicks: 0 });
      } else if (scenario === 'api-order-reject') {
        // 平台拒绝（新建返回库存失败码，克隆返回库存已变的说明）：两次读实例列表都没有新实例才算未创建，这台主机暂不选，继续监测，不再下单。
        assert.equal(task.state, 'watching', observed()); assert.equal(task.operation, null, label); assert.equal(task.raceLosses, 1, label);
        assert.equal(apiInstanceReads, 3, label);
        assert.match(task.submitRejections[0].message, mode === 'clone' ? new RegExp(stockChangedMessage) : /该主机空闲GPU数量不足，请更换主机/);
        assert.ok(task.hostCooldowns?.some(host => host.hostNumber === target.hostNumber), observed());
        await tickDue();
        assert.equal(task.state, 'watching', observed()); assert.equal(orderChecks.length, 1, label);
        await listState('监测库存');
      } else {
        // 结果不明：保留提交记录，约 2 分钟后只读核对实例列表；没有新实例时等待绑定核对，不再次下单。
        assert.equal(task.state, 'verifying', observed());
        assert.equal(getSavedTask().operation?.stage, 'click_started', label);
        assert.match(observed(), /下单后结果暂不明确（本轮开始到下单 \d+\.\d 秒）/);
        store.patch(task, { operation: { ...task.operation, clickedAt: Date.now() - 2 * 60000 - 1000 } });
        await tickDue();
        assert.equal(task.state, 'reconciling', observed());
        await tickDue();
        assert.equal(getSavedTask().operation?.stage, 'click_started', label);
        assert.equal(orderChecks.length, 1, label);
        await listState('等待绑定核对');
      }
    } else if (scenario === 'api-accept') {
      // 接口发现候选后打开普通创建页准备提交（只列一台主机的地址会隐藏筛选），不翻页读列表；迁移克隆打开克隆页。
      assert.match(task.logs.map(log => log.message).join(' | '), /完整检查（接口）.*找到合格候选/, observed());
      assert.equal(routeLoads, 0, label); assert.equal(formLoads, firstLoads, label); assert.ok(apiCalls >= 2, label);
      // 这个场景的克隆页地址没有克隆下单字段：接口下单什么都没发，写明缺哪几个后在克隆页提交。
      if (mode === 'clone') assert.match(observed(), /接口下单本轮用不上（克隆页地址缺少 cg_application_uuid、reproduction_id），改在页面提交/);
      await verifyCompleted();
      assert.equal(new URL(clickChecks[0].form.href).pathname, mode === 'clone' ? '/cloneInstance' : '/create', label);
    } else if (scenario === 'api-warm') {
      // 新建页预热：首轮接口没有空卡，程序打开新建页选好筛选后留着；有卡的一轮沿用这页，不再打开页面，
      // 按「空闲GPU」重新排序（让页面重新取列表）后找主机、核对并提交。
      assert.equal(task.state, 'watching', observed()); assert.equal(clicked, 0, label); assert.equal(formLoads, 1, label);
      assert.match(task.lastScan.summary, /；已预热新建页（用时 \d+\.\d 秒）：找到卡后直接在这页核对并提交$/, observed());
      assert.equal(adapter.warm?.taskId, id, label);
      apiStockShown = true;
      await tickDue();
      assert.match(observed(), /配置核验用时 \d+\.\d 秒（沿用预热页面 \d+\.\d、/);
      assert.equal(formLoads, 1, label); assert.equal(routeLoads, 0, label); assert.equal(adapter.warm, null, label);
      await verifyCompleted();
      assert.equal(new URL(clickChecks[0].form.href).pathname, '/create', label);
    } else if (scenario === 'api-retry') {
      // 接口出错：快速扫描只用接口，这一轮不扫描、不改读页面，日志写明原因；不点击，也不转人工处理。
      assert.equal(task.state, 'watching', observed()); assert.equal(clicked, 0, label); assert.equal(getSavedTask().operation, null, label);
      assert.equal(task.lastError, '快速扫描本轮没读出主机列表（地区列表：接口返回 HTTP 502），不改读页面；下一轮继续用接口读', observed());
      assert.equal(task.errors, 1, label); assert.equal(notices('attention').length, 0, label);
      // 新建任务不打开新建页；迁移克隆只有读源实例那一次（走菜单打开克隆页）。这一轮只请求了一次接口（地区列表）。
      assert.equal(formLoads, mode === 'clone' ? 1 : 0, label); assert.equal(routeLoads, 0, label); assert.equal(apiCalls, 1, label);
      // 引擎按出错退避后的下一轮照常用接口读，找到卡后照常提交并完成。
      await tickDue();
      assert.match(observed(), /完整检查（接口）.*找到合格候选/);
      assert.equal(routeLoads, 0, label); assert.equal(formLoads, firstLoads, label); assert.ok(apiCalls >= 3, label);
      await verifyCompleted();
      assert.equal(new URL(clickChecks[0].form.href).pathname, mode === 'clone' ? '/cloneInstance' : '/create', label);
    } else if (scenario === 'api-reject') {
      // 点击后平台提示库存已变：确认没建成后回到监测；接口继续扫描，库存为 0 时不再点击。
      assert.equal(task.state, 'watching', observed());
      assert.equal(task.operation, null, label);
      assert.equal(task.raceLosses, 1, label);
      assert.equal(postClickListReads, 2, label);
      assert.match(task.submitRejections[0].message, new RegExp(stockChangedMessage));
      const before = apiCalls;
      await tickDue();
      assert.ok(apiCalls > before, label);
      assert.equal(task.state, 'watching', observed()); assert.equal(clicked, 1, label);
      assert.equal(routeLoads, 0, label); assert.equal(formLoads, firstLoads + warmTried, label); assert.equal(warmNotes(), warmTried, observed());
      assert.match(task.lastScan.summary, /检查（接口/, observed());
      await listState('监测库存');
    } else if (scenario.startsWith('accept')) {
      await verifyCompleted({ delayedInstance: scenario === 'accept-late' });
    } else if (scenario === 'reject' || scenario === 'reject-recover') {
      assert.equal(task.state, 'watching', observed());
      assert.equal(task.operation, null, label);
      assert.equal(task.raceLosses, 1, label);
      assert.equal(postClickListReads, 2, label);
      assert.match(task.submitRejections[0].message, new RegExp(stockChangedMessage));
      // 读页面：空检查要重开创建页。快速扫描：空轮只读接口，没有合格主机就不打开创建页（新建任务首个空轮试着预热一次，见 warmTried）。
      const apiRound = scanMethod === 'api', apiBefore = apiCalls;
      await tickDue();
      assert.equal(formLoads, apiRound ? firstLoads + warmTried : 2, label);
      if (apiRound) assert.ok(apiCalls > apiBefore, label);
      assert.equal(warmNotes(), warmTried, observed());
      assert.equal(task.state, 'watching', observed());
      assert.equal(clicked, 1, label);
      await listState('监测库存');
      if (replacement) {
        stockRestored = true;
        await tickDue();
        assert.equal(formLoads, apiRound ? firstLoads + warmTried + 1 : 3, label);
        assert.deepEqual([task.lastScan.candidate.region, task.lastScan.candidate.gpuModel, task.lastScan.candidate.number],
          [replacement.region, replacement.gpuModel, replacement.hostNumber], label);
        await verifyCompleted({ expectedClicks: 2 });
      }
    } else {
      assert.equal(task.state, 'verifying', observed());
      assert.equal(getSavedTask().operation?.stage, 'click_started', label);
      const lateReject = ['reject-late-progress', 'reject-late-uncertain'].includes(scenario);
      const blockedBinding = lateReject || ['reject-extra', 'reject-list-denied'].includes(scenario);
      assert.equal(task.operation.noAutoBind === true, blockedBinding, label);
      assert.equal(getSavedTask().operation.noAutoBind === true, blockedBinding, label);
      assert.equal(postClickListReads, blockedBinding && scenario !== 'reject-late-progress' ? 2 : 0, label);
      if (lateReject) assert.ok(lateSignalShown, label);
      if (scenario === 'reject-list-denied') assert.equal(deniedListReads, 1, label);
      if (scenario === 'uncertain-stale-notice') assert.match(observed(), /页面上没有新出现的提示/);
      if (scenario === 'uncertain-other-notice') assert.match(observed(), /请查看平台订单详情/);
      // 任务调度用测试时钟，适配器读实际时钟。为临时记录模拟等待满两分钟。
      // 结果不明后核对实例列表时目标才出现（克隆复制数据盘时列表显示正在拷贝）：GPU 已在运行，任务当场完成，不等复制结束。
      if (scenario === 'uncertain-late' && copyDataDisk) copyState = 'copying';
      store.patch(task, { operation: { ...task.operation, clickedAt: Date.now() - 2 * 60000 - 1000 } });
      await tickDue();
      if (scenario === 'uncertain-late') {
        assert.equal(task.operation.receipt?.instanceId, target.id, observed());
        assert.equal(task.state, 'completed', observed());
        assert.equal(task.lastProgress, copyDataDisk ? '目标 GPU 实例已运行，数据盘正在复制'
          : mode === 'clone' ? '系统盘克隆完成，目标 GPU 实例已运行（未复制数据盘）' : '目标 GPU 实例已运行', observed());
        await listState('已完成');
      } else {
        assert.equal(task.state, 'reconciling', observed());
        assert.equal(task.operation.receipt?.instanceId, undefined, label);
        await tickDue();
        assert.equal(getSavedTask().operation?.stage, 'click_started', label);
        await listState('等待绑定核对');
      }
      assert.equal(refreshedAfterClick, scenario === 'uncertain-same-url-reload', label);
      assert.equal(formLoads, refreshedAfterClick ? 2 : 1, label);
      assert.equal(task.raceLosses || 0, 0, label);
      assert.equal(clicked, scenario === 'uncertain-button-replaced' ? 0 : 1, label);
    }
    for (const [{ form, saved }, index] of clickChecks.map((entry, index) => [entry, index])) {
      assert.equal(saved.operation?.stage, 'click_started', label);
      assert.deepEqual(saved.operation.baselineIds, [submitSource.id], label);
      const quote = saved.operation.quote;
      const expected = scenario === 'reject-recover' && index === 0 ? target : replacement || target;
      assert.deepEqual([quote.host.region, quote.host.gpuModel, quote.gpuCount, quote.host.number],
        [expected.region, expected.gpuModel, expected.gpuCount, expected.hostNumber], label);
      assert.deepEqual([form.region, form.models, form.count, form.host],
        [expected.region, [expected.gpuModel], expected.gpuCount, expected === replacement ? nextSubmitHostId : submitHostId], label);
      // 专区只有一个型号时，点击当刻“全部”随唯一型号保持勾选（页面的正常状态，Issue #2）；其他页面没有“全部”。
      assert.equal(form.allModels, zoneMenu ? true : null, label);
      // 只有预热流程的合成表单带「空闲GPU」表头：沿用预热页面时点一次降序箭头（预热时没有排序），让页面重新取列表。
      assert.deepEqual(form.sorts, scenario === 'api-warm' ? ['descending'] : null, label);
      if (scenario === 'accept-stock') assert.equal(form.stock, remainingStock + ' / 8', label);
      if (mode === 'create') assert.equal(form.image, image.join(' / '), label);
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
    // 快速扫描：只有 api-order 场景用接口下单；其余场景的合成新建菜单里没有任务的镜像、克隆页地址缺克隆下单字段，程序写明原因后在页面提交。
    if (!apiOrder) assert.equal(orderChecks.length, 0, label);
    if (scanMethod === 'api' && clicked > 0) assert.match(observed(), /接口下单本轮用不上（[^）]+），改在页面提交/);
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
  for (const mode of ['accept', 'toast', 'notify', 'dialog', 'stale', 'stale-repeat', 'info', 'custom', 'formerror', 'loading', 'progress-overlap', 'progress-grace', 'detail', 'network', 'network-overlap', 'stock-changed', 'stock-timeout', 'stock-pending-result']) {
    await main.goto('https://www.autodl.com/create?mode=' + mode);
    const form = await adapter.captureResourceForm();
    const attemptId = await adapter.markClickSignals();
    const button = await main.locator('#submit').elementHandle();
    await adapter.bindClickSignals(form, attemptId, button);
    await button.click();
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
      } else if (snapshot.processing) await main.evaluate(() => document.getElementById('synthetic-progress')?.remove());
      return snapshot;
    };
    try { outcomes[mode] = await adapter.clickOutcome(form, attemptId); }
    finally { adapter.clickSignals = readSignals; await adapter.clearClickSignals(main); await button.dispose(); }
  }
  assert.deepEqual(outcomes.accept, { kind: 'accepted' });
  assert.deepEqual(outcomes.toast, { kind: 'rejected', message: 'GPU资源不足，请稍后再试' });
  assert.deepEqual(outcomes.notify, { kind: 'rejected', message: '该主机已租满，请更换主机重新创建实例' });
  assert.deepEqual(outcomes['stock-changed'], { kind: 'rejected', message: 'GPU库存发生变更，请刷新后重新选择' });
  for (const mode of ['stock-timeout', 'stock-pending-result']) {
    assert.equal(outcomes[mode].kind, 'unknown', mode);
    assert.equal(outcomes[mode].uncertain, true, mode);
  }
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

  // Issue #3：“已租满”之后页面别处出现加载遮罩（未盖住提交按钮）时等它消失，再两次读实例列表；盖住按钮或全屏遮罩不等待。
  {
    await main.goto('https://www.autodl.com/create?mode=notify');
    const form = await adapter.captureResourceForm();
    const attemptId = await adapter.markClickSignals();
    const button = await main.locator('#submit').elementHandle();
    await adapter.bindClickSignals(form, attemptId, button);
    await button.click();
    const saved = { rejectRecheckMs: adapter.rejectRecheckMs, rejectSettleMs: adapter.rejectSettleMs };
    try {
      const outcome = await adapter.clickOutcome(form, attemptId);
      assert.deepEqual(outcome, { kind: 'rejected', message: '该主机已租满，请更换主机重新创建实例' });
      // Element 加载遮罩只有转圈图标、没有文字，不会被当成新提示。
      const mask = (style, className = 'el-loading-mask') => main.evaluate(([style, className]) => {
        document.getElementById('synthetic-mask')?.remove();
        const node = document.createElement('div'); node.id = 'synthetic-mask'; node.className = className; node.style.cssText = style;
        node.innerHTML = '<div class="el-loading-spinner"><svg viewBox="0 0 50 50" width="20" height="20"><circle cx="25" cy="25" r="20" fill="none"></circle></svg></div>';
        document.body.append(node);
      }, [style, className]);
      const blockers = async () => adapter.rejectionBlockers(form, attemptId, await adapter.clickSignals(main));
      const aside = 'position:fixed;left:0;top:400px;width:300px;height:100px';
      await mask(aside);
      assert.deepEqual(await blockers(), ['页面仍在加载（遮罩未盖住提交按钮）']);
      await mask('position:fixed;left:0;top:0;width:100%;height:100%');
      assert.deepEqual(await blockers(), ['提交按钮仍在加载']);
      await mask('position:fixed;left:0;top:400px;width:20px;height:20px', 'el-loading-mask is-fullscreen');
      assert.deepEqual(await blockers(), ['提交按钮仍在加载']);
      Object.assign(adapter, { rejectRecheckMs: 100, rejectSettleMs: 5000 });
      const task = { config: { gpuModel: 'RTX 4090', gpuModels: ['RTX 4090'] } };
      const quote = { baselineIds: ['synthetic01-abc123', 'synthetic02-abc123', 'synthetic03-abc123'] };
      await mask(aside);
      await main.evaluate(() => setTimeout(() => document.getElementById('synthetic-mask')?.remove(), 600));
      await assert.rejects(adapter.confirmNotCreated(task, quote, outcome.message, { form, attemptId }), error => error.code === 'SUBMIT_REJECTED' && error.notCreated === true);
      // 遮罩一直不消失：等满上限后保留提交记录，诊断写明原因。
      adapter.rejectSettleMs = 600;
      await mask(aside);
      await assert.rejects(adapter.confirmNotCreated(task, quote, outcome.message, { form, attemptId }),
        error => error.code === 'SUBMIT_UNCLEAR' && error.noAutoBind === true && /页面仍在加载/.test(error.message));
      assert.equal(context.pages().length, 1);
    } finally {
      Object.assign(adapter, saved);
      await adapter.clearClickSignals(main); await button.dispose();
    }
  }

  // 找不到“创建并开机”时列出页面上的按钮文字。
  await main.goto('https://www.autodl.com/create?mode=nobutton');
  await assert.rejects(adapter.submitButton(), error => error.code === 'SUBMIT_DOM' && error.message.includes('立即创建'));
  assert.equal((await adapter.submitButton({ race: false }).catch(error => error)).code, 'SUBMIT_DOM');
  await main.goto('https://www.autodl.com/create?mode=accept');
  assert.equal(await (await adapter.submitButton()).count(), 1);
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-submit-flow-'));
  const modes = ['create', 'clone'];
  const scenarios = ['accept', 'accept-late', 'before', 'before-missing', 'before-count-disabled', 'before-prepare-button-disabled',
    'before-submit-missing', 'before-submit-button-disabled', 'reject', 'uncertain', 'uncertain-late', 'reject-extra',
    'list-denied-before-click', 'list-denied-after-click', 'before-count-missing', 'before-count-detached', 'before-prepare-button-missing',
    'before-submit-button-vanished', 'before-submit-stock-only', 'before-count-reset', 'guard-button-renamed', 'guard-button-duplicate',
    'guard-button-disabled', 'guard-loading', 'guard-model-reset', 'guard-region-reset', 'before-submit-stock-zero',
    'guard-count-reset', 'guard-count-missing', 'guard-permission', 'guard-table-empty', 'guard-table-old', 'guard-table-paged', 'guard-table-partial',
    'guard-prepare-count-reset', 'guard-prepare-count-duplicate', 'guard-prepare-count-invalid',
    'uncertain-stale-notice', 'uncertain-other-notice', 'uncertain-loading-mask',
    'uncertain-same-url-reload', 'reject-list-denied', 'reject-late-progress', 'reject-late-uncertain', 'uncertain-button-replaced'];
  const recoveries = new Set(['before-count-disabled', 'before-prepare-button-disabled', 'before-submit-button-disabled',
    'before-count-missing', 'before-count-detached', 'before-prepare-button-missing', 'before-submit-button-vanished',
    'before-submit-stock-only', 'before-submit-stock-zero', 'before-count-reset']);
  const musaOptions = { target: { ...submitTarget, region: '摩尔线程专区', gpuModel: 'MTT S4000' }, image: [...submitImage.slice(0, 3), '3.1.0'] };
  const extra = [
    ['create', 'accept', { regions: ['北京B区', '西北B区'], alternate: 'L20' }],
    ['create', 'uncertain-wrong-model', { regions: ['北京B区', '西北B区'], alternate: 'L20' }],
    ['clone', 'accept', { alternate: 'L20' }],
    ['clone', 'accept-data-first', {}],
    ['create', 'before-submit-stock-only', { regions: ['北京B区', '西北B区'], recoverTo: { region: '北京B区' } }],
    ['clone', 'before-submit-stock-only', { alternate: 'L20', recoverTo: { gpuModel: 'L20' } }],
    ['create', 'accept', { target: { ...submitTarget, region: 'V100专区', gpuModel: 'V100' } }],
    ['create', 'accept', { target: { ...submitTarget, region: 'A800专区', gpuModel: 'A800 80GB' } }],
    ['create', 'accept', { ...musaOptions, driver: '2.7.0' }],
    ['create', 'incompatible-musa', { ...musaOptions, driver: '5.2.0-server' }],
    // 专区只有一个型号、“全部”随它联动（AutoDL 实际规则，Issue #2）：A800 专区新建；摩尔线程专区同步 MUSA 镜像并新建，驱动不符时不点击。
    ['create', 'accept', { target: { ...submitTarget, region: 'A800专区', gpuModel: 'A800-80GB' }, zoneMenu: true }],
    ['create', 'accept', { ...musaOptions, driver: '2.7.0', zoneMenu: true }],
    ['create', 'incompatible-musa', { ...musaOptions, driver: '5.2.0-server', zoneMenu: true }],
    ['create', 'api-accept', { scanMethod: 'api' }],
    ['create', 'api-accept', { scanMethod: 'api', regions: ['北京B区', '西北B区'], alternate: 'L20' }],
    ['create', 'api-reject', { scanMethod: 'api' }],
    // 接口出错一轮：快速扫描只用接口，这一轮不扫描、不改读页面，下一轮照常用接口读并提交。
    ['create', 'api-retry', { scanMethod: 'api' }],
    // 新建页预热：没找到卡的一轮预热新建页，有卡时沿用这页按空闲重新排序后提交，不再打开页面。
    ['create', 'api-warm', { scanMethod: 'api' }],
    // 接口下单：快速扫描的新建任务找到卡后直接调用网站的下单接口，不打开新建页。覆盖成功（含多地区多型号）、平台以库存失败码拒绝、结果不明。
    ['create', 'api-order', { scanMethod: 'api' }],
    ['create', 'api-order', { scanMethod: 'api', regions: ['北京B区', '西北B区'], alternate: 'L20' }],
    ['create', 'api-order-reject', { scanMethod: 'api' }],
    ['create', 'api-order-unclear', { scanMethod: 'api' }],
    // 快速扫描 + 多地区多型号 + 多卡：点击前库存变化、库存不足零点击、被拒后换到另一地区的主机。
    ...[[4, 2, 2], [3, 1, 1]].map(([initialStock, remainingStock, gpuCount]) => ['create', 'accept-stock', { scanMethod: 'api',
      regions: ['北京B区', '西北B区'], alternate: 'L20', target: { ...submitTarget, gpuCount }, initialStock, remainingStock }]),
    ...[[4, 2, 3], [3, 1, 2]].map(([initialStock, remainingStock, gpuCount]) => ['create', 'before-stock-insufficient', { scanMethod: 'api',
      regions: ['北京B区', '西北B区'], alternate: 'L20', target: { ...submitTarget, gpuCount }, initialStock, remainingStock, recoverTo: { region: '北京B区' } }]),
    ['create', 'reject-recover', { scanMethod: 'api', regions: ['北京B区', '西北B区'], alternate: 'L20', recoverTo: { region: '北京B区' } }],
    // 快速扫描 + 库存变动补充：4→3 要 2 照常提交；点击前只剩 1 张或降到 0 时零点击，换主机后提交。
    ['create', 'accept-stock', { scanMethod: 'api', regions: ['北京B区', '西北B区'], alternate: 'L20',
      target: { ...submitTarget, gpuCount: 2 }, initialStock: 4, remainingStock: 3 }],
    ['create', 'before-submit-stock-only', { scanMethod: 'api', regions: ['北京B区', '西北B区'], alternate: 'L20', recoverTo: { region: '北京B区' } }],
    ['create', 'before-submit-stock-zero', { scanMethod: 'api', target: { ...submitTarget, gpuCount: 1 }, initialStock: 3, recoverTo: {} }],
    // 迁移克隆的快速扫描：源实例仍从克隆页读取。这些场景的克隆页地址没有克隆下单字段，找到候选后写明原因，打开克隆页核对再点击。覆盖复制与不复制数据盘、多型号、
    // 接口出错一轮（不改读页面，下一轮照常用接口读）、被拒后接口继续扫描且不再点击、点击前库存变化零点击后换到另一型号的主机。
    ['clone', 'api-accept', { scanMethod: 'api' }],
    ['clone', 'api-accept', { scanMethod: 'api', copyDataDisk: false }],
    ['clone', 'api-accept', { scanMethod: 'api', alternate: 'L20' }],
    ['clone', 'api-retry', { scanMethod: 'api' }],
    ['clone', 'api-reject', { scanMethod: 'api' }],
    ['clone', 'before-submit-stock-only', { scanMethod: 'api', alternate: 'L20', recoverTo: { gpuModel: 'L20' } }],
    // 迁移克隆的接口下单：克隆页地址带齐克隆下单字段，找到卡后不再打开克隆页，核对源实例后直接调用网站克隆页的下单接口。
    // 覆盖成功（复制与不复制数据盘）、平台以库存已变的说明拒绝、结果不明。
    ['clone', 'api-order', { scanMethod: 'api' }],
    ['clone', 'api-order', { scanMethod: 'api', copyDataDisk: false }],
    ['clone', 'api-order-reject', { scanMethod: 'api' }],
    ['clone', 'api-order-unclear', { scanMethod: 'api' }],
  ];
  const requested = new Set(process.argv.slice(2));
  let checkedFlows = 0;
  try {
    const flows = [...modes.flatMap(mode => scenarios.map(scenario => [mode, scenario, {
      ...(recoveries.has(scenario) ? { recoverTo: {} } : {}),
      ...(scenario === 'before-submit-stock-zero' ? { target: { ...submitTarget, gpuCount: 1 }, initialStock: 3 } : {}),
    }])),
      ...modes.flatMap(mode => [
        ...[[4, 2, 2], [4, 3, 2], [3, 1, 1]].map(([initialStock, remainingStock, gpuCount]) => [mode, 'accept-stock', {
          target: { ...submitTarget, gpuCount }, initialStock, remainingStock,
        }]),
        ...[[4, 2, 3], [3, 1, 2]].map(([initialStock, remainingStock, gpuCount]) => [mode, 'before-stock-insufficient', {
          target: { ...submitTarget, gpuCount }, initialStock, remainingStock, recoverTo: {},
        }]),
        [mode, 'reject-recover', mode === 'create' ? { regions: ['北京B区', '西北B区'], recoverTo: { region: '北京B区' } }
          : { alternate: 'L20', recoverTo: { gpuModel: 'L20' } }],
      ]), ['clone', 'accept', { copyDataDisk: false }], ...extra];
    for (const [mode, scenario, options] of flows) {
      if (requested.size && !requested.has(scenario) && !requested.has(mode + '/' + scenario)) continue;
      await verifySubmitFlow(browser, runtime, mode, scenario, options);
      checkedFlows++;
    }
    assert.ok(checkedFlows > 0, '未找到指定的提交回归场景');
  } finally {
    const tempRoot = fs.realpathSync(os.tmpdir());
    const tempRun = fs.realpathSync(runtime);
    assert.equal(path.dirname(tempRun).toLowerCase(), tempRoot.toLowerCase());
    assert.match(path.basename(tempRun), /^autodl-submit-flow-[a-z\d]+$/i);
    fs.rmSync(tempRun, { recursive: true, force: true });
  }
  assert.deepEqual(blocked, []); assert.deepEqual(errors, []);
  console.log(`提交页面回归通过，覆盖并行实例基线、登录状态、${Object.keys(outcomes).length} 种点击结果、创建按钮缺失和 ${checkedFlows} 组从网页启动的新建与克隆任务流程。点击结果包括处理中与报错并存、短暂处理中、实例子页、请求超时及超时与库存报错并存。合成页面已禁用域名解析。`);
} finally { await browser.close(); }
