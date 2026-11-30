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
import { normalizeConfig, REGIONS } from '../src/config.mjs';
import { selectCandidate } from '../src/matching.mjs';
import { cloneDialogHtml } from '../tests/fixtures/clone-dialog.mjs';
import { unitPricePageHtml } from '../tests/fixtures/unit-price-page.mjs';
// 临时运行目录、停止的引擎、合成会话/余额及本地DOM；禁止一切非本地请求。
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'autodl-account-ui-isolated-'));
const TOKEN='synthetic-ui-wallet-token-not-real';
const source={id:'syntheticsource-abcdef12',region:'北京B区',gpuModel:'A100 80GB',gpuCount:2,stopped:true,running:false};
const errors=[],blocked=[],posts=[];let app,browser,calls=0,walletCalls=0,assets=3500,walletNow=Date.now(),rows=[source,{...source,id:'syntheticrunning-abcdef12',running:true,stopped:false},{...source,id:'syntheticunknown-abcdef12',gpuModel:''}],forbiddenCalls=0;
const forbidden=async()=>{forbiddenCalls++;throw Error('账户测试不允许真实登录、提交、通知或模型请求');};
try {
 const autodl=Object.assign(new SyntheticAdapter(),{imageOptions:syntheticImageOptions,sessionStatus:()=>({state:'ready',browserOpen:true,label:'会话可用',message:'仅合成会话',checkedAt:1}),instances:async()=>{calls++;return rows;},login:forbidden,checkLogin:forbidden,logout:async()=>({message:'已退出合成会话'}),submit:forbidden,reconcile:forbidden});
 app=createApplication({runtimeDir:dir,startEngine:false,adapters:{autodl},aiOptions:{fetchImpl:forbidden},walletOptions:{clock:()=>walletNow,fetchImpl:async()=>{walletCalls++;return new Response(JSON.stringify({code:'Success',data:{assets,voucher_balance:50000}}));}}});
 // 模拟上次“同步 AutoDL 型号”保存在本机的合成目录。
 seedGpuCatalog(app.store);
 await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));const base='http://127.0.0.1:'+app.server.address().port;
 const candidates=[process.env.AI_TEST_BROWSER,chromium.executablePath(),'C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].filter(Boolean);
 const executablePath=candidates.find(p=>fs.existsSync(p));if(!executablePath)throw Error('未找到可用的Chromium浏览器');
 browser=await chromium.launch({executablePath,headless:true});const context=await browser.newContext({viewport:{width:1440,height:1080},serviceWorkers:'block'});
 let delayedPriceRegion = '';
 const official='https://www.autodl.com';
 let cloneOptions={}, domSource=source, exactScan=false, unitPriceScan=false, rowReads=0, priceSyncRequests=0;
 const danger=[], priceClicks=[], manualPriceRequests=[];
 const cloneForm=`<!doctype html><meta charset="utf-8">
   <label role="radio"><input type="radio" checked>按量计费</label>
   <label role="radio"><input type="radio" checked>北京B区</label>
   <label class="el-checkbox"><input type="checkbox">RTX 4090</label>
   <label class="el-checkbox"><input type="checkbox" disabled>A100 80GB</label>
   <button id="create-target" onclick="fetch('/fixture/danger?act=submit')">创建并开机</button>`;
 // 两条主流程共用的合成官方资源表单。故意让同名变体预选，且把可用的变体主机排在目标之前。
 const exactScanForm=(mode)=>`<!doctype html><meta charset="utf-8">
   <label role="radio"><input type="radio" checked>按量计费</label>
   <label role="radio"><input type="radio" name="region" checked>北京B区</label>
   <label role="radio"><input type="radio" name="region">西北B区</label>
   <label role="radio"><input type="radio" name="cards" checked>2</label>
   <label role="radio"><input type="radio" name="cards">1</label>
   <label class="el-checkbox"><input type="checkbox" checked>RTX 5090${mode==='create'?'(3/8)':''}</label>
   <label class="el-checkbox"><input type="checkbox" checked>RTX 4090D(5/8)</label>
   <label class="el-checkbox"><input type="checkbox">RTX 4090</label>
   <table><tbody>${['RTX 5090','RTX 4090D','RTX 4090'].map((model,index)=>`<tr>
     <td><input type="radio" value="synthetic-host-${index}"></td><td>${index+100}机</td><td>${model}</td>
     <td>2 / 8</td><td>CPU：合成</td><td>可扩容：500GB</td><td>驱动：570.1 CUDA：12.8</td><td>￥2.18 /时</td>
   </tr>`).join('')}</tbody></table>
   <button id="create-target" onclick="fetch('/fixture/danger?act=submit')">创建并开机</button>`;
 await context.route('**/*',route=>{
  const url=new URL(route.request().url());
  if(url.origin===official){
   if(url.pathname==='/console/instance/list'){ rowReads++; return route.fulfill({contentType:'text/html; charset=utf-8',body:cloneDialogHtml(domSource,cloneOptions)}); }
   if(url.pathname==='/fixture/danger'){danger.push(url.searchParams.get('act'));return route.fulfill({status:204,body:''});}
   if(unitPriceScan && url.pathname==='/create')return route.fulfill({contentType:'text/html; charset=utf-8',body:unitPricePageHtml({delayedRegion:delayedPriceRegion})});
   if(exactScan&&['/cloneInstance','/create'].includes(url.pathname))return route.fulfill({contentType:'text/html; charset=utf-8',body:exactScanForm(url.pathname==='/create'?'create':'clone')});
   if(url.pathname==='/cloneInstance')return route.fulfill({contentType:'text/html; charset=utf-8',body:cloneForm});
  }
  if(url.origin!==base){blocked.push(url.href);return route.abort();}
  if (url.pathname === '/api/pricing/unit-prices') priceSyncRequests++;
  if (['/api/pricing/preview', '/api/wallet/preflight'].includes(url.pathname)) manualPriceRequests.push(url.pathname);
  if(url.pathname==='/fixture/prepared')return route.fulfill({status:200,contentType:'text/html',body:'<!doctype html><p>Local synthetic form</p>'});
  return route.continue();
 });
 const dom=await context.newPage();dom.on('pageerror',e=>errors.push(e.message));
 const adapter=new AutoDLBrowserAdapter(dir);adapter.page=dom;adapter.context=context;adapter.settle=async()=>{};adapter.checkPage=async()=>{};
 await dom.goto(base+'/fixture/prepared');
 autodl.checkCloneModel=config=>adapter.checkCloneModel(config);
 const page=await context.newPage();page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(new URL(r.url()).pathname==='/api/tasks'&&r.method()==='POST')posts.push(r.postDataJSON());});
 context.on('page', tab => {
   tab.on('console', message => {
     if (message.text().startsWith('unit-price-fixture:')) priceClicks.push(message.text().slice('unit-price-fixture:'.length));
   });
   if (tab !== page && tab !== dom) tab.on('pageerror', error => errors.push(error.message));
 });
 autodl.gpuUnitPrices = (regions, options) => adapter.gpuUnitPrices(regions, options);
 await page.goto(base);await page.waitForFunction(()=>document.querySelector('#connection').textContent==='已连接');
 const form=page.locator('#task-form'),field=name=>form.locator('[name='+name+']');
 assert.equal(await field('copyDataDisk').isChecked(),true);assert.equal(calls,0);assert.equal(walletCalls,0);
 // 各地区按优先顺序读到页尾，切换型号与地区直接使用已读价格。
 unitPriceScan = true;
 await field('gpuModel').selectOption('RTX 4090');
 const syncResponse = page.waitForResponse(base+'/api/pricing/unit-prices');
 await page.locator('#sync-unit-prices').click();
 const response = await syncResponse;
 const synced = await response.json();
 assert.equal(response.status(), 200, JSON.stringify(synced));
 assert.deepEqual(synced.updated, REGIONS);
 const specialtyPrices = [
   ['V100专区', 'V100', 1.5],
   ['A800专区', 'A800 80GB', 4.8],
   ['摩尔线程专区', 'MTT S4000', 1.35],
 ];
 for (const [region, model, price] of specialtyPrices) {
   const entry = synced.cache.regions.find(row => row.region === region);
   assert.deepEqual(entry?.models, [{ model, min: price, max: price }]);
   assert.deepEqual(app.store.data.gpuUnitPrices.regions.find(row => row.region === region), entry);
 }
 assert.deepEqual(synced.failed, []);
 assert.equal(synced.interrupted, null);
 assert.deepEqual(priceClicks, [
   'all', 'number:北京B区:1', 'next:北京B区:2', 'next:北京B区:3',
   'region:西北B区:2', 'number:西北B区:1', 'next:西北B区:2', 'region:重庆A区:1',
   'region:内蒙B区:1', 'region:北京A区:1', 'region:佛山区:1',
   'region:V100专区:1', 'region:A800专区:1', 'region:摩尔线程专区:1',
 ]);
 assert.equal(adapter.page, dom);
 assert.equal(adapter.priceTab, null);
 assert.equal(context.pages().length, 2);
 await page.waitForFunction(count => document.querySelector('#unit-price-sync').textContent.includes('已更新 ' + count + ' 个地区'), REGIONS.length);
 assert.equal(await page.locator('#price-unit').textContent(), '¥1.600～¥2.000');
 assert.equal(await page.locator('#price-detail').isHidden(), true);
 assert.equal(await page.locator('#price-total').textContent(), '¥1.600～¥2.000');
 assert.equal(await page.locator('#refresh-pricing, #check-budget').count(), 0);
 await field('gpuCount').selectOption('2');
 assert.equal(await page.locator('#price-detail').isVisible(), true);
 assert.equal(await page.locator('#price-hourly').textContent(), '¥3.200～¥4.000');
 assert.equal(await page.locator('#price-cards').textContent(), '（2 卡）');
 await field('expectedHours').fill('2');
 assert.equal(await page.locator('#price-total').textContent(), '¥6.400～¥8.000');
 await field('expectedHours').fill('0');
 assert.equal(await page.locator('#price-total').textContent(), '—');
 assert.match(await page.locator('#price-status').textContent(), /有效的预计运行时长/);
 await field('expectedHours').fill('2');
 assert.match(await page.locator('#price-source').textContent(), /已缓存.*北京B区/);
 await field('gpuModel').selectOption('RTX 4090D');
 assert.equal(await page.locator('#price-unit').textContent(), '¥3.300');
 await field('gpuModel').selectOption('L20');
 assert.equal(await page.locator('#price-unit').textContent(), '—');
 assert.equal(await page.locator('#price-total').textContent(), '—');
 assert.match(await page.locator('#price-status').textContent(), /暂无缓存单价/);
 await field('gpuModel').selectOption('RTX 4090');
 const northwest = form.locator('[name=region][value="西北B区"]');
 const beijing = form.locator('[name=region][value="北京B区"]');
 await northwest.check();
 assert.equal(await page.locator('#price-unit').textContent(), '¥1.600～¥2.900');
 assert.match(await page.locator('#price-source').textContent(), /北京B区.*西北B区/);
 assert.equal(await page.locator('#price-total').textContent(), '¥6.400～¥11.600');
 await field('gpuModel').selectOption('RTX 4090D');
 assert.match(await page.locator('#price-source').textContent(), /西北B区 暂无单价/);
 assert.match(await page.locator('#budget-status').textContent(), /已读地区/);
 await field('gpuModel').selectOption('RTX 4090');
 await beijing.uncheck();
 assert.equal(await page.locator('#price-unit').textContent(), '¥2.500～¥2.900');
 assert.equal(await page.locator('#price-total').textContent(), '¥10.000～¥11.600');
 assert.equal(await page.locator('#sync-unit-prices').textContent(), '刷新 GPU 单价');
 assert.deepEqual(danger, []);
 console.log('合成 GPU 单价同步：9 个地区、12 页，用时 ' + (synced.elapsedMs / 1000).toFixed(1) + ' 秒。');
 // 地区切换超时后，旧请求晚到会短暂覆盖新地区的表格。
 delayedPriceRegion = '西北B区';
 const priceRecovery = [], usualPriceWait = adapter.modelMenuWaitMs;
 try {
   adapter.modelMenuWaitMs = 1400;
   await adapter.gpuUnitPrices(['西北B区', '重庆A区'], { onRegion: row => priceRecovery.push(row) });
 } finally {
   adapter.modelMenuWaitMs = usualPriceWait;
   delayedPriceRegion = '';
 }
 assert.equal(priceRecovery[0].region, '西北B区');
 assert.match(priceRecovery[0].error, /加载到目标地区/);
 assert.equal(priceRecovery[1].region, '重庆A区');
 assert.deepEqual(priceRecovery[1].models, [{ model: 'RTX 4090', min: 3.2, max: 3.2 }]);
 unitPriceScan = false;
 await beijing.check();
 await northwest.uncheck();
 // 刷新成功立即重算，失败的地区沿用原价与读取时间。
 const readPrices = autodl.gpuUnitPrices;
 const originalNorthwest = synced.cache.regions.find(row => row.region === '西北B区');
 const newPriceTime = Date.now();
 autodl.gpuUnitPrices = async (regions, { onRegion }) => {
   for (const region of regions) {
     if (region !== '北京B区') onRegion({ region, error: '合成地区暂不可读' });
     else onRegion({ region, checkedAt: newPriceTime, models: [
       { model: 'RTX 4090', min: 2, max: 2.8 },
       { model: 'A100 80GB', min: 2.1, max: 2.1 },
     ] });
   }
 };
 const update = page.waitForResponse(base + '/api/pricing/unit-prices');
 await page.locator('#sync-unit-prices').click();
 const updateResponse = await update;
 assert.equal(updateResponse.status(), 200);
 const updated = await updateResponse.json();
 assert.deepEqual(updated.updated, ['北京B区']);
 assert.deepEqual(updated.cache.regions.find(row => row.region === '西北B区'), originalNorthwest);
 await page.waitForFunction(() => document.querySelector('#unit-price-sync').textContent.includes('已更新 1 个地区'));
 assert.equal(await page.locator('#price-unit').textContent(), '¥2.000～¥2.800');
 assert.equal(await page.locator('#price-hourly').textContent(), '¥4.000～¥5.600');
 assert.equal(await page.locator('#price-total').textContent(), '¥8.000～¥11.200');
 const sourceAfterRefresh = await page.locator('#price-source').textContent();
 autodl.gpuUnitPrices = async (regions, { onRegion }) => {
   for (const region of regions) onRegion({ region, error: '合成页面暂不可读' });
 };
 const failure = page.waitForResponse(base + '/api/pricing/unit-prices');
 await page.locator('#sync-unit-prices').click();
 assert.equal((await failure).status(), 502);
 await page.waitForFunction(() => document.querySelector('#unit-price-sync').textContent.includes('未能更新单卡价'));
 assert.equal(await page.locator('#price-total').textContent(), '¥8.000～¥11.200');
 assert.equal(await page.locator('#price-source').textContent(), sourceAfterRefresh);
 autodl.gpuUnitPrices = readPrices;
 await field('expectedHours').fill('1');
 await field('gpuModel').selectOption('L20');await field('gpuCount').selectOption('1');await form.locator('[name=region][value="重庆A区"]').check();
 const drawer = page.locator('#account-dialog');
 const openAccount = () => page.locator('#open-account').click();
 const closeAccount = () => page.locator('#close-account').click();
 await page.locator('[data-view=notifications]').click();
 await openAccount();
 assert.equal(await drawer.isVisible(), true);
 assert.equal(calls, 0);
 assert.equal(walletCalls, 0);
 await page.locator('#sync-instances').click();
 await page.waitForFunction(() => document.querySelectorAll('#account-instances .instance-row').length === 3);
 assert.equal(calls,1);assert.equal(await page.locator('[data-source="syntheticrunning-abcdef12"]').isDisabled(),true);assert.equal(await page.locator('[data-source="syntheticunknown-abcdef12"]').isDisabled(),true);
 await page.locator('[data-source="' + source.id + '"]').click();
 assert.equal(await drawer.isHidden(), true);
 assert.equal(await page.locator('[data-view=dashboard]').getAttribute('aria-current'), 'page');
 assert.equal(await field('sourceId').inputValue(), source.id);
 assert.equal(await field('sourceId').evaluate(node => node === document.activeElement), true);
 // 克隆不填写 CUDA（随源实例环境）；地区锁定，型号和数量默认取源实例、可以更换。
 assert.equal(await field('cuda').inputValue(),'');assert.equal(await field('cuda').evaluate(n=>n.type==='hidden'&&!n.required),true);
 assert.equal(await field('gpuModel').inputValue(),'A100 80GB');assert.equal(await page.locator('#custom-gpu-field').isHidden(),true);assert.equal(await field('gpuModel').isDisabled(),false);assert.equal(await field('customGpuModel').isDisabled(),true);assert.equal(await field('gpuCount').inputValue(),'2');assert.equal(await field('gpuCount').isDisabled(),false);
 assert.deepEqual(await form.locator('[name=region]:checked').evaluateAll(ns=>ns.map(n=>n.value)),['北京B区']);assert.equal(await form.locator('[name=region]').evaluateAll(ns=>ns.every(n=>n.disabled)),true);
 // 新建目录有 L20，但同源同地区的只读克隆菜单里没有。核对不得改动目录、任务页或源实例。
 const catalogBefore=structuredClone(app.store.data.gpuCatalog), taskPageUrl=dom.url(), pageCount=context.pages().length;
 for(const [model,status,message] of [['RTX 4090','selectable','RTX 4090 · 可选'],['L20','missing','L20 · 没有列出此型号'],['A100 80GB','disabled','A100 80GB · 当前不可选']]){
  await field('gpuModel').selectOption(model);
  const result=page.waitForResponse(base+'/api/autodl/clone-model');
  await page.locator('#check-clone-model').click();
  const response=await result, body=await response.json();
  assert.equal(response.status(),200,JSON.stringify(body));
  assert.equal(body.status,status);
  await page.waitForFunction(text=>document.querySelector('#clone-model-status').textContent.includes(text),message);
  assert.equal(dom.url(),taskPageUrl);assert.equal(context.pages().length,pageCount);assert.equal(adapter.cloneCache,null);
 }
 assert.deepEqual(app.store.data.gpuCatalog,catalogBefore);assert.equal(posts.length,0);
 await field('copyDataDisk').uncheck();assert.match(await page.locator('#copy-disk-note').textContent(),/仅克隆系统盘/);
 assert.match(await page.locator('#clone-model-status').textContent(),/请选择源实例和目标型号/);
 await page.locator('[data-mode=create]').click();assert.equal(await field('gpuModel').inputValue(),'L20');assert.equal(await field('gpuModel').isEnabled(),true);assert.equal(await field('gpuCount').inputValue(),'1');assert.deepEqual(await form.locator('[name=region]:checked').evaluateAll(ns=>ns.map(n=>n.value)),['北京B区','重庆A区']);
 await page.locator('[data-mode=clone]').click();assert.equal(await field('gpuModel').inputValue(),'A100 80GB');
 await field('action').selectOption('execute');
 const startClone = page.getByRole('button', { name: '启动自动克隆并开机', exact: true });
 await startClone.click();
 await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('余额保护需要配置'));
 assert.equal(app.store.tasks().length, 0);
 await openAccount();
 await page.locator('#wallet-form [name=rememberToken]').check();await page.locator('#wallet-form [name=token]').fill(TOKEN);await page.locator('#wallet-form button[type=submit]').click();await page.waitForFunction(()=>document.querySelector('#wallet-balance').textContent==='¥3.500');assert.equal(await page.locator('#wallet-form [name=token]').inputValue(),'');assert.equal(await field('includeVouchers').isChecked(),false);assert.equal(await page.locator('#wallet-vouchers').textContent(),'¥50.000');
 await closeAccount();
 // 费用估算与可用余额分别显示，代金券按勾选计入可用余额。
 await field('expectedHours').fill('2');
 await field('balanceReserve').fill('1');
 assert.equal(await page.locator('#price-total').textContent(), '¥8.400');
 const budgetStatus = page.locator('#budget-status');
 assert.match(await budgetStatus.textContent(), /GPU 费用加保留余额约 ¥9.400.*可用余额 ¥3.500.*余额低于预估下限/);
 await field('includeVouchers').check();
 assert.equal(await page.locator('#price-total').textContent(), '¥8.400');
 assert.match(await budgetStatus.textContent(), /可用余额 ¥53.500（含代金券）/);
 assert.doesNotMatch(await budgetStatus.textContent(), /余额低于预估下限/);
 await field('includeVouchers').uncheck();
 assert.equal(await page.locator('#submit-task').isEnabled(), true);
 const missingTask=await page.evaluate(async()=>{try{await api('/api/tasks/missing-task/pause',{});return null;}catch(error){return {message:error.message,status:error.status};}});
 assert.equal(missingTask.status,404);assert.equal(missingTask.message.includes('旧版代码'),false);

 // 超过 30 秒后，普通状态刷新只更新提示。真正调整预算时再自动查询余额。
 const walletBeforePreview=walletCalls;
 walletNow+=31_000;
 await openAccount();
 await page.waitForFunction(()=>document.querySelector('#wallet-status').textContent.endsWith('余额可能已变动'));
 assert.equal(await page.locator('#wallet-balance').textContent(),'¥3.500');
 assert.equal(walletCalls,walletBeforePreview);
 await closeAccount();
 assert.match(await budgetStatus.textContent(), /余额待更新/);
 assets=100000;
 await field('expectedHours').fill('3');
 await field('expectedHours').press('Tab');
 await page.waitForFunction(()=>document.querySelector('#budget-status').textContent.includes('可用余额 ¥100.000'));
 assert.equal(walletCalls,walletBeforePreview+1);
 await field('expectedHours').fill('2');
 await field('expectedHours').press('Tab');
 assert.equal(walletCalls,walletBeforePreview+1);

 assets=110000;
 const walletBeforeRefresh=walletCalls;
 await page.locator('#refresh-budget-wallet').click();
 await page.waitForFunction(()=>document.querySelector('#budget-status').textContent.includes('可用余额 ¥110.000'));
 assert.equal(walletCalls,walletBeforeRefresh+1);
 const walletBeforeStart=walletCalls;
 await startClone.click();
 await page.waitForFunction(()=>document.querySelector('#task-count').textContent==='1');
 assert.equal(walletCalls,walletBeforeStart+1);
 const task=app.store.tasks()[0];
 assert.equal(task.config.action, 'execute');
 assert.equal(task.config.paidConsent, true);
 assert.equal(posts.at(-1).paidConsent, true);
 assert.equal(task.config.copyDataDisk,false);assert.equal(task.config.gpuModel,'A100 80GB');assert.equal(task.config.gpuCount,2);assert.deepEqual(task.config.regions,['北京B区']);
 assert.equal(task.config.expectedHours,2);assert.equal(task.config.balanceReserve,1);assert.equal(task.config.includeVouchers,false);
 assert.equal(task.balanceCheck.pendingQuote,true);assert.equal(task.state,'queued');assert.equal(task.operation,null);
 assert.equal(posts.at(-1).copyDataDisk,false);assert.equal(posts.at(-1).pricePolicy,'official');assert.equal(task.config.maxTotalHourly,null);
 assert.equal(await page.locator('#wallet-form [name=token]').inputValue(),'');assert.equal(app.wallet.publicState().rememberToken,true);
 await field('extraDiskGB').fill('1');
 assert.equal(await page.locator('#price-total').textContent(),'¥8.400');
 await field('extraDiskGB').fill('0');
 const before=calls;await page.evaluate(()=>new Promise(resolve=>window.addEventListener('appstatechange',resolve,{once:true})));assert.equal(calls,before);
 await openAccount();
 const drawerBody = drawer.locator('.account-dialog-body');
 for (const width of [1440, 1024, 768, 390, 320]) {
   await page.setViewportSize({ width, height: 844 });
   assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'page overflow at ' + width);
   assert.equal(await drawerBody.evaluate(node => node.scrollWidth > node.clientWidth + 1), false, 'drawer overflow at ' + width);
 }
 await page.locator('#toast').waitFor({ state: 'hidden', timeout: 10000 });
 await page.setViewportSize({ width: 320, height: 568 });
 await drawerBody.evaluate(node => { node.scrollTop = 0; });
 const rememberToken = drawer.locator('#wallet-form [name=rememberToken]');
 const remembered = await rememberToken.isChecked();
 await rememberToken.setChecked(!remembered);
 await rememberToken.setChecked(remembered);
 assert.ok(await drawerBody.evaluate(node => node.scrollTop > 0), 'wallet controls should scroll inside the drawer');
 const closeBox = await drawer.locator('#close-account').boundingBox();
 assert.ok(closeBox && closeBox.y >= 0 && closeBox.y + closeBox.height <= 568, 'close should remain on screen');
 await closeAccount();
 await openAccount();
 await drawerBody.evaluate(node => { node.scrollTop = 0; });
 await page.setViewportSize({ width: 1440, height: 1080 });
 await page.screenshot({ path: path.join(root, 'docs', 'account-sync.png') });
 await page.setViewportSize({ width: 390, height: 844 });
 await page.screenshot({ path: path.join(root, 'docs', 'account-sync-mobile.png') });
 await page.locator('#clear-wallet').click();await page.waitForFunction(()=>document.querySelector('#wallet-balance').textContent==='—');
 await closeAccount();
 await page.locator('[data-mode=create]').click();
 await selectSyntheticImage(page);
 await field('balanceGuard').uncheck();
 const postsBeforeCreate = posts.length;
 await page.getByRole('button', { name: '启动自动创建并开机', exact: true }).click();
 await page.waitForFunction(() => document.querySelector('#task-count').textContent === '2');
 const created = app.store.tasks().find(entry => entry.config.mode === 'create');
 assert.equal(posts.length, postsBeforeCreate + 1);
 assert.equal(posts.at(-1).paidConsent, true);
 assert.equal(created.config.paidConsent, true);
 assert.equal(created.config.balanceGuard, false);
 assert.equal(created.config.gpuModel, 'L20');
 rows=rows.slice(1);
 await page.locator('[data-mode=clone]').click();
 await page.locator('#refresh-sources').click();
 await page.waitForFunction(()=>document.querySelectorAll('#account-instances .instance-row').length===2);
 assert.equal(await field('sourceId').inputValue(),'');assert.equal(await field('sourceId').evaluate(n=>n.validity.valueMissing),true);
 assert.equal(JSON.stringify(app.store.publicState()).includes(TOKEN),false);assert.equal(fs.readFileSync(path.join(dir,'state.json'),'utf8').includes(TOKEN),false);
 // 真实 Chromium 对拦截的合成克隆菜单、复选框与 URL 进行演练。
 const cloneConfig=(extra={})=>normalizeConfig({provider:'autodl',mode:'clone',gpuModel:source.gpuModel,gpuCount:2,sourceId:source.id,maxGpuHourly:3,maxTotalHourly:6,maxStorageDaily:1,...extra});
 const openWith=async(options,config,id)=>{cloneOptions=options;adapter.cloneCache=null;return adapter.openClone({id,config});};
 for(const copyDataDisk of [true,false]){
  const config=cloneConfig({copyDataDisk}),result=await openWith({},config,'synthetic-clone-'+copyDataDisk);
  // AutoDL 不勾选数据盘时 copy_data_disk 为空字符串；源环境 CUDA 来自 image_cuda。
  const url=new URL(dom.url());assert.equal(url.searchParams.get('copy_data_disk'),copyDataDisk?'1':'');assert.equal(url.searchParams.get('use_address'),'');
  assert.equal(result.extraDiskGB,100);assert.equal(result.sourceCuda,'12.1');assert.equal(result.id,source.id);
 }
 // 10分钟内再次打开同一任务的克隆页：直接打开已读到的地址，不再展开源实例的菜单。
 const reads=rowReads,cached=await adapter.openClone({id:'synthetic-clone-false',config:cloneConfig({copyDataDisk:false})});
 assert.equal(rowReads,reads);assert.equal(cached.sourceCuda,'12.1');assert.match(dom.url(),/\/cloneInstance\?/);
 // 页面不符时停止且不继续：没有“源实例不受影响”说明、选中“克隆给他人”、继续不可用、克隆入口不可用、要求转移服务地址、缺少源环境 CUDA。
 for(const [options,code] of [[{notice:false},'CLONE_DOM'],[{othersSelected:true},'CLONE_DOM'],[{continueDisabled:true},'CLONE_LIMIT'],[{cloneDisabled:true},'SOURCE_UNAVAILABLE'],[{useAddress:true},'CLONE_URL'],[{imageCuda:''},'CUDA_SOURCE']]){
  await assert.rejects(openWith(options,cloneConfig(),'synthetic-guard-'+code+JSON.stringify(options)),e=>e.code===code,JSON.stringify(options));
  assert.equal(adapter.cloneCache,null,JSON.stringify(options));
 }
 // 克隆到其他型号：源环境 CUDA 12.1 不满足 Blackwell（如 RTX 5090）要求的 12.8，读克隆页时就停止。
 await assert.rejects(openWith({},cloneConfig({gpuModel:'RTX 5090'}),'synthetic-arch'),e=>e.code==='CUDA_ARCH'&&/12\.8/.test(e.message));
 // 只允许点击文字完全相同的“更多”“克隆实例”“继续”；菜单项文字不同（例如被替换成“释放实例”）时不点击。
 await assert.rejects(openWith({menuText:'释放实例'},cloneConfig(),'synthetic-wrong-menu'),e=>e.code==='CLONE_DOM');
 await dom.goto(official+'/console/instance/list');await assert.rejects(adapter.cloneClick(dom.locator('#start'),'开机'),e=>e.code==='SOURCE_GUARD');
 await assert.rejects(adapter.cloneClick(dom.locator('#start'),'更多'),e=>e.code==='SOURCE_GUARD');
 // 源实例的其他操作（开机、无卡模式、释放、重置、更换镜像等）一次都没有被点击。
 // 西北 B 区、单张 4090、源环境 CUDA 12.4。实际走各自的打开页面、筛选、扫描和候选排序路径。
 exactScan=true;
 domSource={...source,region:'西北B区'};
 cloneOptions={regionSlug:'northwest-B',imageCuda:'12.4'};
 adapter.cloneCache=null;
 for(const mode of ['create','clone']){
   const config=normalizeConfig({provider:'autodl',mode,gpuModel:'RTX 4090',gpuCount:1,regions:['西北B区'],sourceId:source.id,
     cuda:'12.4',imagePath:['PyTorch','2.4.0','3.11','12.4'],maxGpuHourly:3,maxTotalHourly:3,maxStorageDaily:1});
   const observation=await adapter.probe({id:'synthetic-northwest-'+mode,config});
   assert.equal(observation.source?.sourceCuda,mode==='clone'?'12.4':undefined);
   assert.match(dom.url(),mode==='clone'?/\/cloneInstance\?/:/\/create$/);
   const picked=await dom.locator('label.el-checkbox:has(input:checked)').allTextContents();
   assert.deepEqual(picked.map(label=>label.trim()),['RTX 4090']);
   assert.equal(await adapter.radioLabel('西北B区').locator('input').isChecked(),true);
   assert.equal(await adapter.radioLabel('1').locator('input').isChecked(),true);
   const candidate=selectCandidate(observation.hosts,config,observation.source);
   assert.equal(candidate?.id,'synthetic-host-2');
   assert.equal(candidate?.gpuModel,'RTX 4090');
 }
 exactScan=false;
 domSource=source;
 await dom.waitForTimeout(100);assert.deepEqual(danger,[]);
 const noCopy=cloneConfig({copyDataDisk:false});
 await dom.goto(base+'/fixture/prepared');const originalUrl=dom.url(),count=context.pages().length;
 adapter.findInstanceRow=async()=>{assert.notEqual(adapter.page,dom);return{info:source};};await adapter.revalidateSource({config:noCopy});assert.equal(adapter.page,dom);assert.equal(dom.url(),originalUrl);assert.equal(context.pages().length,count);
 adapter.findInstanceRow=async()=>({info:{...source,running:true,stopped:false}});await assert.rejects(adapter.revalidateSource({config:noCopy}),e=>e.code==='SOURCE_UNAVAILABLE');assert.equal(adapter.page,dom);assert.equal(context.pages().length,count);
 await openAccount();
 await page.locator('#logout-browser').click();
 assert.equal(await page.locator('#logout-dialog').isVisible(), true);
 await page.locator('#logout-cancel').click();
 assert.equal(await page.locator('#logout-dialog').isVisible(), false);
 assert.equal(await drawer.isVisible(), true);
 assert.equal(await page.evaluate(() => document.activeElement.id), 'logout-browser');
 assert.equal(app.store.tasks().some(t => t.state === 'queued'), true);
 await page.locator('#logout-browser').click();await page.locator('#logout-clear-credentials').check();await page.locator('#confirm-logout').click();await page.waitForFunction(()=>!document.querySelector('#logout-dialog').open);assert.equal(app.store.tasks().filter(t=>t.config.provider==='autodl').every(t=>t.state==='paused'),true);assert.equal(app.wallet.publicState().configured,false);assert.equal(app.ai.publicState().hasKey,false);
 assert.equal(forbiddenCalls,0);assert.deepEqual(blocked,[]);assert.deepEqual(errors,[]);assert.deepEqual(manualPriceRequests,[]);
 assert.equal(priceSyncRequests, 3);
 console.log('账户页面与本地DOM演练通过：实例同步、源选择与字段锁定/恢复、同源克隆菜单的仅型号标签、禁用与缺失型号，西北 B 区单卡 RTX 4090 的新建与克隆筛选（排除 4090D、5090）、运行及未知源禁用、数据盘选择、凭据记住及清除、缓存单价估算与刷新、余额刷新与代金券、等待完整报价时正常入队、退出取消与确认、可选余额保护、5种宽度布局，以及复选框URL校验和独立源核验。引擎未启动，无真实账号、租卡或外部通知。');
} finally {
 await browser?.close();await app?.close();const target=path.resolve(dir);if(!target.startsWith(path.resolve(os.tmpdir())+path.sep)||!path.basename(target).startsWith('autodl-account-ui-isolated-'))throw Error('invalid isolated cleanup target');fs.rmSync(target,{recursive:true,force:true});
}
