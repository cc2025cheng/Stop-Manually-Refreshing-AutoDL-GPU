import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { normalizeConfig } from '../src/config.mjs';
import { fakeResourceForm, rawResourceRow, syntheticFormIdentity } from './fixtures/resource-form.mjs';

// 用于验证提交前的守卫与点击边界，所有页面/按钮均为内存替身，无浏览器或网络。
function submission({mode = 'create', extraDiskGB = 0, gpuModel = 'RTX 4090', copyDataDisk = true} = {}) {
  const config = normalizeConfig({provider:'autodl',gpuModel,mode,action:'execute',paidConsent:true,
    sourceId: mode === 'clone' ? 'synthetic-source' : '', imagePath:['PyTorch','2.1.0','3.10(ubuntu22.04)','12.1'],
    maxGpuHourly:3,maxTotalHourly:4,maxStorageDaily:5,extraDiskGB,copyDataDisk});
  const host = {id:'synthetic-host01',number:'922机',region:'北京B区',gpuModel,available:2,
    driver:'synthetic-driver',maxCuda:'12.8',price:1.98,expandableGB:1000,disabled:false};
  const image = config.imagePath.join(' / ');
  const quote = {host,gpuCount:1,hourly:1.98,storageDaily:0,extraDiskGB,copyDataDisk:mode==='clone' && copyDataDisk,
    imageVerified:true,image,baselineIds:[],preparedAt:Date.now()};
  const task = {id:'synthetic-task',config,deadlineAt:quote.preparedAt+600000,operation:{stage:'intent',quote,baselineIds:[]}};
  // AutoDL 克隆对话框不勾选数据盘时 copy_data_disk 为空字符串（不是 "0"）。
  const view = {url:mode==='clone'?'https://www.autodl.com/cloneInstance?region=beijing-B&id=synthetic-source&copy_data_disk='+ (copyDataDisk?'1':'')+'&use_address=&image_cuda=12.1&expand_size=0':'https://www.autodl.com/create',
    image,hourly:1.98,storageDaily:0,extraDiskGB,expand:extraDiskGB>0,checked:new Map(),events:[],submitEnabled:true,failAfterClick:false,
    afterClick:'accept',signals:{toasts:[],dialogs:[]},instances:[],seen:new Set()};
  const adapter = new AutoDLBrowserAdapter('unused-synthetic-submission-profile');
  adapter.clickOutcomeMs = 300; adapter.clickLoadingMs = 600; adapter.clickPollMs = 10; adapter.rejectGraceMs = 30; adapter.rejectRecheckMs = 10;
  adapter.checkPage = async () => {};
  adapter.revalidateSource = async () => ({id:config.sourceId,region:config.regions[0],gpuModel,gpuCount:1,stopped:true});
  view.rows = [{ ...host }];
  adapter.scanInstances = async () => [{id:'synthetic-newtarget',region:'北京B区',gpuModel,gpuCount:1,hostNumber:'922机'}];
  // 平台拒绝后的二次核对只读合成实例列表。
  adapter.instances = async () => { view.events.push('list'); return view.instances; };
  adapter.startBaseline = async () => ({ collect: () => adapter.instances(), close: async () => {} });
  view.click = async options => {
    view.clickTimeout = options?.timeout;
    view.events.push('click');
    if (view.failAfterClick) throw Error('synthetic connection interrupted after click');
    if (view.afterClick === 'accept') view.url = 'https://www.autodl.com/console/instance/list';
    if (view.afterClick === 'toast') view.signals = {toasts:[view.toast || 'GPU资源不足，请稍后再试'],dialogs:[]};
    if (view.afterClick === 'dialog') view.signals = {toasts:[],dialogs:['合成确认弹窗 确定 取消']};
  };
  const handle = { click: options => view.click(options), dispose: async () => {} };
  adapter.page = {
    url: () => view.url,
    // 内存替身：标记已有提示、绑定同一个按钮，只有实际点击后才返回本次提示。
    evaluate: async (fn, [mode, , , , , , attemptId, button, url] = []) => {
      const all = [...view.signals.toasts.map(text => 'toast:' + text), ...view.signals.dialogs.map(text => 'dialog:' + text)];
      if (mode === 'mark') { view.attemptId = attemptId; all.forEach(item => view.seen.add(item)); return null; }
      if (mode === 'bind') return view.attemptId === attemptId && button === handle && url === view.url;
      if (mode === 'clear') { view.attemptId = null; return null; }
      const fresh = all.filter(item => !view.seen.has(item));
      return { toasts: fresh.filter(i => i.startsWith('toast:')).map(i => i.slice(6)), dialogs: fresh.filter(i => i.startsWith('dialog:')).map(i => i.slice(7)), others: [], path: new URL(view.url).pathname,
        ...syntheticFormIdentity(view.url), attemptId: view.events.includes('click') ? view.attemptId : null,
        button: view.buttonMissing ? null : { disabled: !view.submitEnabled, loading: false } };
    },

    getByRole(role) {
      if (role === 'spinbutton') return {inputValue:async () => String(view.extraDiskGB)};
      if (role === 'button') return { count: async () => view.buttons ?? 1, isEnabled: async () => view.submitEnabled,
        evaluate: async () => false, elementHandles: async () => Array(view.buttons ?? 1).fill(handle) };
      throw Error(`unexpected synthetic role: ${role}`);
    },
  };
  fakeResourceForm(adapter.page, () => ({ config, ...view, rows: view.rows.map(rawResourceRow), checked: name => view.checked.get(name) ?? true,
    enabled: view.submitEnabled, buttonCount: view.buttons }));
  adapter.prepared = {taskId:task.id,quote,form:{page:adapter.page,...syntheticFormIdentity(view.url)},source:mode==='clone'?{id:config.sourceId,region:config.regions[0],gpuModel,gpuCount:1,stopped:true,extraDiskGB:0,sourceCuda:'12.1'}:null};
  const submit = () => adapter.submit(task,quote,() => {view.events.push('mark');task.operation.stage='click_started';});
  return {adapter,task,host,quote,view,submit};
}

test('最终报价变化阻断提交，不能到达点击边界', async () => {
  const s=submission();s.view.hourly=100;
  await assert.rejects(s.submit,error=>error.code==='QUOTE_CHANGED');assert.deepEqual(s.view.events,[]);
});
test('GPU数量或基础镜像被修改时阻断点击', async () => {
  const count=submission();count.view.checked.set('1',false);
  // 最终核验时只知道卡数被改掉，没有库存或起租要求证据，不当作竞争。
  await assert.rejects(count.submit,error=>error.code==='GPU_COUNT'&&error.race!==true);assert.deepEqual(count.view.events,[]);
  const image=submission();image.view.image='unexpected image';
  await assert.rejects(image.submit,error=>error.code==='IMAGE_CHANGED');assert.deepEqual(image.view.events,[]);
});
test('新建表单在点击前跳到其他页面，即使原选项仍显示也停止', async () => {
 const s=submission();
 await assert.rejects(s.adapter.submit(s.task,s.quote,()=>s.view.events.push('mark'),async()=>{
   s.view.url='https://www.autodl.com/cloneInstance';
 }),{code:'CREATE_URL'});
 assert.deepEqual(s.view.events,[]);
});
test('扩容开关或扩容容量变化阻断点击', async () => {
  const expand=submission();expand.view.expand=true;
  await assert.rejects(expand.submit,error=>error.code==='DISK_CHANGED');assert.deepEqual(expand.view.events,[]);
  const size=submission({extraDiskGB:100});size.view.extraDiskGB=50;
  await assert.rejects(size.submit,error=>error.code==='DISK_CHANGED');assert.deepEqual(size.view.events,[]);
  // 原生未勾选但组件样式仍为勾选：扩容状态无法确认，同样不能点击付费按钮。
  const unknown=submission();unknown.view.expandStyled=true;
  await assert.rejects(unknown.submit,error=>error.code==='DISK_CHANGED');assert.deepEqual(unknown.view.events,[]);
});
test('克隆源、复制数据盘或服务地址参数被修改时阻断点击', async () => {
  // 取消了复制数据盘、源实例换成别的实例、或选择了把源实例的服务地址转给新实例，均不点击。
  for (const change of [url => url.replace('copy_data_disk=1', 'copy_data_disk='), url => url.replace('id=synthetic-source', 'id=synthetic-other'),
    url => url.replace('use_address=', 'use_address=1')]) {
    const s=submission({mode:'clone'});s.view.url=change(s.view.url);
    await assert.rejects(s.submit,error=>error.code==='COPY_DISK');assert.deepEqual(s.view.events,[]);
  }
});
test('费用授权、报价时效和禁用按钮均在点击前拒绝', async () => {
  const consent=submission();consent.task.config.paidConsent=false;
  await assert.rejects(consent.submit,error=>error.code==='CONSENT');assert.deepEqual(consent.view.events,[]);
  const stale=submission();stale.quote.preparedAt-=61000;
  await assert.rejects(stale.submit,error=>error.code==='QUOTE_STALE'&&error.retryable);assert.deepEqual(stale.view.events,[]);
  const disabled=submission();disabled.view.submitEnabled=false;
  await assert.rejects(disabled.submit,error=>error.code==='SUBMIT_DISABLED'&&error.race!==true);assert.deepEqual(disabled.view.events,[]);
});
test('合成正常提交先持久化mark再点击，并绑定唯一新增目标', async () => {
  const s=submission();const receipt=await s.submit();
  assert.deepEqual(s.view.events,['mark','click']);assert.equal(receipt.instanceId,'synthetic-newtarget');assert.equal(s.adapter.prepared,null);
});
test('点击之后断线保留已进入点击状态，交由引擎对账', async () => {
  const s=submission();s.view.failAfterClick=true;
  await assert.rejects(s.submit,/interrupted/);assert.deepEqual(s.view.events,['mark','click']);assert.equal(s.task.operation.stage,'click_started');
});

test('非 RTX 和自定义型号的最终提交仍先核验型号并仅点击一次（合成页面）', async () => {
  for (const mode of ['create','clone']) for (const gpuModel of ['L20','A100 80GB','ExampleGPU [Mk2] (48GB)']) {
    const s=submission({mode,gpuModel});
    const scan=s.adapter.scanInstances;
    s.adapter.scanInstances=async(model)=>{assert.deepEqual(model,[gpuModel]);return scan(model);};
    const receipt=await s.submit();
    assert.equal(receipt.instanceId,'synthetic-newtarget');assert.deepEqual(s.view.events,['mark','click']);
  }
});
test('点击前显存变体改变时不提交，也不会回退基础型号（合成页面）', async () => {
  const s=submission({gpuModel:'A100 80GB'});
  s.view.rows[0].gpuModel = 'A100 40GB';
  await assert.rejects(s.submit,error=>error.code==='HOST_UNVERIFIED'&&error.race!==true);assert.deepEqual(s.view.events,[]);
});

test('不复制数据盘时（AutoDL 克隆页的 copy_data_disk 为空）正常只提交一次，反向变化阻断',async()=>{
 const s=submission({mode:'clone',copyDataDisk:false});assert.match(s.view.url,/copy_data_disk=&/);await s.submit();assert.deepEqual(s.view.events,['mark','click']);
 const changed=submission({mode:'clone',copyDataDisk:false});changed.view.url=changed.view.url.replace('copy_data_disk=&','copy_data_disk=1&');await assert.rejects(changed.submit,e=>e.code==='COPY_DISK');assert.deepEqual(changed.view.events,[]);
});
test('提交回调检查失败时不能mark或点击；检查过程中价格变化再次阻断',async()=>{
 const low=submission();await assert.rejects(low.adapter.submit(low.task,low.quote,()=>low.view.events.push('mark'),async()=>{throw Error('合成低余额');}),/低余额/);assert.deepEqual(low.view.events,[]);
 const changed=submission();await assert.rejects(changed.adapter.submit(changed.task,changed.quote,()=>changed.view.events.push('mark'),async()=>{changed.view.hourly=2;}),e=>e.code==='QUOTE_CHANGED');assert.deepEqual(changed.view.events,[]);
});
test('克隆提交前重新核验源；源变化或暂停均不进入点击',async()=>{
 const changed=submission({mode:'clone'});let calls=0;changed.adapter.revalidateSource=async()=>{calls++;throw Error('合成源已开机');};await assert.rejects(changed.submit,/已开机/);assert.equal(calls,1);assert.deepEqual(changed.view.events,[]);
 const paused=submission();await assert.rejects(paused.adapter.submit(paused.task,paused.quote,()=>paused.view.events.push('mark'),async()=>{paused.task.state='paused';}),e=>e.code==='CANCELLED');assert.deepEqual(paused.view.events,[]);
});

// 点击后的结果判断：只读合成页面状态；任何不确定都保留提交记录，不会再次点击。
test('点击后平台报库存不足，两次核对实例列表都没有新实例：按竞争失败返回，可清除提交记录',async()=>{
 const s=submission();s.view.afterClick='toast';s.quote.baselineIds=['synthetic-existing'];s.view.instances=[{id:'synthetic-existing'}];
 await assert.rejects(s.submit,e=>e.code==='SUBMIT_REJECTED'&&e.notCreated===true&&e.race===true&&/GPU资源不足/.test(e.message));
 assert.deepEqual(s.view.events,['mark','click','list','list']);assert.equal(s.adapter.prepared,null);
});
test('平台提示账户问题时同样确认未创建，但不按竞争失败继续点击',async()=>{
 const s=submission();s.view.afterClick='toast';s.view.toast='账户余额不足，请充值后再试';
 await assert.rejects(s.submit,e=>e.code==='SUBMIT_REJECTED'&&e.notCreated===true&&e.race!==true&&e.retryable===false&&/处理账户问题/.test(e.message));
});
test('报错但实例列表出现无法归属的新实例：不清除提交记录',async()=>{
 const extra=submission();extra.view.afterClick='toast';extra.view.instances=[{id:'synthetic-unexpected'}];
 await assert.rejects(extra.submit,e=>e.code==='SUBMIT_UNCLEAR'&&e.notCreated!==true&&/synthetic-unexpected/.test(e.message));
});
test('平台明确拒绝后先保存拒绝信号，再读取实例列表', async () => {
  const s = submission();
  s.view.afterClick = 'toast';
  await assert.rejects(s.adapter.submit(s.task, s.quote, () => {
    s.view.events.push('mark');
    s.task.operation.stage = 'click_started';
  }, undefined, { markRejected: () => s.view.events.push('rejected') }), error => error.notCreated === true);
  assert.deepEqual(s.view.events, ['mark', 'click', 'rejected', 'list', 'list']);
});
test('明确拒绝后的列表读取失败不丢失拒绝信号，后续不能自动绑定', async () => {
  const s = submission();
  s.view.afterClick = 'toast';
  s.adapter.instances = async () => { throw Error('合成实例列表读取失败'); };
  await assert.rejects(s.submit, error => error.code === 'SUBMIT_UNCLEAR'
    && error.noAutoBind === true && error.notCreated !== true);
  assert.deepEqual(s.view.events, ['mark', 'click']);
});
test('点击后出现未识别弹窗或页面没有任何结果：不立即判定未创建，保留提交记录，约2分钟后再核对实例列表',async()=>{
 // 实例可能延迟出现在列表中：立即判定“未创建”会让下一轮再点一次而多租。
 const dialog=submission();dialog.view.afterClick='dialog';
 await assert.rejects(dialog.submit,e=>e.code==='SUBMIT_UNCLEAR'&&e.notCreated!==true&&/弹窗/.test(e.message));
 assert.deepEqual(dialog.view.events,['mark','click']);
 const silent=submission();silent.view.afterClick='none';
 await assert.rejects(silent.submit,e=>e.code==='SUBMIT_UNCLEAR'&&e.notCreated!==true&&/没有新出现的提示/.test(e.message));
 assert.deepEqual(silent.view.events,['mark','click']);
});
test('点击后没有回到实例列表、目标主机上出现一个新实例：先保留记录，约2分钟后的核对再绑定',async()=>{
 const s=submission();s.view.afterClick='none';s.view.instances=[{id:'synthetic-latebind',region:'北京B区',gpuModel:'RTX 4090',gpuCount:1,hostNumber:'922机'}];
 await assert.rejects(s.submit,e=>e.code==='SUBMIT_UNCLEAR');
 s.task.operation={...s.task.operation,at:Date.now()-150000,clickedAt:Date.now()-150000};
 const status=await s.adapter.reconcileUnclear(s.task);assert.equal(status.receipt.instanceId,'synthetic-latebind');
});
test('点击后按钮仍在加载：平台可能还在处理，保留提交记录交给约2分钟后的自动核对',async()=>{
 const s=submission();s.view.afterClick='none';const read=s.adapter.page.evaluate;
 s.adapter.page.evaluate=async(fn,args=[])=>{const result=await read(fn,args);return args[0]==='read'?{...result,button:{disabled:true,loading:true}}:result;};
 const started=Date.now();
 await assert.rejects(s.submit,e=>e.code==='SUBMIT_UNCLEAR'&&e.notCreated!==true&&/仍在加载/.test(e.message));assert.deepEqual(s.view.events,['mark','click']);
 // 按钮加载期间继续等到 clickLoadingMs（真实值约65秒，覆盖 AutoDL 下单后最长约1分钟的实例查询）。
 assert.ok(Date.now()-started>=s.adapter.clickLoadingMs-50,'waited '+(Date.now()-started));
});
test('按钮加载一段时间后出现失败提示：按平台拒绝处理，两次核对后继续监测，不走2分钟核对',async()=>{
 const s=submission();s.view.afterClick='none';const read=s.adapter.page.evaluate;let clickedAt=0;
 const click=s.view.click;
 s.view.click=async()=>{await click();clickedAt=Date.now();};
 // 超过 clickOutcomeMs（300ms）后仍在加载，450ms 时 AutoDL 给出“实例创建失败”。
 s.adapter.page.evaluate=async(fn,args=[])=>{
   if(args[0]==='read'&&clickedAt&&Date.now()-clickedAt>=450&&!s.view.signals.toasts.length)s.view.signals={toasts:['实例创建失败，请重试或联系客服处理。'],dialogs:[]};
   const result=await read(fn,args);return args[0]==='read'&&clickedAt&&Date.now()-clickedAt<450?{...result,button:{disabled:true,loading:true}}:result;
 };
 await assert.rejects(s.submit,e=>e.code==='SUBMIT_REJECTED'&&e.notCreated===true&&e.race===true&&e.unrecognized!==true&&/实例创建失败/.test(e.message));
 assert.deepEqual(s.view.events,['mark','click','list','list']);
});
test('点击后出现 AutoDL 的架构/CUDA 提示弹窗：确认未创建后停止，不当作竞争失败反复点击',async()=>{
 const s=submission();s.view.afterClick='none';const click=s.view.click;
 s.view.click=async()=>{await click();s.view.signals={toasts:[],dialogs:['您当前选择的为Blackwell架构的GPU（如50系列等）, 该架构的GPU需使用CUDA12.8及以上版本的CUDA 重新选择 继续']};};
 await assert.rejects(s.submit,e=>e.code==='CUDA_ARCH'&&e.notCreated===true&&e.race!==true&&e.retryable!==true&&/Blackwell/.test(e.message));
 assert.deepEqual(s.view.events,['mark','click','list','list']);
 // 余额不足等明确失败的弹窗按已识别的拒绝处理，不计入“没有识别出结果”。
 const money=submission();money.view.afterClick='none';const pay=money.view.click;
 money.view.click=async()=>{await pay();money.view.signals={toasts:[],dialogs:['余额不足 账户余额: ￥3.61 需支付: ￥4.00 去充值']};};
 await assert.rejects(money.submit,e=>e.code==='SUBMIT_REJECTED'&&e.notCreated===true&&e.unrecognized!==true&&e.race!==true);
});
test('点击前已存在的同一报错不算本次结果；报错后很快跳回实例列表按已受理处理',async()=>{
 const old=submission();old.view.signals={toasts:['GPU资源不足，请稍后再试'],dialogs:[]};old.view.afterClick='toast';
 await assert.rejects(old.submit,e=>e.code==='SUBMIT_UNCLEAR'&&!/GPU资源不足/.test(e.message));
 const late=submission();late.view.afterClick='toast';late.adapter.rejectGraceMs=2000;// 留足等待：10ms 后的跳转在整套测试并行时也能落在观察窗口内
 late.view.click=async()=>{late.view.events.push('click');late.view.signals={toasts:['合成网络提示'],dialogs:[]};setTimeout(()=>{late.view.url='https://www.autodl.com/console/instance/list';},10);};
 const receipt=await late.submit();assert.equal(receipt.instanceId,'synthetic-newtarget');
});
test('创建按钮缺失时在点击前停止，不进入点击边界',async()=>{
 const s=submission();s.view.buttons=0;
 await assert.rejects(s.submit,e=>e.code==='SUBMIT_DOM'&&e.race!==true);assert.deepEqual(s.view.events,[]);
});
test('克隆：准备阶段刚复核过源实例时提交前不再另开页面复核；超过15秒才复核',async()=>{
 const fresh=submission({mode:'clone'});let calls=0;fresh.adapter.revalidateSource=async()=>{calls++;};fresh.adapter.prepared.sourceCheckedAt=Date.now();
 await fresh.submit();assert.equal(calls,0);
 const stale=submission({mode:'clone'});const revalidate=stale.adapter.revalidateSource;
 stale.adapter.revalidateSource=async()=>{calls++;return revalidate();};stale.adapter.prepared.sourceCheckedAt=Date.now()-16000;
 await stale.submit();assert.equal(calls,1);
});
test('按钮仍在加载时出现的失败提示不当作结果；平台拒绝后列表出现新实例不自动绑定；跳回列表后读列表失败仍记为已受理',async()=>{
 // 按钮仍在加载：请求可能还没返回，等到加载上限仍在加载就保留记录
 const loading=submission();loading.view.afterClick='toast';const read=loading.adapter.page.evaluate;
 loading.adapter.page.evaluate=async(fn,args)=>{const r=await read(fn,args);return r&&{...r,button:{loading:true,disabled:true}};};
 await assert.rejects(loading.submit,e=>e.code==='SUBMIT_UNCLEAR'&&/仍在加载/.test(e.message));assert.deepEqual(loading.view.events,['mark','click']);
 // 明确的拒绝提示之后列表出现新实例：可能属于别的任务，不自动绑定
 const rejected=submission();rejected.view.afterClick='toast';rejected.view.instances=[{id:'synthetic-other01',region:'北京B区',gpuModel:'RTX 4090',gpuCount:1,hostNumber:'922机'}];
 await assert.rejects(rejected.submit,e=>e.code==='SUBMIT_UNCLEAR'&&e.noAutoBind===true&&/不自动绑定/.test(e.message));
 // 已跳回实例列表，之后读取列表失败：仍记为已受理，不会被当成结果不明
 const accepted=submission();accepted.adapter.scanInstances=async()=>{throw Object.assign(Error('list loading'),{code:'LIST_LOADING'});};
 const receipt=await accepted.submit();assert.equal(receipt.instanceId,null);assert.equal(receipt.evidence,'accepted-navigation-only');assert.ok(receipt.acceptedAt);
});
test('复制数据盘时，源数据盘容量为空或缺失均不能当作 0',()=>{
 const s=submission({mode:'clone'}), url=s.view.url;
 for (const suffix of ['', '&expand_size=']) {
   s.view.url=url.replace('&expand_size=0', suffix);
   assert.throws(()=>s.adapter.readClonePage(s.task.config),{code:'DISK_UNKNOWN'});
 }
 s.view.url=url;assert.equal(s.adapter.readClonePage(s.task.config).extraDiskGB,0);
});
test('克隆准备后 CUDA 或待复制的数据盘容量变化时，点击前停止', async () => {
 for (const [before, after, code] of [
   ['image_cuda=12.1', 'image_cuda=12.4', 'SOURCE_CHANGED'],
   ['image_cuda=12.1', 'image_cuda=12.123', 'CUDA_SOURCE'],
   ['expand_size=0', 'expand_size=1073741824', 'SOURCE_CHANGED'],
 ]) {
   const s=submission({mode:'clone'});
   await assert.rejects(s.adapter.submit(s.task,s.quote,()=>s.view.events.push('mark'),async()=>{
     s.view.url=s.view.url.replace(before, after);
   }),{code});
   assert.deepEqual(s.view.events,[]);
 }
});
test('克隆源重新核验时发现卡数变化，点击前停止', async () => {
 const s=submission({mode:'clone'}), revalidate=s.adapter.revalidateSource;
 s.adapter.revalidateSource=async()=>({...await revalidate(),gpuCount:2});
 await assert.rejects(s.submit,{code:'SOURCE_CHANGED'});
 assert.deepEqual(s.view.events,[]);
});
test('按钮仅标记为禁用但已有失败提示时，保留待核对状态', async () => {
 const s=submission();s.view.afterClick='toast';const read=s.adapter.page.evaluate;
 s.adapter.page.evaluate=async(fn,args)=>{
   const r=await read(fn,args);return args[0]==='read'?{...r,button:{disabled:true,loading:false}}:r;
 };
 await assert.rejects(s.submit,e=>e.code==='SUBMIT_UNCLEAR'&&e.notCreated!==true);
 assert.deepEqual(s.view.events,['mark','click']);
});
test('点击后提交按钮消失且有失败提示，保留待核对状态', async () => {
 const s=submission();s.view.afterClick='toast';s.view.buttonMissing=true;
 await assert.rejects(s.submit,e=>e.code==='SUBMIT_UNCLEAR'&&e.notCreated!==true);
 assert.deepEqual(s.view.events,['mark','click']);
});
test('平台拒绝后原表单只差页面别处的加载遮罩：等遮罩消失再核实；遮罩不消失、盖住按钮或期间提示处理中时保留记录并写明原因', async () => {
 // 拒绝已确认（markRejected）之后，接下来 reads 次读取页面时显示加载遮罩。
 const run=async({reads=3,cover=false,processing=false,settle=2000}={})=>{
   const s=submission();s.view.afterClick='toast';s.adapter.rejectSettleMs=settle;
   const read=s.adapter.page.evaluate;let left=0;
   s.adapter.page.evaluate=async(fn,args)=>{
     const r=await read(fn,args);
     if(args?.[0]!=='read'||left<=0)return r;
     left--;return {...r,processing:processing||r.processing,button:{disabled:false,loading:true,pageMaskOnly:!cover}};
   };
   const error=await s.adapter.submit(s.task,s.quote,()=>{s.view.events.push('mark');s.task.operation.stage='click_started';},async()=>{},
     {markRejected:()=>{left=reads;}}).then(()=>null,e=>e);
   return {s,error};
 };
 const cleared=await run();
 assert.equal(cleared.error?.code,'SUBMIT_REJECTED');assert.equal(cleared.error.notCreated,true);
 assert.deepEqual(cleared.s.view.events,['mark','click','list','list']);
 const stuck=await run({reads:Infinity,settle:200});
 assert.equal(stuck.error?.code,'SUBMIT_UNCLEAR');assert.equal(stuck.error.noAutoBind,true);assert.notEqual(stuck.error.notCreated,true);
 assert.match(stuck.error.message,/原表单无法核实（页面仍在加载（遮罩未盖住提交按钮））/);assert.deepEqual(stuck.s.view.events,['mark','click']);
 const covered=await run({cover:true});
 assert.equal(covered.error?.code,'SUBMIT_UNCLEAR');assert.match(covered.error.message,/提交按钮仍在加载/);assert.deepEqual(covered.s.view.events,['mark','click']);
 const busy=await run({processing:true});
 assert.equal(busy.error?.code,'SUBMIT_UNCLEAR');assert.match(busy.error.message,/页面提示处理中/);assert.deepEqual(busy.s.view.events,['mark','click']);
});
test('新实例沿用源实例名称时仍按自己的正式 ID 对账', () => {
  const s = submission();
  s.task.operation = { stage:'accepted', quote:s.quote, baselineIds:['sourceaa-000001'] };
  const rows = ['sourceaa-000001','newclone-000002'].map(id => ({ id, name: 'stable-diffusion1', region:'北京B区', gpuModel:'RTX 4090', gpuCount:1, hostNumber:'922机' }));
  assert.deepEqual(s.adapter.newTargets(rows,s.task).map(i=>i.id),['newclone-000002']);
});
test('先前被拒绝的点击之后，别的主机上出现的相符新实例会被报告为可能多租；别的任务已绑定的实例不算',()=>{
 const s=submission();const a=s.adapter;
 s.task.submitRejections=[{at:Date.now()-60000,baselineIds:['old00001-aaaaaa'],hostNumber:'921机'}];
 s.task.operation={stage:'accepted',quote:s.quote,baselineIds:['old00001-aaaaaa']};
 const rows=[{id:'old00001-aaaaaa',region:'北京B区',gpuModel:'RTX 4090',gpuCount:1,hostNumber:'900机'},
   {id:'late0001-aaaaaa',region:'北京B区',gpuModel:'RTX 4090',gpuCount:1,hostNumber:'921机'},
   {id:'bound001-aaaaaa',region:'北京B区',gpuModel:'RTX 4090',gpuCount:1,hostNumber:'922机'}];
 assert.deepEqual(a.strays(s.task,rows,'bound001-aaaaaa'),['late0001-aaaaaa']);
 a.claimedIds=()=>new Set(['late0001-aaaaaa']);assert.deepEqual(a.strays(s.task,rows,'bound001-aaaaaa'),[]);
 assert.deepEqual(a.newTargets(rows,s.task).map(i=>i.id),['bound001-aaaaaa']);
 s.task.submitRejections=[];assert.deepEqual(a.strays(s.task,rows,'bound001-aaaaaa'),[]);
});

test('报价在标记页面提示期间过期时不标记点击', async t => {
  const s = submission();
  let now = s.quote.preparedAt + 59900;
  t.mock.method(Date, 'now', () => now);
  const markSignals = s.adapter.markClickSignals.bind(s.adapter);
  s.adapter.markClickSignals = async () => { const id = await markSignals(); now += 101; return id; };
  await assert.rejects(s.submit, { code: 'QUOTE_STALE' });
  assert.deepEqual(s.view.events, []);
});

test('克隆源状态在最终表单读取期间过期时不标记点击', async t => {
  const s = submission({ mode: 'clone' });
  let now = s.quote.preparedAt;
  t.mock.method(Date, 'now', () => now);
  s.adapter.prepared.sourceCheckedAt = now - 14000;
  const verify = s.adapter.verifyPreparedForm.bind(s.adapter);
  let checks = 0;
  s.adapter.verifyPreparedForm = async (...args) => {
    const result = await verify(...args);
    if (++checks === 2) now += 1001;
    return result;
  };
  await assert.rejects(s.submit, { code: 'SOURCE_STALE' });
  assert.deepEqual(s.view.events, []);
});

test('重新读取克隆源状态过久时不把读取完成时点当成新快照', async t => {
  const s = submission({ mode: 'clone' });
  let now = s.quote.preparedAt;
  t.mock.method(Date, 'now', () => now);
  s.adapter.prepared.sourceCheckedAt = now - 16000;
  const readSource = s.adapter.revalidateSource;
  s.adapter.revalidateSource = async task => {
    now += 16000;
    return readSource(task);
  };
  await assert.rejects(s.submit, { code: 'SOURCE_STALE' });
  assert.deepEqual(s.view.events, []);
});


test('付费按钮的等待上限按任务截止时间与写盘耗时收紧', async t => {
  const s = submission();
  let now = s.quote.preparedAt;
  t.mock.method(Date, 'now', () => now);
  s.task.deadlineAt = now + 1000;
  await s.adapter.submit(s.task, s.quote, () => {
    s.view.events.push('mark');
    now += 250;
  });
  assert.deepEqual(s.view.events, ['mark', 'click']);
  assert.equal(s.view.clickTimeout, 750);
});

test('写入提交标记期间超过时限时不向浏览器发送点击', async t => {
  const s = submission();
  let now = s.quote.preparedAt;
  t.mock.method(Date, 'now', () => now);
  s.task.deadlineAt = now + 100;
  await assert.rejects(s.adapter.submit(s.task, s.quote, () => {
    s.view.events.push('mark');
    now += 100;
  }), { code: 'TASK_EXPIRED' });
  assert.deepEqual(s.view.events, ['mark']);
});
