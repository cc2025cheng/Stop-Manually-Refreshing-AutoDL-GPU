import { syntheticImageOptions, selectSyntheticImage } from '../tests/fixtures/images.mjs';
import { configInput } from '../tests/fixtures/config.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createApplication } from '../src/server.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { SyntheticAdapter } from '../tests/fixtures/synthetic-adapter.mjs';
import { seedGpuCatalog } from '../tests/fixtures/gpu-catalog.mjs';

// 只使用临时目录和本地合成会话；引擎停用，不允许云端操作、模型调用或通知。
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'autodl-tasks-ui-isolated-'));
const errors=[],blocked=[],posts=[];let app,browser,forbiddenCalls=0,legacyConflict=false,fixtureInstances=null;
const forbidden=async()=>{forbiddenCalls++;throw Error('任务界面测试禁止真实操作');};
try {
  const autodl=Object.assign(new SyntheticAdapter(),{
    imageOptions:syntheticImageOptions,sessionStatus:()=>({state:'ready',browserOpen:true,label:'会话可用',checkedAt:1}),
    login:forbidden,checkLogin:forbidden,instances:async()=>fixtureInstances ?? forbidden(),probe:forbidden,prepare:forbidden,submit:forbidden,reconcile:forbidden,
  });
  app=createApplication({runtimeDir:dir,startEngine:false,adapters:{autodl},aiOptions:{fetchImpl:forbidden},walletOptions:{fetchImpl:forbidden}});
  const old=app.store.create(normalizeConfig(configInput({name:'旧的 4090 任务',cuda:'13.0',imagePath:['PyTorch','2.1.0','3.10(ubuntu22.04)','13.0']})));
  app.store.patch(old,{state:'attention',lastError:'镜像路径第4级“13.0”不唯一或已失效，请重新选择'});
  // 模拟上次“同步 AutoDL 型号”保存在本机的合成目录。
  seedGpuCatalog(app.store);
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+app.server.address().port;
  const candidates=[process.env.AI_TEST_BROWSER,chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean);
  const executablePath=candidates.find(candidate=>fs.existsSync(candidate));if(!executablePath)throw Error('未找到 Chromium 测试浏览器');
  browser=await chromium.launch({executablePath,headless:true});const context=await browser.newContext({viewport:{width:1440,height:1080},serviceWorkers:'block'});
  await context.route('**/*',route=>{
    const url=new URL(route.request().url());if(url.origin!==base){blocked.push(url.href);return route.abort();}
    if(url.pathname==='/api/tasks'&&legacyConflict)return route.fulfill({status:400,contentType:'application/json',body:JSON.stringify({error:'DUPLICATE',message:'已有相同型号的新建任务，或此源实例的迁移任务；请先处理原任务'})});
    return route.continue();
  });
  const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
  page.on('request',request=>{if(new URL(request.url()).pathname==='/api/tasks'&&request.method()==='POST')posts.push(request.postDataJSON());});
  await page.goto(base);await page.waitForFunction(()=>document.querySelector('#connection').textContent==='已连接');
  const form=page.locator('#task-form'),field=name=>form.locator('[name='+name+']'),dialog=page.locator('#task-conflict-dialog');
  await selectSyntheticImage(page);await field('gpuModel').selectOption('RTX 4090');await field('pollSeconds').fill('1');await field('extraDiskGB').fill('50');
  await field('balanceGuard').uncheck();await field('action').selectOption('execute');
  const start = page.getByRole('button', { name: '启动自动创建并开机', exact: true });
  assert.equal(await form.locator('#consent-label, [name=paidConsent], .form-footnote').count(), 0);
  assert.equal(await page.locator('#task-queue').isHidden(), true);
  await page.locator('#open-task-queue').click();
  assert.equal(await page.locator('[data-view=task-queue]').getAttribute('aria-current'), 'page');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'queue-title');
  await page.locator('#dashboard').waitFor({ state: 'hidden' });
  await page.locator('[data-view=dashboard]').click();
  assert.equal(await field('pollSeconds').inputValue(), '1');
  assert.equal(await field('extraDiskGB').inputValue(), '50');
  await field('pollSeconds').fill('0');
  await start.click();
  assert.equal(posts.length, 0);
  await field('pollSeconds').fill('1');
  await field('name').press('Enter');
  await form.evaluate(node => node.requestSubmit());
  assert.equal(posts.length, 0);
  await start.click();
  await dialog.waitFor({ state: 'visible' });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].paidConsent, true);
  assert.match(await page.locator('#conflict-old').textContent(),/CUDA 13\.0/);assert.match(await page.locator('#conflict-error').textContent(),/13\.0.*失效/);
  assert.match(await page.locator('#conflict-current').textContent(),/CUDA 12\.1/);assert.match(await page.locator('#conflict-current').textContent(),/自动提交并开机/);
  assert.equal(await page.locator('#replace-task').isVisible(),true);assert.equal(old.state,'attention');assert.equal(app.store.tasks().length,1);
  await page.locator('#conflict-close').click();assert.equal(await field('pollSeconds').inputValue(),'1');assert.equal(await field('extraDiskGB').inputValue(),'50');assert.equal(await start.isVisible(),true);
  await page.locator('#submit-task').click();await dialog.waitFor({state:'visible'});await page.locator('#conflict-view').click();await page.locator('#task-dialog').waitFor({state:'visible'});
  assert.match(await page.locator('#detail-content').textContent(),/13\.0.*失效/);await page.locator('#close-dialog').click();
  await page.locator('#submit-task').click();await dialog.waitFor({state:'visible'});
  for(const width of [1440,390,320]){
    await page.setViewportSize({width,height:1080});
    assert.equal(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth+1),true,'弹窗溢出 '+width);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true,'页面溢出 '+width);
  }
  await page.setViewportSize({width:1440,height:1080});await page.screenshot({path:path.join(root,'docs','task-conflict.png')});
  await page.locator('#replace-task').click();await page.waitForFunction(()=>!document.querySelector('#task-conflict-dialog').open);await page.waitForFunction(()=>document.querySelector('#task-count').textContent==='2');
  const next=app.store.tasks()[0];assert.equal(old.state,'cancelled');assert.equal(old.replacedBy,next.id);assert.equal(next.replacesTaskId,old.id);
  assert.equal(next.config.cuda,'12.1');assert.equal(next.config.pollSeconds,1);assert.equal(next.config.extraDiskGB,50);assert.equal(next.config.action,'execute');assert.equal(next.config.paidConsent,true);assert.equal(next.operation,null);
  assert.equal(posts.at(-1).replaceTaskId,old.id);assert.equal(posts.at(-1).pollSeconds,'1');
  assert.equal(posts.at(-1).paidConsent, true);

  // 停止后仍保留的提交必须阻止重建，不能因状态 cancelled 就重复租用。
  app.store.patch(next,{state:'cancelled',operation:{stage:'click_started',at:1},lastError:'提交结果需核对'});
  await page.locator('#submit-task').click();await dialog.waitFor({state:'visible'});
  assert.equal(await page.locator('#replace-task').isHidden(),true);assert.match(await page.locator('#conflict-help').textContent(),/核对.*目标实例/);
  await page.locator('#conflict-close').click();assert.equal(app.store.tasks().length,2);

  // 旧后台缺少替换协议时仅展示原因和正常重启说明，不先取消旧任务。
  legacyConflict=true;await page.evaluate(()=>refresh());await page.locator('#submit-task').click();await dialog.waitFor({state:'visible'});
  assert.match(await page.locator('#conflict-help').textContent(),/旧版任务接口/);assert.match(await page.locator('#conflict-help').textContent(),/核对任务状态.*Ctrl\+C 正常停止/);
  assert.equal(await page.locator('#replace-task').isHidden(),true);await page.locator('#conflict-close').click();
  assert.equal(await field('pollSeconds').inputValue(),'1');assert.equal(app.store.tasks().length,2);
  // 已停止的不明提交：详情页可重新核对实例列表；合成列表没有新增实例时保留记录，继续防止重复创建。
  legacyConflict=false;app.store.patch(next,{operation:{...next.operation,at:Date.now()-3*60000,baselineIds:[]}});await page.evaluate(()=>refresh());
  await page.locator('[data-view=task-queue]').click();
  await page.locator(`[data-detail="${next.id}"]`).click();await page.locator('#task-dialog').waitFor({state:'visible'});
  assert.equal(await page.locator('#attach-form').count(),1);const recheck=page.locator('#detail-content [data-command="recheck"]');assert.equal(await recheck.count(),1);
  page.once('dialog',confirmDialog=>void confirmDialog.accept());await recheck.click();
  await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('已保留提交记录'));
  assert.equal(next.operation.stage,'click_started');assert.equal(next.state,'cancelled');assert.ok(next.logs.some(l=>/重新核对/.test(l.message)));
  await page.locator('#close-dialog').click();
  await page.locator('[data-view=dashboard]').click();
  await page.locator('#submit-task').click();
  await dialog.waitFor({state:'visible'});assert.equal(app.store.tasks().length,2);assert.equal(await page.locator('#replace-task').isHidden(),true);await page.locator('#conflict-close').click();
  await page.locator('[data-view=task-queue]').click();
  // 已受理不等于已绑定：两处入口都不得把未绑定提交当成可恢复监测。
  const resume=page.locator(`[data-command="resume"][data-id="${next.id}"]`);
  app.store.patch(next,{state:'attention',operation:{...next.operation,stage:'accepted',receipt:{acceptedAt:Date.now()}}});
  await page.evaluate(()=>refresh());
  await page.locator(`[data-detail="${next.id}"]`).click();
  await page.locator('#attach-form').waitFor({state:'visible'});
  assert.equal(await recheck.count(),1);assert.equal(await resume.count(),0);
  await page.locator('#close-dialog').click();
  app.store.patch(next,{state:'reconciling',operation:{...next.operation,receipt:{...next.operation.receipt,instanceId:'synthetic-bound-target'}}});
  await page.evaluate(()=>refresh());
  await page.locator(`[data-detail="${next.id}"]`).click();
  await page.locator('#detail-content [data-command="resume"]').waitFor({state:'visible'});
  assert.equal(await resume.count(),2);assert.equal(await resume.first().textContent(),'继续核验');
  assert.equal(await page.locator('#attach-form').count(),0);assert.equal(await recheck.count(),0);
  await page.locator('#detail-content [data-command="resume"]').click();
  await page.waitForFunction(()=>document.querySelector('#detail-state').textContent.includes('验证实例与数据'));
  assert.equal(next.operation.receipt.instanceId,'synthetic-bound-target');assert.equal(next.state,'verifying');
  await page.locator('#close-dialog').click();
  // 独立队列页里长列表在面板内部滚动。收起状态在刷新页面后继续生效。
  await page.setViewportSize({width:1440,height:1080});
  for(let i=0;i<10;i++){const extra=app.store.create(normalizeConfig(configInput({name:'合成队列任务 '+(i+1)})));app.store.patch(extra,{state:'cancelled',lastScan:{at:Date.now(),count:10,summary:'合成扫描摘要：北京B区（1 页，已到末页），用于验证队列滚动'}});}
  await page.waitForFunction(()=>document.querySelector('#task-count').textContent==='12');
  const list = page.locator('#tasks');
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await list.evaluate(node => node.scrollHeight > node.clientHeight + 10), true, 'queue should scroll at ' + width);
    assert.equal(await list.evaluate(node => node.scrollWidth > node.clientWidth + 1), false, 'queue overflow at ' + width);
  }
  await list.evaluate(node => { node.scrollTop = 300; });
  const scrollTop = await list.evaluate(node => node.scrollTop);
  assert.ok(scrollTop >= 250);
  app.store.patch(app.store.tasks()[0], { lastProgress: '合成队列更新' });
  await page.evaluate(() => refresh());
  assert.equal(await list.evaluate(node => node.scrollTop), scrollTop);
  await list.evaluate(node => { node.scrollTop = 0; });
  await page.locator('#toast').waitFor({ state: 'hidden', timeout: 10000 });
  await page.setViewportSize({ width: 1440, height: 1080 });
  await page.screenshot({ path: path.join(root, 'docs', 'task-queue.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: path.join(root, 'docs', 'task-queue-mobile.png') });
  await page.locator('#toggle-queue').click();
  assert.equal(await page.locator('#tasks').isHidden(),true);const folded=(await page.locator('#queue-summary').textContent()).match(/已收起：进行中 (\d+) 个，需要处理 (\d+) 个，其余 (\d+) 个/);
  assert.ok(folded&&Number(folded[1])+Number(folded[2])+Number(folded[3])===12,String(folded));
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#task-count').textContent === '12');
  await page.locator('[data-view=task-queue]').click();
  assert.equal(await list.isHidden(), true);
  assert.equal(await page.locator('#toggle-queue').getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#toggle-queue').textContent(), '展开');
  await page.locator('#toggle-queue').click();
  assert.equal(await list.isVisible(), true);
  assert.equal(await page.locator('#toggle-queue').getAttribute('aria-expanded'), 'true');
  // 详情日志：往下翻看旧日志时，每2秒的刷新和新增日志都不会把它弹回最上面。
  const logged=app.store.tasks()[0];app.store.patch(logged,{logs:Array.from({length:60},(_,i)=>({at:Date.now()-(60-i)*1000,level:'info',message:'合成日志第 '+(i+1)+' 条：用于验证滚动位置在刷新后保持不变'}))});
  await page.locator('[data-detail="'+logged.id+'"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#detail-content .log-list .log').length === 60);
  const topKey=()=>page.evaluate(()=>{const list=document.querySelector('#detail-content .log-list'),box=list.getBoundingClientRect();
    return {scrollTop:list.scrollTop,key:[...list.querySelectorAll('.log')].find(el=>el.getBoundingClientRect().bottom>box.top+1)?.dataset.key};});
  await page.evaluate(()=>{document.querySelector('#detail-content .log-list').scrollTop=400;});
  const before=await topKey();assert.ok(before.scrollTop>=300,JSON.stringify(before));
  app.store.log(logged,'info','合成：新增的一条日志');
  await page.waitForFunction(()=>document.querySelector('#detail-content .log-list .log span')?.textContent==='合成：新增的一条日志');
  const firstRefresh = await page.evaluate(() => appState.now);
  await page.waitForFunction(previous => appState.now > previous, firstRefresh);
  const after = await topKey();
  assert.equal(after.key,before.key,JSON.stringify({before,after}));assert.ok(after.scrollTop>=before.scrollTop,JSON.stringify({before,after}));
  await page.locator('#close-dialog').click();
  // 已停止的 5090 任务与 4090 使用同一个源实例；人工确认仅记录释放，不提交新任务。
  await page.setViewportSize({ width: 1440, height: 1080 });
  const source = { id: 'synthetic-source', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1, stopped: true, running: false };
  fixtureInstances = [source];
  const oldClone = app.store.create(normalizeConfig(configInput({
    name: '旧的 5090 克隆', mode: 'clone', sourceId: source.id, gpuModel: 'RTX 5090', regions: [source.region],
  })));
  const acceptedAt = Date.now();
  const operation = { stage: 'accepted', at: acceptedAt, receipt: { acceptedAt } };
  app.store.patch(oldClone, { state: 'cancelled', operation });

  await page.locator('[data-view=dashboard]').click();
  await page.locator('#open-account').click();
  await page.locator('#sync-instances').click();
  await field('sourceId').locator(`option[value="${source.id}"]`).waitFor({ state: 'attached' });
  await page.locator('#close-account').click();
  await page.locator('[data-mode=clone]').click();
  await field('sourceId').selectOption(source.id);
  await field('gpuModel').selectOption('RTX 4090');
  await field('balanceGuard').uncheck();
  await field('name').fill('新的 4090 克隆');
  const cloneStart = page.getByRole('button', { name: '启动自动克隆并开机', exact: true });
  const releaseButton = page.getByRole('button', { name: '确认目标已释放', exact: true });
  const taskCountBeforeRelease = app.store.tasks().length;
  await cloneStart.click();
  await dialog.waitFor({ state: 'visible' });
  assert.match(await page.locator('#conflict-old').textContent(), /已停止.*RTX 5090/);
  assert.match(await page.locator('#conflict-current').textContent(), /RTX 4090 × 1/);
  assert.match(await page.locator('#conflict-help').textContent(), /待核对的提交/);
  assert.equal(await page.locator('#replace-task').isHidden(), true);
  await page.locator('#conflict-view').click();
  await page.locator('#attach-form').waitFor({ state: 'visible' });
  assert.equal(await releaseButton.count(), 0);
  await page.locator('#close-dialog').click();

  const targetId = 'synthetic-released-5090';
  const boundOperation = { ...operation, receipt: { acceptedAt, instanceId: targetId } };
  app.store.patch(oldClone, { operation: boundOperation });
  const openCloneConflict = async () => {
    await cloneStart.click();
    await dialog.waitFor({ state: 'visible' });
    assert.match(await page.locator('#conflict-help').textContent(), /synthetic-released-5090.*确认释放/);
    await page.locator('#conflict-view').click();
    await releaseButton.waitFor({ state: 'visible' });
  };
  const answerRelease = async accept => {
    await Promise.all([
      page.waitForEvent('dialog').then(async confirmation => {
        const message = confirmation.message();
        if (accept) await confirmation.accept();
        else await confirmation.dismiss();
        assert.ok(message.includes(targetId));
      }),
      releaseButton.click(),
    ]);
  };
  await openCloneConflict();
  await answerRelease(false);
  assert.equal(oldClone.cloneRelease, undefined);
  await page.locator('#close-dialog').click();
  await openCloneConflict();
  const postsBeforeRelease = posts.length;
  await answerRelease(true);
  await page.waitForFunction(() => {
    const detail = document.querySelector('#detail-content');
    return detail.textContent.includes('已确认目标释放') && !detail.querySelector('[data-command="confirm-clone-release"]');
  });
  assert.equal(app.store.tasks().length, taskCountBeforeRelease);
  assert.equal(posts.length, postsBeforeRelease);
  assert.equal(oldClone.state, 'cancelled');
  assert.equal(oldClone.cloneRelease.instanceId, targetId);
  assert.deepEqual(oldClone.operation, boundOperation);
  await page.locator('#close-dialog').click();
  assert.equal(await field('name').inputValue(), '新的 4090 克隆');
  assert.equal(await field('sourceId').inputValue(), source.id);
  assert.equal(await field('gpuModel').inputValue(), 'RTX 4090');

  const [cloneResponse] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/tasks' && response.request().method() === 'POST', { timeout: 10000 }),
    cloneStart.click(),
  ]);
  const cloneResult = await cloneResponse.json();
  assert.equal(cloneResponse.status(), 201, cloneResult.message);
  await page.waitForFunction(count => Number(document.querySelector('#task-count').textContent) === count, taskCountBeforeRelease + 1);
  assert.equal(posts.length, postsBeforeRelease + 1);
  const newClone = app.store.tasks()[0];
  assert.equal(newClone.config.mode, 'clone');
  assert.equal(newClone.config.sourceId, source.id);
  assert.equal(newClone.config.gpuModel, 'RTX 4090');
  assert.deepEqual(newClone.config.regions, [source.region]);
  assert.equal(newClone.operation, null);

  // Issue #3：克隆提交被平台拒绝（已租满）却被判为结果不明，旧任务已停止仍留着提交记录，挡住换型号另建。
  // 用户在 AutoDL 核对后，在原任务详情中确认未创建并解除；列表有提交前没有的实例时先逐个列出，由用户确认。
  const unclearOp = { id: 'synthetic-unclear-op', stage: 'click_started', at: Date.now() - 3 * 60000, clickedAt: Date.now() - 3 * 60000,
    baselineIds: [source.id], noAutoBind: true, quote: { host: { number: '922机', region: source.region, gpuModel: 'RTX 4090' } } };
  app.store.patch(newClone, { state: 'cancelled', operation: unclearOp,
    lastError: '提交结果需要核对：平台提示“该主机已租满，请更换主机重新创建实例”，但原表单无法核实（提交按钮不可用）；保留提交记录，不自动绑定或再次创建' });
  await page.evaluate(() => refresh());
  await field('gpuModel').selectOption('RTX 4090D');
  await field('name').fill('换型号的 4090D 克隆');
  await cloneStart.click();
  await dialog.waitFor({ state: 'visible' });
  assert.match(await page.locator('#conflict-help').textContent(), /解除提交记录/);
  assert.equal(await page.locator('#replace-task').isHidden(), true);
  await page.locator('#conflict-view').click();
  const releaseSubmission = page.locator('#detail-content [data-command="release-submission"]');
  await releaseSubmission.waitFor({ state: 'visible' });
  assert.equal(await releaseSubmission.getAttribute('data-operation-id'), unclearOp.id);
  const answers = [], prompts = [];
  const onDialog = async confirmation => { prompts.push(confirmation.message()); if (answers.shift()) await confirmation.accept(); else await confirmation.dismiss(); };
  page.on('dialog', onDialog);
  autodl.extraInstances = [{ id: 'synthetic-unknown-01', region: source.region, gpuModel: 'RTX 4090', gpuCount: 1 }];
  // 第一次：列表有提交前没有的实例，而且与任务相符；用户取消，提交记录保留。
  answers.push(true, false);
  await releaseSubmission.click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('已取消，提交记录保留'));
  assert.equal(prompts.length, 2); assert.match(prompts[0], /确认解除/);
  assert.match(prompts[1], /synthetic-unknown-01.*与本任务相符/); assert.match(prompts[1], /请改为绑定实例 ID/);
  assert.equal(newClone.operation.id, unclearOp.id);
  // 第二次：用户确认这台不是这次点击创建的，解除；原记录存档。
  answers.push(true, true);
  await releaseSubmission.click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('已解除提交记录'));
  page.off('dialog', onDialog);
  assert.equal(prompts.length, 4);
  assert.equal(newClone.operation, null); assert.equal(newClone.state, 'cancelled');
  assert.equal(newClone.releasedSubmissions[0].id, unclearOp.id); assert.deepEqual(newClone.releasedSubmissions[0].knownIds, ['synthetic-unknown-01']);
  await page.waitForFunction(() => !document.querySelector('#detail-content [data-command="release-submission"]'));
  await page.locator('#close-dialog').click();
  const [swapResponse] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/tasks' && response.request().method() === 'POST', { timeout: 10000 }),
    cloneStart.click(),
  ]);
  const swapResult = await swapResponse.json();
  assert.equal(swapResponse.status(), 201, swapResult.message);
  const swapped = app.store.tasks()[0];
  assert.equal(swapped.config.gpuModel, 'RTX 4090D'); assert.equal(swapped.config.sourceId, source.id); assert.equal(swapped.operation, null);
  assert.deepEqual(swapped.submitRejections.map(r => r.operationId), [unclearOp.id]);
  assert.ok(swapped.logs.some(l => /用户确认未创建的提交记录/.test(l.message)));

  // 2026-12-26 真实运行：新建任务已创建并绑定目标实例后被停止，弹窗只说「请在原任务中核对这台实例」，原任务里却没有可点的按钮。
  // 现在弹窗指向原任务详情的按钮；用户核对并确认后，同型号的新任务可以启动，原回执保留，确认本身不提交任务。
  app.store.patch(next, { state: 'cancelled' });
  await page.evaluate(() => refresh());
  await page.locator('[data-mode=create]').click();
  await field('gpuModel').selectOption('RTX 4090');
  await field('name').fill('再租一台 4090');
  const targetCheck = page.locator('#detail-content [data-command="confirm-target-check"]');
  const postsBeforeCheck = posts.length;
  await start.click();
  await dialog.waitFor({ state: 'visible' });
  assert.equal(posts.length, postsBeforeCheck + 1);
  assert.match(await page.locator('#conflict-help').textContent(), /synthetic-bound-target.*已核对，允许新建同型号任务.*另外再租一台/);
  assert.equal(await page.locator('#replace-task').isHidden(), true);
  await page.locator('#conflict-view').click();
  await targetCheck.waitFor({ state: 'visible' });
  assert.equal(await targetCheck.getAttribute('data-instance-id'), 'synthetic-bound-target');
  const checkPrompts = [];
  const answerCheck = async accept => {
    await Promise.all([
      page.waitForEvent('dialog').then(async confirmation => {
        checkPrompts.push(confirmation.message());
        if (accept) await confirmation.accept(); else await confirmation.dismiss();
      }),
      targetCheck.click(),
    ]);
  };
  await answerCheck(false);
  assert.equal(next.targetCheck, undefined);
  await answerCheck(true);
  await page.waitForFunction(() => {
    const detail = document.querySelector('#detail-content');
    return detail.textContent.includes('已确认核对目标实例') && !detail.querySelector('[data-command="confirm-target-check"]');
  });
  assert.equal(checkPrompts.length, 2); assert.match(checkPrompts[1], /synthetic-bound-target/); assert.match(checkPrompts[1], /另外再租一台/);
  assert.equal(next.state, 'cancelled'); assert.equal(next.targetCheck.instanceId, 'synthetic-bound-target');
  assert.equal(next.operation.receipt.instanceId, 'synthetic-bound-target');
  assert.equal(posts.length, postsBeforeCheck + 1);
  await page.locator('#close-dialog').click();
  const [againResponse] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === '/api/tasks' && response.request().method() === 'POST', { timeout: 10000 }),
    start.click(),
  ]);
  const againResult = await againResponse.json();
  assert.equal(againResponse.status(), 201, againResult.message);
  const again = app.store.tasks()[0];
  assert.equal(again.config.mode, 'create'); assert.equal(again.config.gpuModel, 'RTX 4090'); assert.equal(again.config.name, '再租一台 4090');
  assert.equal(again.operation, null);

  assert.equal(app.store.data.notifications.length,0);assert.equal(forbiddenCalls,0);assert.deepEqual(blocked,[]);assert.deepEqual(errors,[]);
   console.log('任务界面回归通过，覆盖点击启动付费任务、启动前校验、字段回车和直接提交表单无授权、显式重建、不明提交重新核对后保留记录并阻止重复创建、确认释放后手动启动同源克隆、确认未创建后解除提交记录并换型号另建同源克隆（列表有新实例时先逐个确认）、已停止且已绑定目标的新建任务确认已核对后另建同型号任务、旧后台提示、队列和日志的刷新恢复，以及 320～1440px 布局。使用隔离会话和合成任务。');
} finally {
  await browser?.close();await app?.close();const target=path.resolve(dir);
  assert.equal(path.dirname(target),path.resolve(os.tmpdir()));assert.ok(path.basename(target).startsWith('autodl-tasks-ui-isolated-'));fs.rmSync(target,{recursive:true,force:true});
}
