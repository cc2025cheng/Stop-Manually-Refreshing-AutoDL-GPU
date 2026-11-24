import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createApplication } from '../src/server.mjs';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { SyntheticAdapter } from '../tests/fixtures/synthetic-adapter.mjs';
import { seedGpuCatalog } from '../tests/fixtures/gpu-catalog.mjs';
import { SYNTHETIC_IMAGES, syntheticImageOptions, selectSyntheticImage } from '../tests/fixtures/images.mjs';
import { AppError } from '../src/errors.mjs';
import { Store } from '../src/store.mjs';
import { summarizePrivateImages } from '../src/adapters/autodl-images.mjs';
import { createImagePage, consoleImagePage, DEFAULT_CREATE_CONFIG, DEFAULT_CONSOLE_CONFIG } from '../tests/fixtures/custom-image-pages.mjs';

// 我的镜像、社区镜像的合成只读结果（形状与真实适配器一致，内容为合成数据）。
const SYNTHETIC_PRIVATE = summarizePrivateImages([
  ['image-synthetic01', '合成训练环境', '12.1'], ['image-synthetic02', '合成推理环境', '11.8'], ['image-synthetic03', '保存中镜像', '12.1', false],
  ['image-synthetic04', '重名环境', '12.1'], ['image-synthetic05', '重名环境', '12.1'], ['image-synthetic06', '昇腾环境', null],
].map(([id, name, cuda, ready = true]) => ({ id, name, status: ready ? '就绪' : '保存中', ready, share: '私有镜像', framework: 'PyTorch 2.1.0', python: '3.10', cuda,
  cudaNote: cuda ? '' : '基于 CANN，本程序只支持 NVIDIA CUDA 环境' })));
const SYNTHETIC_COMMUNITY = [{ version: 'v1.2', cuda: '12.1', framework: 'PyTorch:2.1.0', selectable: true, problem: '' },
  { version: 'v1.3', cuda: null, framework: 'PyTorch:2.1.0', selectable: false, problem: '页面没有写明 CUDA 版本' }, { version: 'v2.0', cuda: '12.4', framework: 'PyTorch:2.3.0', selectable: true, problem: '' }];

// 隔离的本地页面与合成菜单；引擎不启动，禁止真实付费和外部调用。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-images-ui-isolated-'));
const errors = [], blocked = [], requests = [], ids = ['#image-framework','#image-version','#image-python','#image-cuda'];
const source = {id:'syntheticimage-source',region:'北京B区',gpuModel:'RTX 4090',gpuCount:1,stopped:true,running:false};
let app, browser, ready = true, responseMode = 'normal', forbiddenCalls = 0, releaseRead, customMode = 'normal', releaseCustom;
const customRequests = [], manualPriceRequests = [];
const forbidden = async () => { forbiddenCalls++; throw Error('镜像回归禁止真实操作'); };
const fixture = '<!doctype html><meta charset="utf-8"><style>[hidden]{display:none!important}.panel{display:flex}.el-cascader-menu{width:190px;margin:0;padding:10px;list-style:none}.el-cascader-node{padding:8px;cursor:pointer}.is-disabled{color:#aaa}input{width:650px}</style>' +
  '<label role="radio">基础镜像<input type="radio" checked></label><div class="el-cascader"><input readonly value="PyTorch / 2.8.0 / 3.12(ubuntu22.04) / 12.8"></div><div class="panel" hidden></div>' +
  '<script>const images='+JSON.stringify(SYNTHETIC_IMAGES)+';const titles=["框架名称","框架版本","Python版本","CUDA版本"];let parts=images[1].slice();const panel=document.querySelector(".panel"),input=document.querySelector(".el-cascader input");' +
  // 与 Element 级联菜单一致：已展开路径上的节点带 in-active-path。?lazy=1 时首次展开某个节点要约300ms，期间仍显示上一分支的下一级。
  'const lazy=new URLSearchParams(location.search).has("lazy"),loaded=new Set();' +
  'function render(){panel.replaceChildren();for(let level=0;level<Math.min(parts.length+1,4);level++){const menu=document.createElement("ul");menu.className="el-cascader-menu";const title=document.createElement("li");title.className="el-cascader-node is-disabled";title.textContent=titles[level];menu.append(title);const matches=images.filter(row=>parts.slice(0,level).every((v,i)=>row[i]===v));const labels=[...new Set(matches.map(row=>row[level]))];for(const label of labels.concat(level===0?["Disabled framework"]:[])){const node=document.createElement("li");node.className="el-cascader-node";if(parts[level]===label)node.classList.add(level<3?"in-active-path":"is-active");if(label==="Disabled framework"){node.classList.add("is-disabled");node.setAttribute("aria-disabled","true")}const span=document.createElement("span");span.className="el-cascader-node__label";span.textContent=(level===3?titles[level]:"")+label;node.append(span);node.addEventListener("click",()=>{if(node.classList.contains("is-disabled"))return;const key=parts.slice(0,level).concat(label).join("/");if(level<3&&lazy&&!loaded.has(key)){const icon=document.createElement("i");icon.className="el-icon-loading";node.append(icon);setTimeout(()=>{loaded.add(key);parts=parts.slice(0,level).concat(label);render();},300);return;}loaded.add(key);parts=parts.slice(0,level).concat(label);if(level===3){input.value=parts.join(" / ");panel.hidden=true}else render()});menu.append(node)}panel.append(menu)}}input.addEventListener("click",()=>{panel.hidden=!panel.hidden;if(!panel.hidden)render()});</script>';

try {
  const autodl = Object.assign(new SyntheticAdapter(), {
    sessionStatus: () => ({state:ready?'ready':'expired',browserOpen:true,label:ready?'会话可用':'登录已失效',message:'隔离会话',checkedAt:1}),
    login:forbidden,checkLogin:forbidden,submit:forbidden,reconcile:forbidden,
    instances:async()=>[source],
    customImages:async request=>{
      customRequests.push(request);
      if(customMode==='deferred') await new Promise(resolve=>{releaseCustom=resolve;});
      if(customMode==='failure') throw new AppError('IMAGE_MISSING','合成：社区镜像搜索结果中没有完整名称相同的镜像');
      return request.source==='private'?{source:'private',images:SYNTHETIC_PRIVATE,from:'隔离合成我的镜像',checkedAt:Date.now()}
        :{source:'community',name:request.name,versions:SYNTHETIC_COMMUNITY,from:'隔离合成社区镜像',checkedAt:Date.now()};
    },
    imageOptions:async prefix=>{
      requests.push([...prefix]);
      const mode=responseMode;
      if(mode==='deferred') await new Promise(resolve=>{releaseRead=resolve;});
      const result=await syntheticImageOptions(prefix);
      if(mode==='empty'||mode==='deferred')result.options=[];
      if(mode==='removed'&&prefix.length===1&&prefix[0]==='PyTorch')result.options=result.options.filter(item=>item.label!=='2.8.0');
      if(responseMode==='disabled')result.options=result.options.map(item=>({...item,disabled:true}));
      if(responseMode==='duplicate')result.options=[{label:'PyTorch',disabled:false},{label:'PyTorch',disabled:false}];
      return result;
    },
  });
  // 启动应用前写入上次同步的合成型号目录和单价。
  const saved = new Store(dir);
  seedGpuCatalog(saved);
  saved.patchData({ gpuUnitPrices: { regions: [
    { region: '北京B区', checkedAt: Date.now(), models: [{ model: 'RTX 4090', min: 1.98, max: 1.98 }] },
  ] } });
  app=createApplication({runtimeDir:dir,startEngine:false,adapters:{autodl},aiOptions:{fetchImpl:forbidden},walletOptions:{fetchImpl:forbidden}});
  await new Promise((resolve,reject)=>{app.server.once('error',reject);app.server.listen(0,'127.0.0.1',resolve);});
  const base='http://127.0.0.1:'+app.server.address().port;
  const executablePath=[process.env.AI_TEST_BROWSER, chromium.executablePath(),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean).find(file=>fs.existsSync(file));
  if(!executablePath)throw Error('未找到测试浏览器');
  browser=await chromium.launch({executablePath,headless:true});
  const context=await browser.newContext({viewport:{width:1440,height:1080},serviceWorkers:'block'});
  context.on('page',page=>page.on('pageerror',error=>errors.push(error.message)));
  await context.route('**/*',async route=>{
    const url=new URL(route.request().url());
    if(url.origin!==base){blocked.push(url.href);return route.abort();}
    if (['/api/pricing/preview', '/api/wallet/preflight'].includes(url.pathname)) manualPriceRequests.push(url.pathname);
    if(url.pathname==='/fixture/images')return route.fulfill({contentType:'text/html; charset=utf-8',body:fixture});
    if(url.pathname==='/api/autodl/images'&&responseMode==='missing')return route.fulfill({status:404,json:{error:'NOT_FOUND',message:'接口不存在'}});
    if(url.pathname==='/api/autodl/images'&&responseMode==='failure')return route.fulfill({status:503,json:{error:'NETWORK',message:'合成菜单暂时无法读取'}});
    return route.continue();
  });
  const page=await context.newPage();await page.goto(base);await page.waitForFunction(()=>document.querySelector('#connection').textContent==='已连接');
  const form=page.locator('#task-form'),field=name=>form.locator('[name='+name+']');
  const values=id=>page.locator(id).locator('option').evaluateAll(options=>options.filter(o=>o.value&&!o.disabled).map(o=>o.value));
  const waitChoice=async (id,label)=>page.waitForFunction(([id,label])=>{const s=document.querySelector(id);return !s.disabled&&[...s.options].some(o=>o.value===label&&!o.disabled);},[id,label]);
  const refresh=async()=>{await page.evaluate(()=>refresh());};
  const cacheKey='autodl.official-images.v1',createPath=SYNTHETIC_IMAGES[1].join(' / ');
  const loaded=()=>page.waitForFunction(()=>document.querySelector('#connection').textContent==='已连接');
  const reload=async()=>{await page.reload();await loaded();};
  const stored=()=>page.evaluate(key=>localStorage.getItem(key),cacheKey);
  const loadCache=async raw=>{await page.evaluate(([key,value])=>localStorage.setItem(key,value),[cacheKey,raw]);await reload();};
  const sync=async()=>{await page.locator('#sync-images').click();await page.waitForFunction(()=>!document.querySelector('#sync-images').disabled);};
  const assertPath=async parts=>{
    assert.equal(await field('imagePath').inputValue(),parts.length===4?parts.join(' / '):'');
    assert.equal(await field('cuda').inputValue(),parts.length===4?parts[3]:'');
  };
  assert.equal(await field('imagePath').inputValue(),'');assert.equal(await field('cuda').inputValue(),'');
  assert.equal(await field('imagePath').getAttribute('readonly'),'');assert.equal(await field('cuda').evaluate(n=>n.type==='hidden'&&n.required),true);
  for(const id of ids)assert.equal(await page.locator(id).isDisabled(),true);
  assert.deepEqual(requests,[]);
  await field('gpuModel').selectOption('RTX 4090');await field('action').selectOption('observe');
  await selectSyntheticImage(page);
  assert.deepEqual(requests,[[],['PyTorch'],['PyTorch','2.1.0'],['PyTorch','2.1.0','3.10(ubuntu22.04)']]);
  assert.deepEqual(await values(ids[3]),['12.1']);await assertPath(SYNTHETIC_IMAGES[0]);
  assert.equal(await page.locator('#price-total').textContent(),'¥1.980');
  const beforeNewBranch=requests.length;
  await page.locator(ids[1]).selectOption('2.8.0');
  await assertPath([]);assert.equal(await page.locator('#price-total').textContent(),'¥1.980');
  assert.equal(await page.locator(ids[2]).isDisabled(),true);assert.equal(await page.locator(ids[3]).isDisabled(),true);
  assert.equal(await page.locator('#sync-images').textContent(),'补读Python（系统）');assert.equal(requests.length,beforeNewBranch);
  await selectSyntheticImage(page,SYNTHETIC_IMAGES[1]);
  assert.deepEqual(requests.slice(beforeNewBranch),[['PyTorch','2.8.0'],['PyTorch','2.8.0','3.12(ubuntu22.04)']]);
  assert.deepEqual(await values(ids[3]),['12.8','13.0']);await assertPath(SYNTHETIC_IMAGES[1]);

  // 重开页面及已读分支之间切换均只用缓存；新分支须主动补读。
  let before=requests.length;await reload();await assertPath(SYNTHETIC_IMAGES[1]);
  assert.equal(requests.length,before);assert.match(await page.locator('#image-status').textContent(),/已恢复上次选择/);
  await page.locator(ids[1]).selectOption('2.1.0');await waitChoice(ids[2],'3.10(ubuntu22.04)');
  assert.equal(await page.locator(ids[2]).inputValue(),'');await assertPath([]);
  await selectSyntheticImage(page,SYNTHETIC_IMAGES[0]);assert.equal(requests.length,before);
  await page.locator(ids[0]).selectOption('Miniconda');assert.equal(await page.locator(ids[1]).isDisabled(),true);
  assert.equal(await page.locator('#sync-images').textContent(),'补读框架版本');assert.equal(requests.length,before);
  await selectSyntheticImage(page,SYNTHETIC_IMAGES[3]);assert.equal(requests.length,before+3);
  before=requests.length;await selectSyntheticImage(page,SYNTHETIC_IMAGES[1]);assert.equal(requests.length,before);
  await sync();await assertPath(SYNTHETIC_IMAGES[1]);
  assert.deepEqual(requests.slice(before),[[],['PyTorch'],['PyTorch','2.8.0'],['PyTorch','2.8.0','3.12(ubuntu22.04)']]);
  const goodCache=await stored();assert.deepEqual(JSON.parse(goodCache).selection,SYNTHETIC_IMAGES[1]);

  await field('gpuModel').selectOption('RTX 4090');await field('action').selectOption('observe');
  await page.locator('#open-account').click();
  await page.locator('#sync-instances').click();await page.waitForFunction(()=>document.querySelector('#task-form').elements.sourceId.options.length===2);
  await page.locator('#close-account').click();
  await page.locator('[data-mode=clone]').click();await field('sourceId').selectOption(source.id);
  // 克隆不填写 CUDA：环境随源实例系统盘，首次检查时从 AutoDL 克隆页读取。
  assert.equal(await field('cuda').inputValue(),'');assert.equal(await field('cuda').evaluate(n=>n.type==='hidden'&&!n.required),true);
  assert.equal(await field('imagePath').isDisabled(),true);
  assert.equal(await page.locator('#create-fields select').evaluateAll(selects=>selects.every(s=>s.disabled&&!s.required)),true);
  assert.equal(await form.evaluate(form=>form.checkValidity()),true);
  await page.locator('[data-mode=create]').click();await assertPath(SYNTHETIC_IMAGES[1]);

  // 请求失败不丢弃选择；新菜单确认移除/禁用选项才清掉，不回退版本。
  for(const mode of ['failure','missing','duplicate']){
    responseMode=mode;await sync();
    const expected=mode==='missing'?'旧版代码':mode==='duplicate'?'重名选项':'同步失败';
    assert.match(await page.locator('#image-status').textContent(),new RegExp(expected));
    await assertPath(SYNTHETIC_IMAGES[1]);assert.equal(await page.locator(ids[0]).isDisabled(),false);
  }
  responseMode='removed';before=requests.length;await sync();await assertPath([]);
  assert.deepEqual(requests.slice(before),[[],['PyTorch']]);
  assert.equal(await page.locator(ids[1]).inputValue(),'');assert.deepEqual(await values(ids[1]),['2.1.0']);
  assert.equal(JSON.parse(await stored()).menus.some(menu=>menu.prefix[1]==='2.8.0'),false);
  before=requests.length;await reload();assert.equal(requests.length,before);await assertPath([]);
  assert.equal(await page.locator(ids[1]).inputValue(),'');assert.deepEqual(await values(ids[1]),['2.1.0']);
  responseMode='normal';await sync();assert.equal(await page.locator(ids[1]).inputValue(),'');
  await selectSyntheticImage(page,SYNTHETIC_IMAGES[1]);await assertPath(SYNTHETIC_IMAGES[1]);
  for(const mode of ['empty','disabled']){
    await loadCache(goodCache);responseMode=mode;await sync();await assertPath([]);
    assert.match(await page.locator('#image-status').textContent(),/暂无可用/);assert.equal(await page.locator(ids[0]).isDisabled(),true);
    assert.deepEqual(JSON.parse(await stored()).selection,[]);
  }
  responseMode='normal';await loadCache(goodCache);

  // 旧请求故意返回空根菜单，切模式和改选后不得覆盖当前选择或持久缓存。
  responseMode='deferred';await page.locator('#sync-images').click();
  while(!releaseRead)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(await page.evaluate(()=>imageSelectionReady()),false);
  await page.locator('[data-mode=clone]').click();await page.locator('[data-mode=create]').click();
  await selectSyntheticImage(page,SYNTHETIC_IMAGES[0]);
  const lateResponse=page.waitForResponse(response=>response.url()===base+'/api/autodl/images');
  responseMode='normal';releaseRead();releaseRead=null;await (await lateResponse).finished();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await assertPath(SYNTHETIC_IMAGES[0]);assert.deepEqual(JSON.parse(await stored()).selection,SYNTHETIC_IMAGES[0]);
  before=requests.length;await reload();await assertPath(SYNTHETIC_IMAGES[0]);assert.equal(requests.length,before);

  responseMode='deferred';await page.locator('#sync-images').click();
  while(!releaseRead)await new Promise(resolve=>setImmediate(resolve));
  ready=false;await refresh();assert.equal(await page.locator('#sync-images').isDisabled(),true);await assertPath(SYNTHETIC_IMAGES[0]);
  const expiredResponse=page.waitForResponse(response=>response.url()===base+'/api/autodl/images');
  responseMode='normal';releaseRead();releaseRead=null;await (await expiredResponse).finished();
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  before=requests.length;await reload();await assertPath(SYNTHETIC_IMAGES[0]);assert.equal(requests.length,before);
  assert.equal(await page.locator(ids[0]).isDisabled(),true);assert.equal(await page.locator('#sync-images').isDisabled(),true);
  ready=true;await refresh();assert.equal(await page.locator(ids[0]).isDisabled(),false);

  // 损坏/旧格式缓存和无效选择不能组成完整路径，不会在进入页面时补读。
  before=requests.length;
  for(const raw of ['{',JSON.stringify({version:0,selection:SYNTHETIC_IMAGES[1],menus:[]})]){
    await loadCache(raw);await assertPath([]);assert.equal(await page.locator(ids[0]).isDisabled(),true);
  }
  const disabledCache=JSON.parse(goodCache);
  disabledCache.menus.find(menu=>!menu.prefix.length).options.find(option=>option.label==='PyTorch').disabled=true;
  await loadCache(JSON.stringify(disabledCache));await assertPath([]);assert.equal(await page.locator(ids[0]).inputValue(),'');
  assert.equal(requests.length,before);

  // AI 主动填入时已读的菜单也会保存；重新打开页面无需再同步。
  await loadCache(JSON.stringify({version:1,selection:[],menus:[]}));
  const planned=SYNTHETIC_IMAGES[1],levels=await Promise.all(planned.map(async(label,level)=>({level,label,options:(await syntheticImageOptions(planned.slice(0,level))).options})));
  assert.equal(await page.evaluate(result=>window.applyImagePlan(result,window.getImagePlanRevision()),{complete:true,path:planned,levels,checkedAt:Date.now()}),true);
  before=requests.length;await reload();await assertPath(planned);assert.equal(requests.length,before);

  // 浏览器禁用持久存储时，本页仍可完成手动选择，并说明无法跨页面保留。
  const memoryPage=await context.newPage();
  await memoryPage.addInitScript(()=>{
    const read=Storage.prototype.getItem,write=Storage.prototype.setItem;
    Storage.prototype.getItem=function(key){if(key==='autodl.official-images.v1')throw Error('合成存储被禁用');return read.call(this,key);};
    Storage.prototype.setItem=function(key,value){if(key==='autodl.official-images.v1')throw Error('合成存储已满');return write.call(this,key,value);};
  });
  await memoryPage.goto(base);await memoryPage.waitForFunction(()=>document.querySelector('#connection').textContent==='已连接');
  await selectSyntheticImage(memoryPage,planned);
  assert.equal(await memoryPage.locator('[name=imagePath]').inputValue(),createPath);
  assert.match(await memoryPage.locator('#image-status').textContent(),/无法保存缓存/);await memoryPage.close();
  await field('gpuModel').selectOption('RTX 4090');await field('action').selectOption('observe');
  for(const width of [1440,1024,768,390,320]){
    await page.setViewportSize({width,height:1080});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth+1),false,'image page overflow '+width);
  }
  await page.locator('#toast').waitFor({state:'hidden',timeout:10000});
  await page.setViewportSize({width:1440,height:1080});await form.screenshot({path:path.join(root,'docs','official-images.png')});
  await page.setViewportSize({width:390,height:844});await form.screenshot({path:path.join(root,'docs','official-images-mobile.png')});
  // ---- 我的镜像、社区镜像：表单切换来源、只读同步与搜索、选择后带入 CUDA、保留费用估算、建任务核对；全部为合成结果 ----
  await page.setViewportSize({width:1440,height:1080});
  const sourceRadio=value=>page.locator('#task-form input[name=imageSource][value='+value+']');
  const payload=()=>page.evaluate(()=>taskPayload());
  const optionsOf=selector=>page.locator(selector+' option').evaluateAll(list=>list.filter(o=>o.value).map(o=>[o.value,o.disabled]));
  const toastHas=text=>page.waitForFunction(text=>document.querySelector('#toast').textContent.includes(text),text);
  const waitTasks=async count=>{for(const deadline=Date.now()+10000;app.store.tasks().length<count;await new Promise(resolve=>setTimeout(resolve,50)))if(Date.now()>deadline)throw Error('任务未建立：'+await page.locator('#toast').textContent());};
  await field('gpuModel').selectOption('RTX 4090');await field('action').selectOption('observe');
  assert.equal(await sourceRadio('official').isChecked(),true);assert.equal(await page.locator('#private-image-fields').isHidden(),true);
  assert.equal(await page.locator('#price-total').textContent(),'¥1.980');
  await sourceRadio('private').check();
  assert.equal(await page.locator('#official-image-fields').isHidden(),true);assert.equal(await page.locator('#private-image-fields').isVisible(),true);
  assert.equal(await field('cuda').inputValue(),'');assert.equal(await page.locator('#price-total').textContent(),'¥1.980');
  assert.equal(await page.evaluate(()=>imageSelectionReady()),false);assert.equal(await page.evaluate(()=>window.getImagePlanRevision()),null);
  await page.locator('#submit-task').click();await toastHas('请同步我的镜像');
  await page.locator('#sync-private-images').click();await page.waitForFunction(()=>!document.querySelector('#private-image').disabled);
  assert.deepEqual(customRequests.at(-1),{source:'private'});
  // 重名、未就绪、CUDA 未知的镜像列出但不能选。
  assert.deepEqual(await optionsOf('#private-image'),[['image-synthetic01',false],['image-synthetic02',false],['image-synthetic03',true],['image-synthetic04',true],['image-synthetic05',true],['image-synthetic06',true]]);
  await page.locator('#private-image').selectOption('image-synthetic02');
  assert.equal(await field('cuda').inputValue(),'11.8');assert.equal(await page.evaluate(()=>imageSelectionReady()),true);
  let data=await payload();assert.equal(data.imageSource,'private');assert.deepEqual(data.imageRef,{name:'合成推理环境',id:'image-synthetic02'});assert.deepEqual(data.imagePath,[]);
  assert.match(await page.locator('#private-image-status').textContent(),/UUID image-synthetic02/);
  // 更换镜像身份时仍用所选 GPU 和地区的缓存单价。
  await page.locator('#private-image').selectOption('image-synthetic01');
  assert.equal(await page.locator('#price-total').textContent(),'¥1.980');assert.equal(await field('cuda').inputValue(),'12.1');
  // 重新同步保留仍可选的选择。
  await page.locator('#sync-private-images').click();await page.waitForFunction(()=>!document.querySelector('#private-image').disabled);
  assert.equal(await page.locator('#private-image').inputValue(),'image-synthetic01');
  await page.locator('#submit-task').click();await waitTasks(1);
  // 新任务排在列表最前面。
  const privateTask=app.store.tasks()[0];
  assert.equal(privateTask.config.imageSource,'private');assert.deepEqual(privateTask.config.imageRef,{name:'合成训练环境',id:'image-synthetic01'});assert.equal(privateTask.config.cuda,'12.1');
  await page.locator('#open-task-queue').click();
  await page.locator('#tasks').getByText(/我的镜像/).waitFor();
  await page.locator('[data-view=dashboard]').click();
  // 社区镜像：按完整名称搜索版本；回车搜索不提交表单；改名称后旧版本失效。
  await sourceRadio('community').check();
  assert.equal(await field('cuda').inputValue(),'');assert.equal(await page.evaluate(()=>imageSelectionReady()),false);
  const taskCount=app.store.tasks().length;
  await page.locator('#community-image-name').fill('synthetic/yolo-demo');await page.locator('#community-image-name').press('Enter');
  await page.waitForFunction(()=>!document.querySelector('#community-image-version').disabled);
  assert.deepEqual(customRequests.at(-1),{source:'community',name:'synthetic/yolo-demo'});assert.equal(app.store.tasks().length,taskCount);
  assert.deepEqual(await optionsOf('#community-image-version'),[['v1.2',false],['v1.3',true],['v2.0',false]]);
  await page.locator('#community-image-version').selectOption('v2.0');assert.equal(await field('cuda').inputValue(),'12.4');
  assert.equal(await page.locator('#price-total').textContent(),'¥1.980');
  await page.locator('#community-image-name').fill('synthetic/yolo-demo-2');
  assert.equal(await field('cuda').inputValue(),'');assert.equal(await page.locator('#community-image-version').isDisabled(),true);
  await page.locator('#community-image-name').fill('demo:v1');await page.locator('#search-community-image').click();
  assert.match(await page.locator('#community-image-status').textContent(),/不含“:v版本”/);assert.equal(customRequests.at(-1).name,'synthetic/yolo-demo');
  // 搜索失败不沿用旧版本。
  await page.locator('#community-image-name').fill('synthetic/yolo-demo');await page.locator('#search-community-image').click();
  await page.waitForFunction(()=>!document.querySelector('#community-image-version').disabled);await page.locator('#community-image-version').selectOption('v1.2');
  customMode='failure';await page.locator('#search-community-image').click();await page.waitForFunction(()=>document.querySelector('#community-image-status').textContent.startsWith('搜索失败'));
  assert.equal(await page.locator('#community-image-version').isDisabled(),true);assert.equal(await field('cuda').inputValue(),'');customMode='normal';
  // 会话失效时进行中的搜索结果不采用，已读的镜像信息清空。
  customMode='deferred';await page.locator('#search-community-image').click();
  while(!releaseCustom)await new Promise(resolve=>setImmediate(resolve));
  ready=false;await refresh();customMode='normal';releaseCustom();releaseCustom=null;
  await page.waitForFunction(()=>document.querySelector('#search-community-image').textContent==='搜索版本');
  ready=true;await refresh();
  assert.equal(await page.locator('#community-image-version').isDisabled(),true);assert.equal(await page.locator('#private-image').isDisabled(),true);
  await sourceRadio('private').check();assert.equal(await page.evaluate(()=>imageSelectionReady()),false);
  assert.match(await page.locator('#private-image-status').textContent(),/登录状态已变化/);
  // 重新同步、选择后建立社区镜像任务（另一型号避免与前一个任务冲突）。
  await sourceRadio('community').check();
  await page.locator('#community-image-name').fill('synthetic/yolo-demo');await page.locator('#search-community-image').click();
  await page.waitForFunction(()=>!document.querySelector('#community-image-version').disabled);
  await page.locator('#community-image-version').selectOption('v1.2');assert.equal(await field('cuda').inputValue(),'12.1');
  await field('gpuModel').selectOption('L20');await page.locator('#submit-task').click();await waitTasks(2);
  const communityTask=app.store.tasks()[0];
  assert.equal(communityTask.config.imageSource,'community');assert.deepEqual(communityTask.config.imageRef,{name:'synthetic/yolo-demo',version:'v1.2'});
  // 窄屏下新增区域不横向溢出；截图只写到指定的临时目录，不改动仓库里的截图。
  for(const width of [1440,768,390,320]){
    await page.setViewportSize({width,height:1080});
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth+1),false,'community image overflow '+width);
  }
  if(process.env.IMAGES_UI_SHOT_DIR){await page.setViewportSize({width:1440,height:1080});await page.locator('#create-fields').screenshot({path:path.join(process.env.IMAGES_UI_SHOT_DIR,'custom-community.png')});}
  await sourceRadio('private').check();await page.locator('#sync-private-images').click();await page.waitForFunction(()=>!document.querySelector('#private-image').disabled);
  await page.locator('#private-image').selectOption('image-synthetic02');
  for(const width of [390,320]){await page.setViewportSize({width,height:1080});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>window.innerWidth+1),false,'private image overflow '+width);}
  if(process.env.IMAGES_UI_SHOT_DIR){await page.setViewportSize({width:1440,height:1080});await page.locator('#create-fields').screenshot({path:path.join(process.env.IMAGES_UI_SHOT_DIR,'custom-private.png')});}
  // 切回官方：恢复原四级选择和 CUDA，AI 填入重新可用；克隆不带镜像来源。
  await page.setViewportSize({width:1440,height:1080});await sourceRadio('official').check();
  await assertPath(planned);assert.notEqual(await page.evaluate(()=>window.getImagePlanRevision()),null);
  data=await payload();assert.equal(data.imageSource,'official');assert.equal(data.imageRef,undefined);
  await page.locator('[data-mode=clone]').click();data=await payload();assert.equal('imageSource' in data,false);assert.equal(await page.locator('#create-fields').isHidden(),true);
  await page.locator('[data-mode=create]').click();

  // 真实浏览器运行 Element 风格的本地合成 DOM，覆盖适配器而非仅模拟返回值。
  const dom=await context.newPage();await dom.goto(base+'/fixture/images');
  const adapter=new AutoDLBrowserAdapter(dir);adapter.page=dom;adapter.context=context;adapter.settle=async()=>{};adapter.checkPage=async()=>{};
  const prepared={taskId:'preserve-prepared-form'};adapter.prepared=prepared;let fixtureQuery='',gotoCalls=0;
  adapter.goto=async function(url){assert.equal(url,'https://www.autodl.com/create');gotoCalls++;await this.page.goto(base+'/fixture/images'+fixtureQuery);};
  const roots=await adapter.imageOptions([]);assert.deepEqual(roots.options,[{label:'PyTorch',disabled:false},{label:'Miniconda',disabled:false},{label:'Disabled framework',disabled:true}]);
  // 镜像菜单标签页读完保留，主任务页面与准备状态不变。
  assert.equal(adapter.page,dom);assert.equal(adapter.prepared,prepared);assert.equal(context.pages().length,3);
  const leaf=await adapter.imageOptions(SYNTHETIC_IMAGES[1].slice(0,3));assert.deepEqual(leaf.options.map(o=>o.label),['12.8','13.0']);
  assert.equal(leaf.reused,true);assert.equal(gotoCalls,1);assert.equal(context.pages().length,3);
  const otherBranch=await adapter.imageOptions(SYNTHETIC_IMAGES[0].slice(0,3));assert.deepEqual(otherBranch.options.map(o=>o.label),['12.1']);assert.equal(otherBranch.reused,true);
  await assert.rejects(adapter.imageOptions(['PyTorch','2.1.0','3.12(ubuntu22.04)']),error=>error.code==='IMAGE_MISSING'&&error.message.includes('3.10(ubuntu22.04)'));
  assert.equal(adapter.page,dom);assert.equal(context.pages().length,2);
  // 合成延迟加载：首次展开某选项约300ms，期间仍显示上一分支的下一级。复用与新开页面都必须等展开完成，不能读到上一分支。
  fixtureQuery='?lazy=1';await adapter.imageOptions([]);
  const lazyVersions=await adapter.imageOptions(['Miniconda']);assert.equal(lazyVersions.reused,true);assert.deepEqual(lazyVersions.options.map(o=>o.label),['conda3']);
  const backToPyTorch=await adapter.imageOptions(['PyTorch']);assert.deepEqual(backToPyTorch.options.map(o=>o.label),['2.1.0','2.8.0']);
  adapter.imageReuse=false;const freshLazy=await adapter.imageOptions(['Miniconda']);assert.equal(freshLazy.reused,false);assert.deepEqual(freshLazy.options.map(o=>o.label),['conda3']);
  adapter.imageReuse=undefined;fixtureQuery='';await adapter.closeImageTab();assert.equal(context.pages().length,2);
  await adapter.selectImage({imagePath:SYNTHETIC_IMAGES[1],cuda:'12.8'});assert.equal(await dom.locator('.el-cascader input').inputValue(),createPath);
  await assert.rejects(adapter.selectImage({imagePath:['PyTorch','2.1.0','3.10(ubuntu22.04)','13.0'],cuda:'13.0'}),error=>error.code==='IMAGE_MISSING'&&error.message.includes('当前可选：12.1'));
  await assert.rejects(adapter.chooseImagePath(['Disabled framework']),error=>error.code==='IMAGE_MISSING');
  await dom.evaluate(()=>document.querySelector('.el-cascader-menu').append(document.querySelector('.el-cascader-menu .el-cascader-node:nth-child(2)').cloneNode(true)));
  await assert.rejects(adapter.imageLevel(0),error=>error.code==='IMAGE_AMBIGUOUS');
  // ---- 我的镜像、社区镜像的适配器：真实浏览器运行仿 Element Plus 2.0.10 的合成页面（地址由本脚本拦截，不访问 AutoDL） ----
  const customContext=await browser.newContext({viewport:{width:1280,height:900},serviceWorkers:'block'});
  let createConfig=DEFAULT_CREATE_CONFIG,consoleConfig=DEFAULT_CONSOLE_CONFIG;
  customContext.on('page',tab=>tab.on('pageerror',error=>errors.push(error.message)));
  await customContext.route('**/*',route=>{
    const url=new URL(route.request().url());
    if(url.origin==='https://www.autodl.com'&&url.pathname==='/create')return route.fulfill({contentType:'text/html; charset=utf-8',body:createImagePage(createConfig)});
    if(url.origin==='https://www.autodl.com'&&url.pathname==='/console/image')return route.fulfill({contentType:'text/html; charset=utf-8',body:consoleImagePage(consoleConfig)});
    if(url.pathname==='/favicon.ico')return route.fulfill({status:204,body:''});
    blocked.push(url.href);return route.abort();
  });
  const formPage=await customContext.newPage();await formPage.goto('https://www.autodl.com/create');
  const custom=new AutoDLBrowserAdapter(dir);Object.assign(custom,{context:customContext,page:formPage,settle:async()=>{},checkPage:async()=>{},imageListWaitMs:1500,communitySearchMs:1500,communityConfirmMs:2000});custom.setSession('ready',{checked:true});
  const expectCode=(promise,code)=>assert.rejects(promise,error=>error.code===code||assert.fail(code+' expected, got '+error.code+'：'+error.message));
  // 只读目录：分页读完并核对“共 N 条”，主页面不离开新建表单，读完关闭临时标签页。
  const listed=await custom.customImages({source:'private'});
  assert.deepEqual(listed.images.map(i=>[i.id,i.cuda,i.selectable]),[['image-synthetic01','12.1',true],['image-synthetic02','11.2',true],['image-synthetic03','12.1',false]]);
  assert.equal(formPage.url(),'https://www.autodl.com/create');assert.equal(customContext.pages().length,1);
  const rowsWith=(index,row)=>{const rows=[...DEFAULT_CONSOLE_CONFIG.rows];rows.splice(index,0,row);return rows;};
  for(const [change,code] of [[{total:5},'IMAGE_CHANGED'],[{pager:false},'DOM_CHANGED'],[{rows:rowsWith(1,{id:'image-synthetic01',name:'同页重复 UUID'})},'DOM_CHANGED'],
    [{rows:rowsWith(3,{id:'image-synthetic02',name:'翻页后改名'})},'IMAGE_CHANGED'],[{rows:rowsWith(0,{id:'bad id',name:'无效 UUID'})},'DOM_CHANGED']]){
    consoleConfig={...DEFAULT_CONSOLE_CONFIG,...change};await expectCode(custom.customImages({source:'private'}),code);assert.equal(customContext.pages().length,1);
  }
  consoleConfig=DEFAULT_CONSOLE_CONFIG;
  // 提交前的目录核对（与填表并行的独立标签页）。
  const verified=await custom.startPrivateImageCheck({imageRef:{name:'合成训练环境',id:'image-synthetic01'},cuda:'12.1'});
  assert.equal((await verified.result()).id,'image-synthetic01');await verified.close();
  const mismatch=await custom.startPrivateImageCheck({imageRef:{name:'合成推理环境',id:'image-synthetic02'},cuda:'12.1'});
  await expectCode(mismatch.result(),'IMAGE_CUDA');await mismatch.close();assert.equal(customContext.pages().length,1);
  // 社区镜像只读搜索：只认完整名称；不选择版本，表单不变。
  const found=await custom.customImages({source:'community',name:'synthetic/yolo-demo'});
  assert.deepEqual(found.versions.map(v=>[v.version,v.cuda,v.selectable]),[['v1.2','12.1',true],['v1.3',null,false],['v2.0','12.4',true]]);
  assert.equal(customContext.pages().length,1);
  await expectCode(custom.customImages({source:'community',name:'synthetic/yolo'}),'IMAGE_MISSING');
  const ascend=await custom.customImages({source:'community',name:'synthetic/ascend-demo'});assert.match(ascend.versions[0].problem,/CANN/);
  // 选择我的镜像：页面自动恢复的上次选择会被改成任务镜像；选后核对选择框显示的名称。
  createConfig={...DEFAULT_CREATE_CONFIG,history:{private:'合成推理环境'}};await formPage.goto('https://www.autodl.com/create');
  assert.equal(await custom.selectPrivateImage('合成训练环境'),'合成训练环境');assert.equal(await formPage.locator('.custom-image input').inputValue(),'合成训练环境');
  const privateConfig={mode:'create',imageSource:'private',imageRef:{name:'合成训练环境',id:'image-synthetic01'},cuda:'12.1'};
  await custom.verifyCustomImage(privateConfig,{image:'合成训练环境'});
  // 点击前表单被改动（换成别的镜像、来源切回基础镜像）都不通过。
  await formPage.locator('.custom-image input').evaluate(input=>{input.value='合成推理环境';});
  await expectCode(custom.verifyCustomImage(privateConfig,{image:'合成训练环境'}),'IMAGE_CHANGED');
  await formPage.evaluate(()=>window.__fixture.setSource('basicImage'));
  await expectCode(custom.verifyCustomImage(privateConfig,{image:'合成训练环境'}),'IMAGE_CHANGED');
  // 下拉里没有、重名、不可选、结构无法识别、列表为空：都停止，不改选其他镜像。
  for(const [images,name,code] of [[DEFAULT_CREATE_CONFIG.privateImages,'不存在的镜像','IMAGE_MISSING'],[[{name:'合成训练环境'},{name:'合成训练环境'}],'合成训练环境','IMAGE_AMBIGUOUS'],
    [DEFAULT_CREATE_CONFIG.privateImages,'保存中镜像','OPTION_DISABLED'],[[{name:'合成训练环境',plain:true}],'合成训练环境','IMAGE_DOM'],[[],'合成训练环境','IMAGE_MISSING']]){
    createConfig={...DEFAULT_CREATE_CONFIG,privateImages:images};await formPage.goto('https://www.autodl.com/create');
    await expectCode(custom.selectPrivateImage(name),code);assert.equal(await formPage.locator('.custom-image input').inputValue(),'',code);
  }
  // 社区镜像：搜索完整名称、选版本并读 CUDA；平台确认后表单显示“名称:v版本”。
  createConfig=DEFAULT_CREATE_CONFIG;await formPage.goto('https://www.autodl.com/create');
  const ref={name:'synthetic/yolo-demo',version:'v1.2'},communityConfig={mode:'create',imageSource:'community',imageRef:ref,cuda:'12.1'};
  const picked=await custom.selectCommunityImage(ref,'12.1');
  assert.deepEqual(picked,{name:ref.name,version:'v1.2',cuda:'12.1',image:'synthetic/yolo-demo:v1.2'});
  assert.equal(await formPage.locator('.cg-image .selected-image').textContent(),'synthetic/yolo-demo:v1.2');
  await custom.verifyCustomImage(communityConfig,{image:picked.image});
  await expectCode(custom.verifyCustomImage(communityConfig,{image:'synthetic/yolo-demo:v1.3'}),'IMAGE_CHANGED');
  // 已有选择时按钮写“重新选择”：只在新建表单里点它重新搜索。
  assert.equal(await formPage.locator('.cg-image-operate button').textContent(),'重新选择');
  assert.equal((await custom.selectCommunityImage(ref,'12.1')).image,'synthetic/yolo-demo:v1.2');
  // CUDA 与任务不符、版本不存在、版本 CUDA 不明：不点击任何版本；平台提示不可用：停止，不改选。
  for(const [target,cuda,code] of [[ref,'11.8','IMAGE_CUDA'],[{name:ref.name,version:'v9.9'},'12.1','IMAGE_MISSING'],[{name:ref.name,version:'v1.3'},'12.1','IMAGE_CUDA']]){
    await formPage.goto('https://www.autodl.com/create');await expectCode(custom.selectCommunityImage(target,cuda),code);
    assert.equal(await formPage.evaluate(()=>window.__fixture.state.versionClicks||0),0,code);
  }
  await formPage.goto('https://www.autodl.com/create');await expectCode(custom.selectCommunityImage({name:ref.name,version:'v2.0'},'12.4'),'IMAGE_UNAVAILABLE');
  assert.equal(await formPage.evaluate(()=>window.__fixture.state.selected),'');
  // 社区镜像按钮的角标不是已知的“hot”：页面可能已更新，不点击。
  createConfig={...DEFAULT_CREATE_CONFIG,communityTag:'new'};await formPage.goto('https://www.autodl.com/create');
  await expectCode(custom.selectCommunityImage(ref,'12.1'),'IMAGE_DOM');createConfig=DEFAULT_CREATE_CONFIG;
  await formPage.goto('https://www.autodl.com/console/image');assert.throws(()=>custom.assertCreateForm(),error=>error.code==='CREATE_URL');
  await customContext.close();
  assert.equal(app.store.tasks().length,2);assert.equal(forbiddenCalls,0);assert.deepEqual(blocked,[]);assert.deepEqual(errors,[]);assert.deepEqual(manualPriceRequests,[]);
  console.log('官方镜像页面回归通过：手动补读、菜单与选择跨页面缓存、切分支不联网、刷新保留选择、失效分支不换版本、缓存损坏与存储不可用、AI填入缓存、CUDA自动带入、切换镜像保留费用估算、创建/克隆独立配置、失败/404/空/禁用/重名选项、迟到响应、会话失效、5种宽度，以及本地Element菜单读取和精确选择；我的镜像与社区镜像：来源切换、只读同步与搜索、不可选项、CUDA 带入、保留费用估算、建任务核对、会话失效与迟到结果、窄屏，以及仿 Element Plus 2.0.10 合成页面上的分页目录核对、按名称唯一选择、版本与 CUDA 核对、点击前复核和异常停止。全部为隔离数据，无真实租卡或外部调用。');
} finally {
  releaseRead?.();await browser?.close();await app?.close();
  const resolved=path.resolve(dir),parent=path.resolve(os.tmpdir())+path.sep;
  if(!resolved.startsWith(parent)||!path.basename(resolved).startsWith('autodl-images-ui-isolated-'))throw Error('invalid isolated cleanup target');
  fs.rmSync(resolved,{recursive:true,force:true});
}
