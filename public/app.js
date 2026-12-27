'use strict';
const $ = (selector, root=document) => root.querySelector(selector);
const $$ = (selector, root=document) => [...root.querySelectorAll(selector)];
const token = $('meta[name="local-token"]').content;
const esc = value => String(value ?? '').replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const time = (n, full=false) => n ? new Date(n).toLocaleString('zh-CN', full ? {hour12:false} : {hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}) : '—';
const STATES = {queued:'等待首次检查',watching:'监测库存',preparing:'核对配置',submitting:'提交中',verifying:'验证实例与数据',reconciling:'等待绑定核对',paused:'已暂停',found:'已找到资源',completed:'已完成',attention:'需要处理',expired:'监测已到期',cancelled:'已停止'};
const scanLabel = c => (c.scanMethod==='api'?'快速扫描（接口），':'')+(c.scanScope==='first-page'?`首页优先，约每 ${c.fullScanSeconds}s 完整${c.scanMethod==='api'?'检查':'翻页'}`:c.scanMethod==='api'?'每轮完整检查':'每轮完整翻页');
// 扫描范围的名称随扫描方式：快速扫描读接口，叫“完整检查”；只读页面翻页，叫“完整翻页”。下拉框、间隔和下方说明用同样的名称。
const scanTerms = api => ({full:api?'每轮完整检查':'每轮完整翻页','first-page':api?'首页优先，定期完整检查':'首页优先，定期完整翻页',interval:api?'完整检查间隔':'完整翻页间隔'});
const ACTIVE = ['queued','watching','preparing','submitting','verifying'];
function targetIsShared(task) {
  const id = task.operation?.receipt?.instanceId;
  return !!id && appState.tasks.some(other => other.id !== task.id && other.operation?.receipt?.instanceId === id);
}
function stoppedCloneTargetId(task) {
  const receipt = task.operation?.receipt, id = receipt?.instanceId;
  if (task.config.provider !== 'autodl' || task.config.mode !== 'clone' || task.state !== 'cancelled'
    || task.operation?.stage !== 'accepted' || !Number.isFinite(receipt?.acceptedAt)
    || typeof id !== 'string' || !id.trim() || id === task.config.sourceId) return null;
  return id;
}
function confirmedCloneRelease(task) {
  const release = task.cloneRelease;
  return release?.instanceId && release.instanceId === stoppedCloneTargetId(task)
    && Number.isFinite(release.confirmedAt) ? release : null;
}
// 已停止、已绑定目标实例的新建任务：用户核对这台实例后确认，同型号的新任务不再被它挡住（与 task-conflicts.mjs 一致）。
function stoppedCreateTargetId(task) {
  const receipt = task.operation?.receipt, id = receipt?.instanceId;
  if (task.config.provider !== 'autodl' || task.config.mode !== 'create' || task.state !== 'cancelled'
    || task.operation?.stage !== 'accepted' || !Number.isFinite(receipt?.acceptedAt) || typeof id !== 'string' || !id.trim()) return null;
  return id;
}
function confirmedTargetCheck(task) {
  const check = task.targetCheck;
  return check?.instanceId && check.instanceId === stoppedCreateTargetId(task) && Number.isFinite(check.confirmedAt) ? check : null;
}
const canResume = task => !targetIsShared(task) && ['paused','attention','found','expired','reconciling'].includes(task.state)
  && (task.operation ? Boolean(task.operation.receipt?.instanceId) : task.state !== 'reconciling');
const resumeLabel = task => task.operation?.receipt?.instanceId ? '继续核验' : '恢复检查';
let appState = {tasks:[],notifications:[],settings:{}}, currentMode='create', detailId=null, initialSettings=false, seenNotifications=null, toastTimer=null, stateRequest=null, stateRevision=0, browserAction=null, modelCatalogSignature=null;
const CUSTOM_GPU_MODEL = '__custom__', MUSA_REGION = '摩尔线程专区';
let pendingConflict = null, conflictBusy = false;
async function api(url, data, { signal } = {}) {
  const response=await fetch(url,{signal,method:data===undefined?'GET':'POST',headers:{'X-Local-Token':token,...(data===undefined?{}:{'Content-Type':'application/json'})},...(data===undefined?{}:{body:JSON.stringify(data)})});
  const result=await response.json();
  if(!response.ok){
    const missingInterface=response.status===404&&result.error==='NOT_FOUND'&&result.message==='接口不存在';
    const message=missingInterface?'本地后台未加载此功能接口，可能仍在运行旧版代码。请在原启动窗口核对任务状态，按 Ctrl+C 正常停止，再运行对应系统的启动脚本并刷新页面。':result.message||'请求失败';
    const error=new Error(message);error.status=response.status;error.code=result.error;error.conflict=result.conflict;throw error;
  }
  // 成功的操作请求会让它之前开始的状态轮询失效。
  if (data !== undefined) stateRevision++;
  return result;
}
function placeToast() {
  const node = $('#toast');
  const host = $('#logout-dialog[open]') || $('#account-dialog[open]') || $('#task-dialog[open]') || $('#ai-settings-dialog[open]') || document.body;
  if (node.parentElement !== host) host.append(node);
  return node;
}
function toast(message,error=false){clearTimeout(toastTimer);const node=placeToast();node.textContent=message;node.classList.toggle('error',error);node.classList.remove('hidden');toastTimer=setTimeout(()=>node.classList.add('hidden'),6500);}
function badge(state){const style=['attention','reconciling'].includes(state)?'warning':state==='cancelled'?'neutral':'';return `<span class="badge ${style}">${esc(STATES[state] || state)}</span>`;}
function regions(names=['北京B区']) {
  const all=appState.regions || ['北京B区','西北B区','重庆A区','内蒙B区','北京A区','佛山区'];
  if(currentMode==='clone')names=names.slice(0,1);
  $('#regions').innerHTML=all.map(r=>`<label><input type="${currentMode==='clone'?'radio':'checkbox'}" name="region" value="${esc(r)}"${names.includes(r)?' checked':''}>${esc(r)}</label>`).join('');
  $('#region-label').innerHTML=currentMode==='clone'?'源实例地区 <small>仅同地区迁移</small>':'监测地区 <small>可多选</small>';
  $('#region-specialty-hint').hidden=currentMode==='clone'||!all.includes(MUSA_REGION);
  renderModelCatalog();updateGpuSelection();
}
function selectedGpuModel(){
  const form=$('#task-form');
  return form.elements.gpuModel.value===CUSTOM_GPU_MODEL ? form.elements.customGpuModel.value.trim() : form.elements.gpuModel.value;
}
const taskGpuModels = c => c.gpuModels?.length ? c.gpuModels : [c.gpuModel];
const gpuModelText = c => taskGpuModels(c).join(' / ');
const gpuCandidateRows = () => $$('.gpu-candidate', $('#extra-gpu-models'));
function gpuCandidateValues(){
  return gpuCandidateRows().map(row=>({value:row.querySelector('select').value,custom:row.querySelector('input').value}));
}
function selectedGpuModels(){
  return [selectedGpuModel(), ...gpuCandidateValues().map(item=>item.value===CUSTOM_GPU_MODEL?item.custom.trim():item.value)];
}
function gpuChoicesComplete(){
  const models=selectedGpuModels();
  return models.every(Boolean)&&new Set(models.map(gpuIdentity)).size===models.length;
}
function fillCandidateMenu(select, value){
  const choices=$('#task-form').elements.gpuModel.options;
  select.replaceChildren(...Array.from(choices).filter(option=>!option.dataset.extra).map(option=>option.cloneNode(true)));
  if(value&&![...select.options].some(option=>option.value===value)){
    const option=new Option(value+'（所选地区当前未列出）',value);
    select.insertBefore(option,select.lastElementChild);
  }
  select.value=value;
}
function setGpuCandidateValues(values=[]){
  const list=$('#extra-gpu-models');list.replaceChildren();
  values.forEach(value=>addGpuCandidate(value));
}
function addGpuCandidate({value='',custom=''}={}){
  const row=document.createElement('div');row.className='gpu-candidate';
  row.innerHTML='<label>候选 GPU 型号<select required aria-describedby="gpu-alternatives-hint"></select></label><button class="button small remove-gpu" type="button" aria-label="移除此候选型号">移除</button><label class="custom-candidate">其他 GPU 精确型号<input maxlength="80" placeholder="按 AutoDL 完整名称填写"></label>';
  const select=row.querySelector('select'),input=row.querySelector('input');
  fillCandidateMenu(select,value);input.value=custom;
  row.querySelector('button').addEventListener('click',()=>{row.remove();updateGpuSelection();window.updateAccountForm?.({refreshIfStale:true});$('#add-gpu-model').focus();});
  $('#extra-gpu-models').append(row);
  return select;
}
function updateGpuSelection(){
  const form=$('#task-form'),custom=form.elements.gpuModel.value===CUSTOM_GPU_MODEL,model=selectedGpuModel();
  $('#custom-gpu-field').classList.toggle('hidden',!custom);
  form.elements.customGpuModel.disabled=!custom;form.elements.customGpuModel.required=custom;
  // 克隆：型号和数量默认取源实例的规格，可以更换；源实例本身只读取。
  const source=currentMode==='clone'?window.pickedSource?.():null;
  const rows=gpuCandidateRows(),limit=appState.maxGpuModels||1;
  for(const row of rows){
    const option=row.querySelector('select').value===CUSTOM_GPU_MODEL,field=row.querySelector('input');
    field.disabled=!option;field.required=option;field.parentElement.classList.toggle('hidden',!option);
  }
  const add=$('#add-gpu-model');add.disabled=rows.length+1>=limit;
  add.title=limit===1?'本地后台需加载支持多型号的版本':add.disabled?'最多 '+limit+' 个型号':'';
  $('#gpu-alternatives-hint').hidden=rows.length===0;
  const same=!!source&&!rows.length&&gpuIdentity(model)===gpuIdentity(source.gpuModel)&&form.elements.gpuCount.value===String(source.gpuCount);
  $('#gpu-model-title').textContent=currentMode!=='clone'?'GPU 精确型号':source?'目标 GPU 型号（可更换）':'目标 GPU 型号';
  const metricModel = $('#metric-gpu-model'), metricDetail = $('#metric-gpu-detail');
  metricModel.textContent = model || '未选择';
  metricModel.classList.toggle('is-unselected', !model);
  metricModel.classList.toggle('long-model', model.length > 22);
  metricDetail.hidden = !model;
  metricDetail.textContent = model ? form.elements.gpuCount.value+' 张 · '+(rows.length?'共 '+selectedGpuModels().filter(Boolean).length+' 个候选型号':currentMode!=='clone'?'新建实例':!source||same?'同源型号克隆':'克隆到其他型号') : '';
  renderGpuCatalogStatus();window.updateImageForm?.();
}
// 任务的环境 CUDA：新建取所选镜像；克隆取首次检查时从源实例读到的 CUDA。
// 新建任务的镜像：官方基础镜像（旧任务没有来源字段时也按此显示）、我的镜像、社区镜像。
const IMAGE_TITLES={official:'基础镜像',private:'我的镜像',community:'社区镜像'};
const imageTitle=c=>IMAGE_TITLES[c.imageSource||'official']||'镜像';
const imageText=c=>c.imageSource==='private'?(c.imageRef?.name||'')+'（UUID '+(c.imageRef?.id||'')+'）':c.imageSource==='community'?(c.imageRef?.name||'')+':'+(c.imageRef?.version||''):(c.imagePath||[]).join(' / ');
const environmentText=c=>c.mode==='clone'?'CUDA 跟随源实例':c.musa?'MUSA '+c.musa:'CUDA '+c.cuda;
const taskCuda=t=>t.config.mode==='clone'&&t.source?.sourceCuda?'CUDA '+t.source.sourceCuda+'（源实例）':environmentText(t.config);
// 型号目录来自 AutoDL 创建页的“GPU 型号”筛选（按地区同步，括号内为同步时的空闲/总数）；只列所选地区有的型号。
const checkedRegions=()=>$$('input[name=region]:checked').map(n=>n.value);
const musaSelected=()=>checkedRegions().includes(MUSA_REGION);
const gpuIdentity=value=>String(value||'').toUpperCase().replace(/[\s_-]/g,'');
function catalogModels(){
  const catalog=appState.gpuCatalog,picked=checkedRegions(),models=new Map();
  for(const row of catalog?.regions||[]){
    if(!picked.includes(row.region))continue;
    for(const item of row.models){
      const entry=models.get(item.model)||{model:item.model,regions:[]};
      entry.regions.push({region:row.region,available:item.available,total:item.total,disabled:item.disabled});
      models.set(item.model,entry);
    }
  }
  return [...models.values()];
}
function catalogLabel(entry,multi){
  const stock=r=>Number.isInteger(r.available)&&Number.isInteger(r.total)?r.available+'/'+r.total:'';
  const parts=entry.regions.map(r=>(multi?r.region+' ':'')+stock(r)).map(s=>s.trim()).filter(Boolean);
  return entry.model+(parts.length?'（'+parts.join('，')+'）':'')+(entry.regions.every(r=>r.disabled)?'（当前不可选）':'');
}
// 当前选择不在列表中时保留为单独一项（例如换了地区或克隆源的型号），不悄悄换成别的卡；其他临时项删除。
function keepGpuModel(value,note){
  const select=$('#task-form').elements.gpuModel;
  for(const option of [...select.options])if(option.dataset.extra&&option.value!==value)option.remove();
  if(value&&value!==CUSTOM_GPU_MODEL){
    let option=[...select.options].find(o=>o.value===value);
    if(!option){option=new Option(value,'');option.value=value;option.dataset.extra='1';select.insertBefore(option,select.querySelector('option[value="'+CUSTOM_GPU_MODEL+'"]'));}
    if(option.dataset.extra&&note)option.textContent=value+'（'+note+'）';
  }
  select.value=value;
}
function renderModelCatalog(){
  const catalog=appState.gpuCatalog,entries=catalogModels(),multi=checkedRegions().length>1;
  const rows=entries.map(entry=>[entry.model,catalogLabel(entry,multi)]);
  const prompt=!catalog?'请先点“同步 AutoDL 型号”':!checkedRegions().length?'请先选择地区':rows.length?'请选择 GPU 型号':'所选地区没有同步到型号';
  const signature=JSON.stringify([prompt,rows]);
  if(signature!==modelCatalogSignature){
    modelCatalogSignature=signature;
    const form=$('#task-form'),select=form.elements.gpuModel,selected=select.value;
    const placeholder=new Option(prompt,'');placeholder.disabled=true;
    select.replaceChildren(placeholder,...rows.map(([value,label])=>new Option(label,value)),new Option('其他型号（精确填写）',CUSTOM_GPU_MODEL));
    keepGpuModel(selected,rows.some(([value])=>value===selected)?'':'所选地区当前未列出');
    for(const row of gpuCandidateRows()){const picker=row.querySelector('select');fillCandidateMenu(picker,picker.value);}
    updateGpuSelection();
  }
  renderGpuCatalogStatus();
}
let gpuSyncing=false,gpuSyncAuto=false,gpuSyncError='',gpuAutoFor=null;
let cloneCheckBusy = false, cloneCheck = null;
function cloneCheckInput() {
  const source = window.pickedSource?.(), gpuModels = selectedGpuModels();
  if (currentMode !== 'clone' || !window.accountReady?.() || appState.autodlInstances?.error || !source?.cloneable || !gpuChoicesComplete()) return null;
  const copyDataDisk = $('#task-form').elements.copyDataDisk.checked;
  return { sourceId: source.id, regions: [source.region], gpuModel: gpuModels[0], ...(gpuModels.length>1?{gpuModels}:{}), copyDataDisk };
}
function cloneCheckKey(input) {
  return JSON.stringify([appState.browser?.session?.readySince, input]);
}
function renderCloneModelStatus() {
  const data = cloneCheckInput(), button = $('#check-clone-model'), hint = $('#clone-model-status');
  const current = data && cloneCheck?.key === cloneCheckKey(data) ? cloneCheck : null;
  button.disabled = cloneCheckBusy || !data;
  button.textContent = cloneCheckBusy ? '正在核对…' : '核对克隆型号';
  hint.textContent = cloneCheckBusy ? '正在读取同地区的官方克隆菜单…' : current?.message || '请选择源实例和目标型号，再核对克隆菜单。';
  hint.classList.toggle('error', !cloneCheckBusy && !!current?.error);
}
async function checkCloneModel() {
  const input = cloneCheckInput();
  if (!input || cloneCheckBusy) return;
  const key = cloneCheckKey(input);
  cloneCheckBusy = true; cloneCheck = null; renderCloneModelStatus();
  try {
    const result = await api('/api/autodl/clone-model', input);
    const status = { selectable: '可选', disabled: '当前不可选', missing: '没有列出此型号', ambiguous: '有多个同名选项，无法确认', incompatible: '与源 CUDA 不兼容' };
    const results = result.models || [result], expected=taskGpuModels(input);
    if (!Array.isArray(results)||results.length!==expected.length||results.some((row,i)=>gpuIdentity(row.model)!==gpuIdentity(expected[i])||!Object.hasOwn(status,row.status))) throw Error('后台未返回有效的核对结果');
    cloneCheck = { key, error: !results.some(row=>row.status==='selectable'),
      message: result.region + ' · ' + results.map(row=>row.model+' · '+status[row.status]).join('；') + '（源环境 CUDA ' + result.sourceCuda + '，核对于 ' + time(result.checkedAt) + '）。' };
  } catch (error) {
    cloneCheck = { key, error: true, message: '核对失败：' + error.message };
  } finally {
    cloneCheckBusy = false; renderCloneModelStatus();
  }
}
// 同步时间距现在多久，提醒括号内的数字可能已经过时。
const sinceText=at=>{const m=Math.floor((Date.now()-at)/60000);return m<1?'刚刚':m<60?m+' 分钟前':m<1440?Math.floor(m/60)+' 小时前':Math.floor(m/1440)+' 天前';};
function renderGpuCatalogStatus(){
  renderCloneModelStatus();
  const catalog=appState.gpuCatalog,ready=!!window.accountReady?.(),button=$('#sync-gpus');
  // 后台会等当前一轮监测结束再读取，监测任务运行时也可以同步。
  button.disabled=gpuSyncing||!ready;
  button.textContent=gpuSyncing?'正在同步…':'同步 AutoDL 型号';
  const picked=checkedRegions(),issues=[];
  for(const region of catalog?picked:[]){
    const row=catalog.regions.find(item=>item.region===region);
    if(!row)issues.push(region+'未同步');
    else if(row.error)issues.push(region+'读取失败');
    else if(row.missing)issues.push(region+'页面上没有此地区');
    else if(row.disabled)issues.push(region+'当前不可选');
    else if(!row.models.length)issues.push(region+'没有型号');
  }
  const value=$('#task-form').elements.gpuModel.value,key=gpuIdentity(value),clone=currentMode==='clone';
  // 与监测时选型号的规则一致：忽略大小写、空格、横线和下划线。
  const unlisted=!!value&&value!==CUSTOM_GPU_MODEL&&!catalogModels().some(entry=>gpuIdentity(entry.model)===key);
  const text=clone?'型号下拉供参考。实际可选目标取决于所选源实例的同地区克隆菜单，请点“核对克隆型号”。':gpuSyncing?(gpuSyncAuto?'登录已核验，正在自动刷新各地区的 GPU 型号和空闲数，约需十几秒；只读取页面，不会提交订单。':'正在从 AutoDL 创建页逐个地区读取 GPU 型号，约需十几秒；只读取页面，不会提交订单。')
    :gpuSyncError?'同步失败：'+gpuSyncError
    :!catalog?(ready?'型号从 AutoDL 创建页按地区读取。点“同步 AutoDL 型号”后，这里只列出所选地区有的型号。':'登录 AutoDL 并检查登录状态后，点“同步 AutoDL 型号”读取各地区的官方型号。')
    :'同步于 '+time(catalog.checkedAt,true)+'（'+sinceText(catalog.checkedAt)+'），括号内是当时的空闲/总数，不是实时库存；每次登录核验后自动刷新。'+(issues.length?issues.join('、')+'，可重新同步。':'')
      +(unlisted?'所选型号不在所选地区的同步列表中，请核对。':'')
      +(picked.length>1?'多选地区时，没有该型号的地区会自动跳过。':'')+'显存或版本变体不在列表中时选“其他型号”。';
  const hint=$('#gpu-model-hint');
  if(hint.textContent!==text)hint.textContent=text;
  hint.classList.toggle('error',!!gpuSyncError);
}
async function syncGpuCatalog({auto=false}={}){
  if(gpuSyncing)return;gpuSyncing=true;gpuSyncAuto=auto;gpuSyncError='';renderGpuCatalogStatus();
  try{
    const catalog=await api('/api/autodl/gpus',{});appState.gpuCatalog=catalog;
    const failed=catalog.regions.filter(row=>row.error||row.missing||row.disabled).map(row=>row.region);
    if(!auto||failed.length)toast('已同步 '+catalog.regions.filter(row=>row.models.length).length+' 个地区的 AutoDL 型号'+(failed.length?'；'+failed.join('、')+' 未读到，可重新同步':''),failed.length>0);
  }catch(error){gpuSyncError=(auto?'登录后自动刷新没有完成（'+error.message+'），可稍后点“同步 AutoDL 型号”':error.message);if(!auto)toast('同步 AutoDL 型号失败：'+error.message,true);}
  finally{gpuSyncing=false;gpuSyncAuto=false;renderModelCatalog();await refresh();}
}
// 每次登录核验通过后自动刷新一次型号目录（括号内的空闲/总数），不必手动点同步。
window.addEventListener('appstatechange',()=>{
  const since=appState.browser?.session?.readySince,catalog=appState.gpuCatalog;
  if(!window.accountReady?.()||!since||gpuSyncing||gpuAutoFor===since||(catalog&&catalog.checkedAt>=since))return;
  gpuAutoFor=since;void syncGpuCatalog({auto:true});
});
function updateForm(){
  const form=$('#task-form'),execute=form.elements.action.value==='execute';
  form.elements.sourceId.required=currentMode==='clone';
  form.elements.imagePath.required=currentMode==='create';
  $('#create-fields').classList.toggle('hidden',currentMode!=='create');$('#clone-fields').classList.toggle('hidden',currentMode!=='clone');
  const executeLabel = currentMode === 'clone' ? '自动克隆并开机' : '自动创建并开机';
  form.elements.action.querySelector('option[value=execute]').textContent = executeLabel;
  const button = $('#submit-task');
  // 付费任务由启动按钮授权，防止在字段里按回车时误启动。
  button.type = execute ? 'button' : 'submit';
  button.innerHTML = (execute ? `启动${executeLabel}` : '开始真实库存监测') + ' <span aria-hidden="true">→</span>';
  const terms=scanTerms(form.elements.scanMethod.value==='api'),scope=form.elements.scanScope,interval=form.elements.fullScanSeconds;
  for(const option of scope.options)option.textContent=terms[option.value];
  $$('[data-scan-term]',form).forEach(node=>{node.textContent=terms[node.dataset.scanTerm];});
  // 只有首页优先用得上完整检查间隔：其他时候不显示，也不提交。
  interval.disabled=scope.value!=='first-page';interval.closest('label').hidden=interval.disabled;
  updateGpuSelection();
  window.updateAccountForm?.();
  window.updateImageForm?.();
}
function renderServer(){
  // 磁盘代码已更新而后台仍在运行旧版本时提示；旧版后台的状态里没有 server 字段。
  const node=$('#stale-backend'),server=appState.server,stale=!server||server.codeChanged===true;
  node.hidden=!stale;
  const text=!server?'本地后台仍在运行旧版代码。请先核对运行中的任务和提交记录，等正在提交的操作结束，再在原启动窗口按 Ctrl+C 正常停止，然后运行对应系统的启动脚本。'
    :'磁盘上的程序已更新。请先核对运行中的任务和提交记录，等正在提交的操作结束，再在原启动窗口按 Ctrl+C 正常停止并重新启动。';
  if(stale&&node.textContent!==text)node.textContent=text;
}
function renderBrowser(){
  const session=appState.browser?.session || {state:'not_open',label:'未打开登录',message:'先打开专用浏览器，在 AutoDL 官方页面完成登录。',browserOpen:false};
  const ready=session.state==='ready'&&session.browserOpen, checking=session.state==='checking';
  const busy=!!browserAction||checking, card=$('#autodl-connection'), badge=$('#browser-session-badge');
  card.dataset.session=session.state;
  $('#open-account').title=session.label;
  badge.textContent=session.label;badge.className='badge'+(ready?'': ['expired','human_required','network_blocked','error','unknown','login_required','instance_list_unavailable'].includes(session.state)?' warning':' neutral');
  if($('#browser-status').textContent!==session.message)$('#browser-status').textContent=session.message;
  $('#browser-checked-at').textContent=session.checkedAt?'最近核验：'+time(session.checkedAt,true)+' · 仅代表当时状态，任务执行时仍会检查。':'尚未核验；打开浏览器不代表已登录。';
  $('#open-browser').disabled=busy;
  const browserLabel={expired:'重新登录',login_required:'重新登录',human_required:'处理人工验证',network_blocked:'重试打开登录',instance_list_unavailable:'打开专用浏览器',ready:'打开专用浏览器'};
  $('#open-browser').textContent=browserAction==='open'?'正在打开…':browserLabel[session.state]||'打开登录';
  $('#check-browser').disabled=busy||!session.browserOpen;
  $('#check-browser').textContent=browserAction==='check'||checking?'正在检查…':'检查登录状态';
  $('#logout-browser').disabled=busy||!!appState.browser?.busy;
  $('#logout-browser').textContent=browserAction==='logout'?'正在退出…':'退出 AutoDL';
  $('#check-browser').title=session.browserOpen?'只读检查，不会租用 GPU':'请先打开专用浏览器';
  $('#browser-busy').classList.toggle('hidden',!appState.browser?.busy||!!browserAction||checking);
  $('#live-note').hidden = ready;
}
const accountDialog = $('#account-dialog');
function openAccountDialog() {
  if (!accountDialog.open) accountDialog.showModal();
  placeToast();
}
$('#open-account').addEventListener('click', openAccountDialog);
$('#close-account').addEventListener('click', () => accountDialog.close());
accountDialog.addEventListener('close', placeToast);
$('#logout-dialog').addEventListener('close', placeToast);
function focusLogin() {
  openAccountDialog();
  const loginButton = appState.browser?.session?.browserOpen ? $('#check-browser') : $('#open-browser');
  const target = loginButton.disabled ? $('#close-account') : loginButton;
  $('.account-dialog-body').scrollTop = 0;
  target.focus({ preventScroll: true });
}
async function browserCommand(action,data={}){
  if(browserAction)return;
  browserAction=action;renderBrowser();
  try{
    const result=await api('/api/browser/'+action,data);
    if(result.session)appState.browser={...appState.browser,session:result.session};
    if(action==='logout'){initialSettings=false;window.resetAccountState?.();$('#logout-dialog').close();}
    toast(result.message,action==='check'&&result.session?.state!=='ready');
  }catch(error){toast(error.message,true);}
  finally{browserAction=null;renderBrowser();await refresh();if(action==='logout')window.aiRenderState?.(true);}
}
function renderTasks(){
  const tasks=appState.tasks;
  $('#metric-active').textContent=tasks.filter(t=>ACTIVE.includes(t.state)).length;
  $('#metric-done').textContent=tasks.filter(t=>t.state==='completed').length;
  const attentionCount = tasks.filter(t => ['attention', 'reconciling'].includes(t.state)).length;
  $('#metric-attention').textContent = attentionCount;
  $('#metric-attention-hint').hidden = attentionCount === 0;
  $('#task-count').textContent=tasks.length;
  const html=tasks.length?tasks.map(t=>{
    const c=t.config, release=confirmedCloneRelease(t), targetChecked=confirmedTargetCheck(t), targetId=t.operation?.receipt?.instanceId || t.result?.id;
    const progress=release?'已确认目标释放':targetChecked?'已确认核对目标实例':t.state==='completed'?(t.lastProgress || (c.mode==='clone'?(c.copyDataDisk!==false?'数据盘复制完成，目标 GPU 实例已运行':'系统盘克隆完成，目标 GPU 实例已运行（未复制数据盘）'):'目标 GPU 实例已运行')):(t.lastError || t.balanceLow?.message || t.lastProgress || t.lastScan?.summary || '等待资源检查');
    const resume=canResume(t)?`<button class="text-button" data-command="resume" data-id="${t.id}">${resumeLabel(t)}</button>`:'';
    return `<article class="task-card"><div class="task-top"><h3 title="${esc(c.name)}">${esc(c.name)}</h3>${badge(t.state)}</div><div class="task-meta"><span>${c.mode==='clone'?'迁移克隆':'新建实例'}</span><span>${esc(gpuModelText(c))} × ${c.gpuCount}</span><span>${esc(c.regions.join(' / '))}</span><span>${esc(taskCuda(t))}</span>${c.mode==='create'&&c.imageSource&&c.imageSource!=='official'?`<span>${esc(imageTitle(c))}</span>`:''}</div><div class="task-progress${!release&&!targetChecked&&(t.lastError||t.balanceLow)?' error':''}">${esc(progress)}</div><div class="task-bottom"><small>检查 ${t.attempts} 次 · ${c.pollSeconds}s 间隔 · ${esc(scanLabel(c))}<br>${targetId?`实例 ${esc(targetId)}`:`更新于 ${time(t.updatedAt)}`}</small><div class="task-buttons">${ACTIVE.includes(t.state)?`<button class="text-button" data-command="pause" data-id="${t.id}">暂停</button>`:''}${resume}<button class="text-button" data-detail="${t.id}">详情与日志 ↗</button></div></div></article>`;
  }).join(''):`<div class="empty"><div class="empty-icon">◫</div><h3>第一张 GPU，从这里等起</h3><p>配置一个新建或迁移任务。<br>先连接 AutoDL，再建立仅监测或自动执行任务。</p></div>`;
  replaceKeeping($('#tasks'),html);
  renderQueueToggle();
}
// 每2秒刷新一次：内容没有变化时不重写，变化时保留滚动位置和键盘焦点所在的按钮。
function replaceKeeping(node,html){
  if(node.dataset.html===html)return;
  const active=node.contains(document.activeElement)?document.activeElement:null;
  const focusKey=active?.dataset.command?'[data-command="'+active.dataset.command+'"][data-id="'+active.dataset.id+'"]':active?.dataset.detail?'[data-detail="'+active.dataset.detail+'"]':null;
  const top=node.scrollTop;
  node.innerHTML=html;node.dataset.html=html;node.scrollTop=top;
  if(focusKey)node.querySelector(focusKey)?.focus({preventScroll:true});
}
let queueCollapsed=(()=>{try{return localStorage.getItem('queueCollapsed')==='1';}catch{return false;}})();
function renderQueueToggle(){
  const panel=$('#queue-panel'),button=$('#toggle-queue'),tasks=appState.tasks||[];
  panel.hidden=queueCollapsed;
  button.textContent=queueCollapsed?'展开':'收起';button.setAttribute('aria-expanded',String(!queueCollapsed));
  const active=tasks.filter(t=>ACTIVE.includes(t.state)).length,attention=tasks.filter(t=>['attention','reconciling'].includes(t.state)).length;
  $('#queue-summary').textContent=queueCollapsed?'已收起：进行中 '+active+' 个，需要处理 '+attention+' 个，其余 '+(tasks.length-active-attention)+' 个。':'无库存时静默等待，关键变化时通知。';
}
$('#toggle-queue').addEventListener('click',()=>{queueCollapsed=!queueCollapsed;try{localStorage.setItem('queueCollapsed',queueCollapsed?'1':'0');}catch{}renderQueueToggle();});
function delivery(n){const values=Object.entries(n.deliveries||{});return values.length?values.map(([key,val])=>`${key==='wechat'?'微信':'Webhook'}：${val.ok?'已发送':val.pending?'发送结果待确认':`发送失败（${val.error||'等待重试'}）`}`).join(' · '):'已记录本地消息';}
function renderNotifications(){
  $('#unread').textContent=appState.notifications.filter(n=>!n.read).length;
  replaceKeeping($('#notification-list'),appState.notifications.length?appState.notifications.map(n=>`<article class="notification-item"><h3>${!n.read?'<i class="online-dot"></i>':''}${esc(n.name)}<time>${time(n.at,true)}</time></h3><p>${esc(n.message)}</p><small>${esc(delivery(n))}</small></article>`).join(''):`<div class="empty"><div class="empty-icon">♧</div><h3>暂时没有新消息</h3><p>有空卡、执行完成或需要你处理时，会在这里留下消息。</p></div>`);
  if(seenNotifications){for(const n of appState.notifications){if(!seenNotifications.has(n.id)&&'Notification'in window&&Notification.permission==='granted'){new Notification('GPU 候机室 · '+n.name,{body:n.message,tag:n.id,icon:'/favicon.svg'});}seenNotifications.add(n.id);}}
  else seenNotifications=new Set(appState.notifications.map(n=>n.id));
}
function renderDetail(){
  const t=appState.tasks.find(t=>t.id===detailId);if(!t)return;const c=t.config;
  if($('#task-dialog').contains(document.activeElement)&&['INPUT','TEXTAREA','SELECT'].includes(document.activeElement.tagName))return;
  $('#detail-title').textContent=c.name;
  const targetId = t.operation?.receipt?.instanceId;
  const stoppedTargetId = stoppedCloneTargetId(t), release = confirmedCloneRelease(t);
  const createTargetId = stoppedCreateTargetId(t), targetChecked = confirmedTargetCheck(t), settled = release || targetChecked;
  const submissionStatus = release ? '已确认目标释放' : targetChecked ? '已确认核对目标实例' : t.operation
    ? ({intent:'操作意图已保存',click_started:'已进入点击，结果需核对',accepted:'已提交，继续核对实例'}[t.operation.stage] || t.operation.stage)
    : '尚未提交';
  let releaseAction = '';
  if (stoppedTargetId && !release) {
    releaseAction = targetIsShared(t)
      ? '<p class="notice">这台目标实例也被其他任务绑定，请先到 AutoDL 核对归属。</p>'
      : `<div class="notice"><p>如果已在 AutoDL 释放这台目标实例，可确认释放后用同一个源实例新建任务。</p>
        <button type="button" class="button small" data-command="confirm-clone-release" data-id="${esc(t.id)}" data-instance-id="${esc(stoppedTargetId)}">确认目标已释放</button></div>`;
  }
  if (createTargetId && !targetChecked) {
    releaseAction = targetIsShared(t)
      ? '<p class="notice">这台目标实例也被其他任务绑定，请先到 AutoDL 核对归属。</p>'
      : `<div class="notice"><p>这次提交已创建并绑定目标实例。任务停止后不再核验它，这条提交记录会继续挡住同型号的新任务。请先到 AutoDL「容器实例」核对这台实例（保留还是释放由你决定），再点下方按钮；之后可以用相同型号新建任务，新任务找到空卡后会另外再租一台。</p>
        <button type="button" class="button small" data-command="confirm-target-check" data-id="${esc(t.id)}" data-instance-id="${esc(createTargetId)}">已核对，允许新建同型号任务</button></div>`;
  }
  const html=`<div id="detail-state">${badge(t.state)} 真实 AutoDL 任务 · ${c.action==='execute'?'发现后自动提交':'仅监测通知'}</div><div class="detail-grid"><div><small>资源条件</small>${esc(gpuModelText(c))} × ${c.gpuCount} / ${esc(taskCuda(t))}<br>${esc(c.regions.join('、'))}<br>${c.pollSeconds}s 检查间隔 · ${esc(scanLabel(c))}</div><div><small>${c.pricePolicy==='official'?'平台报价':'单价边界'}</small>${c.pricePolicy==='official'?(t.quote?`按平台报价：单卡 ¥${esc(t.quote.host?.price)}/时<br>配置 ¥${esc(t.quote.hourly)}/时，磁盘 ¥${esc(t.quote.storageDaily)}/日`:'按提交时的平台报价，等待完整报价'):`单卡 ≤ ¥${esc(c.maxGpuHourly)}/时<br>配置总价 ≤ ¥${esc(c.maxTotalHourly)}/时，磁盘 ≤ ¥${esc(c.maxStorageDaily)}/日`}</div><div><small>${c.mode==='clone'?'源实例':imageTitle(c)}</small>${esc(c.mode==='clone'?c.sourceId:imageText(c)||'待核对')}${c.mode==='clone'?(t.source?'<br>源实例 '+esc(t.source.gpuModel||'型号未知')+' × '+esc(t.source.gpuCount??'?')+' · '+esc(t.source.sourceCuda?'CUDA '+t.source.sourceCuda:'CUDA 待读取')+'（只读）':'')+'<br>'+(c.copyDataDisk!==false?'含数据盘复制':'仅系统盘，未复制数据盘'):''}</div><div><small>提交状态</small>${esc(submissionStatus)}${targetId?'<br>'+esc(targetId):''}${settled?'<br>'+time(settled.confirmedAt,true):''}</div></div>${t.balanceCheck?.pendingQuote?'<p class="dialog-note">余额接口已连接，等待完整官方报价后判断是否充足；提交前会重新核对。</p>':t.balanceCheck?`<p class="dialog-note">最近余额预检：可用 ¥${esc(t.balanceCheck.available)} / 所需 ¥${esc(t.balanceCheck.required)}，按${t.balanceCheck.basis==='limits'?'价格上限':'实际报价'}及预计 ${esc(t.balanceCheck.hours)} 小时估算，${t.balanceCheck.includeVouchers?'含':'不含'}代金券。预检于 ${time(t.balanceCheck.checkedAt,true)}。</p>`:''}${!settled&&t.lastError?`<div class="notice">${esc(t.lastError)}</div>`:''}${(t.hostCooldowns||[]).some(r=>r.until>appState.now)?`<p class="dialog-note">暂不选择的主机（最近被平台拒绝下单，到时自动恢复）：${(t.hostCooldowns||[]).filter(r=>r.until>appState.now).map(r=>esc(r.hostNumber||r.hostId)+' 约 '+Math.max(1,Math.ceil((r.until-appState.now)/60000))+' 分钟后，'+esc(r.reason)).join('；')}</p>`:''}${t.quote?`<p class="dialog-note">最后报价${t.quote.method==='api'?'（接口下单，按接口原价估算，未计会员折扣）':''}：配置 ¥${t.quote.hourly}/时，磁盘 ¥${t.quote.storageDaily}/日，额外扩容 ${t.quote.extraDiskGB} GB。报价不是总消费封顶；任务完成后云端实例会持续运行。</p>`:''}<div class="detail-actions">${ACTIVE.includes(t.state)?`<button class="button small" data-command="pause" data-id="${t.id}">暂停检查</button>`:''}${canResume(t)?`<button class="button small" data-command="resume" data-id="${t.id}">${resumeLabel(t)}</button>`:''}${!['completed','cancelled'].includes(t.state)?`<button class="button small danger" data-command="cancel" data-id="${t.id}">停止本地任务</button>`:''}</div>${['click_started','accepted'].includes(t.operation?.stage)&&!t.operation.receipt?.instanceId&&['attention','reconciling','paused','cancelled'].includes(t.state)?`<form class="inline-form" id="attach-form"><label>核对 AutoDL 后，填写此次创建的目标实例 ID<input name="instanceId" placeholder="目标完整 ID，不是源实例" required></label><button class="button small" type="submit">校验并绑定</button></form>`:''}${t.operation&&!t.operation.receipt?.instanceId&&['click_started','accepted'].includes(t.operation.stage)&&['attention','reconciling','paused','cancelled'].includes(t.state)?`<div class="notice"><p>点击后至少等 2 分钟再读取实例列表。暂未看到新增实例时，保留提交记录并阻止重复创建。</p><button type="button" class="button small" data-command="recheck" data-id="${t.id}">重新核对实例列表</button></div><div class="notice"><p>已在 AutoDL 确认这次点击没有创建实例（例如平台提示已租满）时，可以解除这条提交记录，之后恢复任务或新建任务。解除前会再读一次实例列表；30 分钟内出现与任务相符的新实例，仍会停止自动提交。实例已经创建时，请改为绑定实例 ID。</p><button type="button" class="button small danger" data-command="release-submission" data-id="${t.id}" data-operation-id="${esc(t.operation.id||'')}">确认未创建，解除提交记录</button></div>`:''}${releaseAction}${t.operation?.receipt?.instanceId&&!targetIsShared(t)&&c.mode==='clone'&&c.copyDataDisk!==false&&['attention','verifying','paused'].includes(t.state)?`<div class="notice"><p>若页面没有明确的复制完成状态，请登录目标实例确认数据盘文件完整，再点下方按钮。不要仅凭开机成功确认。</p><label class="check-label"><input type="checkbox" id="data-confirmed">我已检查目标数据盘，数据复制完整</label><button type="button" class="button small" data-command="verify-data" data-id="${t.id}">提交人工数据核验</button></div>`:''}<div class="logs"><h3>运行日志 <span class="count">${t.logs.length}</span></h3><div class="log-list">${[...t.logs].reverse().map(l=>`<div class="log ${esc(l.level)}" data-key="${esc(l.at+':'+l.message.slice(0,40))}"><time>${time(l.at)}</time><span>${esc(l.message)}</span></div>`).join('')}</div></div>`;
  const content=$('#detail-content');if(content.dataset.html===html)return;
  // 记下日志区里看到的第一条，重写后把它放回同一位置；位于最上方时保持在最上方，便于看到新日志。
  const dialog=$('#task-dialog'),oldList=content.querySelector('.log-list'),dialogTop=dialog.scrollTop;
  const checked=$('#data-confirmed')?.checked,typed=$('#attach-form [name=instanceId]')?.value;
  let anchor=null;
  if(oldList&&oldList.scrollTop>4){const box=oldList.getBoundingClientRect();const first=[...oldList.querySelectorAll('.log')].find(el=>el.getBoundingClientRect().bottom>box.top+1);
    if(first)anchor={key:first.dataset.key,offset:first.getBoundingClientRect().top-box.top,top:oldList.scrollTop};}
  content.innerHTML=html;content.dataset.html=html;dialog.scrollTop=dialogTop;
  const list=content.querySelector('.log-list');
  if(list&&anchor){const same=[...list.querySelectorAll('.log')].find(el=>el.dataset.key===anchor.key);
    list.scrollTop=same?list.scrollTop+same.getBoundingClientRect().top-list.getBoundingClientRect().top-anchor.offset:anchor.top;}
  if(checked&&$('#data-confirmed'))$('#data-confirmed').checked=true;
  if(typed&&$('#attach-form [name=instanceId]'))$('#attach-form [name=instanceId]').value=typed;
  $('#attach-form')?.addEventListener('submit',async e=>{e.preventDefault();await perform('attach',t.id,{instanceId:e.target.elements.instanceId.value});});
}
// 打开另一个任务的详情时从头显示。
function openDetail(id){detailId=id;$('#detail-content').dataset.html='';$('#detail-content').innerHTML='';renderDetail();$('#task-dialog').showModal();}
function refresh(){
  stateRequest ??= readLatestState().finally(() => { stateRequest = null; });
  return stateRequest;
}
async function readLatestState(){
  let snapshot, revision;
  do {
    revision = stateRevision;
    snapshot = await api('/api/state').catch(() => null);
  } while (revision !== stateRevision);
  try {
    if (!snapshot) throw new Error('本地服务未连接');
    appState = snapshot;
    $('#connection').textContent='已连接';$('#last-updated').textContent='最后同步 '+time(appState.now);renderServer();
    const listed=$$('#regions input').map(n=>n.value);
    if(appState.regions&&appState.regions.join('|')!==listed.join('|'))regions(checkedRegions());
    else {renderModelCatalog();updateGpuSelection();}
    renderBrowser();
    renderTasks();renderNotifications();if(detailId&&$('#task-dialog').open)renderDetail();
    if(!initialSettings){initialSettings=true;const form=$('#settings-form');for(const key of Object.keys(appState.settings)){if(form.elements[key]){if(form.elements[key].type==='checkbox')form.elements[key].checked=appState.settings[key];else form.elements[key].value=appState.settings[key];}}}
    window.dispatchEvent(new Event('appstatechange'));
  }catch(e){$('#connection').textContent='已断开';$('#last-updated').textContent='服务未连接，监测可能已经停止';}
}
async function perform(command,id,data={}){
  if(command==='cancel'&&!confirm('停止后不再检查。云端已创建的实例和磁盘会保留，仍可能计费，需到 AutoDL 管理。继续停止本地任务？'))return;
  if(command==='verify-data'){if(!$('#data-confirmed')?.checked){toast('请先确认已核验目标数据盘的文件完整',true);return;}data.confirmed=true;}
  if(command==='recheck'){if(!confirm('重新读取 AutoDL 实例列表，保留此次提交记录。继续？'))return;data.confirmed=true;}
  if (command === 'release-submission') {
    if (!confirm('请先到 AutoDL「容器实例」核对：这次点击确实没有创建实例（或实例已由你自行释放）。\n\n解除后，这条提交记录不再阻止恢复任务或新建同资源的任务。如果实例其实已创建或稍后才出现，再次提交可能多租一台；30 分钟内出现与任务相符的新实例时，程序仍会停止自动提交。\n\n确认解除？')) return;
    Object.assign(data, { confirmed: true, knownIds: [] });
  }
  if (command === 'confirm-clone-release') {
    if (!data.instanceId || !confirm(`请确认目标实例 ${data.instanceId} 已在 AutoDL 释放。确认后可用同一个源实例新建克隆任务。`)) return;
    data.confirmed = true;
  }
  if (command === 'confirm-target-check') {
    if (!data.instanceId || !confirm(`请确认已在 AutoDL「容器实例」核对目标实例 ${data.instanceId}（保留或已释放都可以）。\n\n确认后，这条提交记录不再挡住相同型号的新任务；新任务找到空卡后会另外再租一台。原任务的提交回执和日志保留。\n\n继续？`)) return;
    data.confirmed = true;
  }
  try {
    let result = await api(`/api/tasks/${id}/${command}`, data);
    if (command === 'release-submission' && result.result?.released === false) {
      // 列表有提交前没有的实例：逐个列出，由用户确认它们都不是这次点击创建的，才再提交一次解除。
      const extra = result.result.extra || [], matching = extra.some(i => i.matchesTask);
      const lines = extra.slice(0, 8).map(i => i.id + '（' + [i.region, i.gpuModel, i.gpuCount ? '× ' + i.gpuCount : ''].filter(Boolean).join(' ')
        + (i.matchesTask ? '，与本任务相符' : '') + '）');
      if (!confirm('实例列表有提交前没有的实例：\n' + lines.join('\n') + (extra.length > 8 ? '\n……共 ' + extra.length + ' 个' : '') + '\n\n'
        + (matching ? '其中有与本任务地区、型号和卡数相符的实例，很可能就是这次点击创建的，请改为绑定实例 ID。\n\n' : '')
        + '只有确认它们都不是这次点击创建的（属于别的任务或手动创建），才继续解除。继续？')) {
        toast('已取消，提交记录保留');
        await refresh();
        return;
      }
      result = await api(`/api/tasks/${id}/${command}`, { ...data, knownIds: extra.map(i => i.id) });
    }
    let message = '任务已更新';
    if (command === 'attach') message = '目标实例已绑定';
    if (command === 'confirm-clone-release') message = '已确认目标释放，可以返回原表单启动新任务';
    if (command === 'confirm-target-check') message = '已确认核对目标实例，可以返回原表单启动新任务';
    if (command === 'recheck') {
      const extra = result.result?.extra || [];
      message = extra.length ? '发现提交前没有的实例 '+extra.slice(0,3).map(i=>i.id).join('、')+'，请核对后绑定'
        : '暂未看到新增实例，已保留提交记录';
    }
    if (command === 'release-submission') {
      if (!result.result?.released) { toast('实例列表又有变化，提交记录保留，请重新核对', true); await refresh(); return; }
      message = result.task?.state === 'cancelled' ? '已解除提交记录，可以返回原表单启动新任务' : '已解除提交记录，任务已暂停，可恢复监测或新建任务';
    }
    toast(message);
    await refresh();
  } catch (error) { toast(error.message, true); }
}
const viewButtons = $$('.nav-item[data-view]');
const views = $$('.workspace-views > .view');
const skipViewFade = matchMedia('(prefers-reduced-motion: reduce), (forced-colors: active)');
let finishViewFade = null;

function showView(view) {
  const next = document.getElementById(view);
  const previous = views.find(section => !section.classList.contains('hidden'));
  if (!views.includes(next) || next === previous) return;
  finishViewFade?.();
  for (const button of viewButtons) {
    const active = button.dataset.view === view;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  for (const section of views) section.classList.toggle('hidden', section !== next);
  if (view === 'dashboard') window.renderBudget?.({ refreshIfStale: true });
  window.scrollTo(0, 0);
  if (!previous || skipViewFade.matches || typeof next.animate !== 'function' || !('inert' in previous)) return;

  // Keep the outgoing view paintable while the new view is already interactive.
  previous.inert = true;
  previous.classList.add('view-leaving');
  // Stagger the fades so the two pages' text only overlaps briefly.
  const timing = { duration: 300, fill: 'both' };
  const outgoing = previous.animate([
    { opacity: 1, easing: 'ease-out' }, { opacity: 0, offset: .45 }, { opacity: 0 },
  ], timing);
  const incoming = next.animate([
    { opacity: 0 }, { opacity: 0, offset: .15, easing: 'ease-out' }, { opacity: 1 },
  ], timing);
  finishViewFade = () => {
    previous.classList.remove('view-leaving');
    previous.inert = false;
    incoming.onfinish = null;
    outgoing.cancel();
    incoming.cancel();
    finishViewFade = null;
  };
  incoming.onfinish = finishViewFade;
}
skipViewFade.addEventListener?.('change', event => {
  if (event.matches) finishViewFade?.();
});
for (const button of viewButtons) button.addEventListener('click', () => showView(button.dataset.view));
$('#open-task-queue').addEventListener('click', () => {
  showView('task-queue');
  $('#queue-title').focus({ preventScroll: true });
});
$$('[data-mode]').forEach(button=>button.addEventListener('click',()=>{
  if(currentMode==='create'&&button.dataset.mode==='clone'){window.rememberAccountResource?.();setGpuCandidateValues();}
  currentMode=button.dataset.mode;$$('[data-mode]').forEach(b=>{b.classList.toggle('active',b===button);b.setAttribute('aria-selected',b===button);});
  const selected=$$('input[name=region]:checked').map(n=>n.value);regions(selected);updateForm();
}));
$('#task-form').elements.action.addEventListener('change',updateForm);
// 扫描范围默认随扫描方式：快速扫描每轮完整检查（读全部主机只要几秒），只读页面首页优先（完整翻页可能要一分钟）。用户自己选过范围后不再改动。
let scanScopeChosen=false;
$('#task-form').elements.scanScope.addEventListener('change',()=>{scanScopeChosen=true;updateForm();});
$('#task-form').elements.scanMethod.addEventListener('change',()=>{
  const form=$('#task-form');if(!scanScopeChosen)form.elements.scanScope.value=form.elements.scanMethod.value==='api'?'full':'first-page';updateForm();
});
$('#task-form').elements.gpuModel.addEventListener('change',()=>{keepGpuModel($('#task-form').elements.gpuModel.value);updateGpuSelection();});
$('#regions').addEventListener('change',({target})=>{
  if(target.checked&&musaSelected()&&checkedRegions().length>1){target.checked=false;toast('摩尔线程专区使用 MUSA 镜像，请先取消其他地区，单独建立任务。',true);}
  renderModelCatalog();updateGpuSelection();
});
$('#add-gpu-model').addEventListener('click',()=>{
  if(gpuCandidateRows().length+1>=(appState.maxGpuModels||1))return;
  const select=addGpuCandidate();updateGpuSelection();window.updateAccountForm?.();select.focus();
});
$('#extra-gpu-models').addEventListener('input',updateGpuSelection);
$('#extra-gpu-models').addEventListener('change',e=>{updateGpuSelection();e.stopPropagation();window.updateAccountForm?.({refreshIfStale:true});});
$('#sync-gpus').addEventListener('click',()=>void syncGpuCatalog());
$('#check-clone-model').addEventListener('click',()=>void checkCloneModel());
$('#task-form').elements.copyDataDisk.addEventListener('change',renderCloneModelStatus);
$('#task-form').elements.gpuCount.addEventListener('change',updateGpuSelection);
$('#task-form').elements.customGpuModel.addEventListener('input',updateGpuSelection);
function taskPayload(form=$('#task-form')) {
  const data=Object.fromEntries(new FormData(form));
  const models=selectedGpuModels();data.gpuModel=models[0];if(models.length>1)data.gpuModels=models;
  data.gpuCount=form.elements.gpuCount.value;delete data.customGpuModel;if(!data.musa)delete data.musa;
  data.provider='autodl';data.pricePolicy='official';
  data.mode=currentMode;data.regions=$$('input[name=region]:checked').map(n=>n.value);delete data.region;
  data.imagePath=form.elements.imagePath.value.split('/').map(s=>s.trim()).filter(Boolean);
  // 镜像来源只用于新建；我的镜像、社区镜像传结构化身份（名称与 UUID 或版本），CUDA 来自所选镜像。
  if(currentMode==='create'){data.imageSource=window.imageSourceMode?.()||'official';if(data.imageSource!=='official'){data.imageRef=window.customImageRef?.()||null;data.imagePath=[];}}
  else delete data.imageSource;
  for(const key of ['copyDataDisk','balanceGuard','includeVouchers']) data[key]=form.elements[key].checked;
  return data;
}
function showTaskConflict(error, data) {
  const previous=appState.tasks.find(t=>t.config.mode===data.mode
    && (data.mode==='clone'?t.config.sourceId===data.sourceId:taskGpuModels(t.config).some(model=>taskGpuModels(data).some(selected=>gpuIdentity(model)===gpuIdentity(selected))))
    && (!['cancelled','expired','completed','found'].includes(t.state)||(t.operation&&t.state!=='completed'&&!confirmedCloneRelease(t)&&!confirmedTargetCheck(t))));
  const conflict=error.conflict||(previous?{id:previous.id,name:previous.config.name,state:previous.state,
    gpuModel:previous.config.gpuModel,gpuModels:previous.config.gpuModels,cuda:previous.config.cuda,musa:previous.config.musa,mode:previous.config.mode,regions:previous.config.regions,
    lastError:previous.lastError,hasOperation:!!previous.operation,replaceable:false}:null);
  if(!conflict){toast(error.message+'。请到「任务队列」查看。',true);return;}
  const { paidConsent, ...settings } = data;
  pendingConflict={data:structuredClone(data),signature:JSON.stringify(settings),conflict};
  $('#conflict-old').textContent=conflict.name+' · '+(STATES[conflict.state]||conflict.state)+' · '+gpuModelText(conflict)+' · '+environmentText(conflict)+' · '+(conflict.regions||[]).join(' / ');
  $('#conflict-error').textContent=conflict.lastError?'旧任务原因：'+conflict.lastError:conflict.hasOperation?'旧任务已有提交记录。':'旧任务尚未提交。';
  $('#conflict-current').textContent=(data.mode==='clone'?'迁移克隆':'新建实例')+' · '+gpuModelText(data)+' × '+data.gpuCount+' · '+environmentText(data)+' · '+data.regions.join(' / ')+(data.action==='execute'?'；符合条件后按当前授权自动提交并开机。':'；仅监测库存并通知。');
  let help = '旧任务仍在运行或等待处理。请先查看并暂停原任务，再按当前配置重建。';
  if (!error.conflict) {
    help = '当前后台仍使用旧版任务接口。请在原启动窗口核对任务状态，按 Ctrl+C 正常停止，再运行对应系统的启动脚本。关闭此弹窗后可继续使用当前表单。';
  } else if (conflict.replaceable) {
    help = '可以保留当前配置并重建。新配置、源实例及余额校验通过后，旧任务才会停止；原配置和日志继续保留。';
  } else if (conflict.targetInstanceId) {
    help = '原任务已绑定目标实例 ' + conflict.targetInstanceId + '。';
    if (conflict.mode === 'clone') help += conflict.state === 'cancelled'
      ? '若已在 AutoDL 释放该实例，请在原任务详情中确认释放。'
      : '若已在 AutoDL 释放该实例，请停止旧任务，再在详情中确认释放。';
    else help += conflict.state === 'cancelled'
      ? '请先到 AutoDL 核对这台实例，再在原任务详情中点「已核对，允许新建同型号任务」，然后回来启动当前任务；新任务会另外再租一台。'
      : '请在原任务中核对这台实例；不再需要原任务时先停止它，再在详情中确认已核对。';
  } else if (conflict.hasOperation) {
    help = '原任务有一笔待核对的提交。请先到 AutoDL 核对：已创建就在原任务中绑定目标实例；暂未看到实例时，可在原任务中重新读取列表；确认这次点击没有创建实例时，可在原任务详情中解除提交记录，再回来启动当前任务。';
  }
  $('#conflict-help').textContent = help;
  $('#replace-task').hidden=!conflict.replaceable||!error.conflict;
  $('#replace-task').disabled=conflictBusy;
  if(!$('#task-conflict-dialog').open)$('#task-conflict-dialog').showModal();
}
async function taskCreated(replaced=false) {
  toast(replaced?'旧任务已停止，新任务已按当前配置建立':'任务已建立，请保持服务与电脑运行');
  await refresh();
}
const taskForm = $('#task-form');
const taskSubmitButton = $('#submit-task');
taskSubmitButton.addEventListener('click', () => {
  if (taskSubmitButton.type === 'button' && taskForm.reportValidity()) void submitTask(true);
});
taskForm.addEventListener('submit', event => {
  event.preventDefault();
  void submitTask();
});
async function submitTask(authorizePaid = false) {
  if (taskSubmitButton.disabled) return;
  const data = taskPayload(taskForm);
  if (data.action === 'execute' && !authorizePaid) return;
  if(!taskGpuModels(data).every(Boolean)){toast('请选择 GPU 精确型号，或填写其他型号',true);return;}
  if(!gpuChoicesComplete()){toast('候选型号不能重复，请移除重复项。',true);return;}
  if(taskGpuModels(data).length>(appState.maxGpuModels||1)){toast('请先由你在原启动窗口重新加载支持多型号的后台，再启动此任务。',true);return;}
  if(musaSelected()&&(data.mode!=='create'||data.regions.length!==1)){toast('摩尔线程专区请单独使用官方 MUSA 镜像新建。',true);return;}
  if(!data.regions.length){toast('请至少选择一个地区',true);return;}
  if(appState.browser?.session?.state!=='ready'||!appState.browser.session.browserOpen){
    focusLogin();
    const session=appState.browser?.session;
    const hint=session?.state==='instance_list_unavailable'&&session.browserOpen?session.message
      :'请先登录 AutoDL 并点击“检查登录状态”，确认会话可用后再开始真实监测。';
    toast(hint,true);
    return;
  }
  if(currentMode==='create'&&!window.imageSelectionReady?.()){toast(window.imageSelectionHint?.()||'请同步官方镜像，并完成框架、版本、Python 和 CUDA 的四级选择',true);return;}
  data.paidConsent = data.action === 'execute';
  taskSubmitButton.disabled = true;
  try {
    await api('/api/tasks', data);
    await taskCreated();
  } catch (error) {
    if (error.code === 'DUPLICATE') showTaskConflict(error, data);
    else toast(error.message, true);
  } finally {
    taskSubmitButton.disabled = false;
  }
}
document.addEventListener('click',e=>{const detail=e.target.closest('[data-detail]');if(detail){openDetail(detail.dataset.detail);return;}const command=e.target.closest('[data-command]');if(command)void perform(command.dataset.command,command.dataset.id,{instanceId:command.dataset.instanceId,operationId:command.dataset.operationId});});
$('#close-dialog').addEventListener('click',()=>{$('#task-dialog').close();detailId=null;});
$('#conflict-close').addEventListener('click',()=>{if(!conflictBusy)$('#task-conflict-dialog').close();});
$('#task-conflict-dialog').addEventListener('cancel',event=>{if(conflictBusy)event.preventDefault();});
$('#task-conflict-dialog').addEventListener('close',()=>{pendingConflict=null;});
$('#conflict-view').addEventListener('click',async()=>{
  if(conflictBusy||!pendingConflict)return;
  const id=pendingConflict.conflict.id;$('#task-conflict-dialog').close();await refresh();
  if(!appState.tasks.some(t=>t.id===id)){toast('原任务状态已变化，请刷新后查看',true);return;}
  openDetail(id);
});
$('#replace-task').addEventListener('click',async()=>{
  if(conflictBusy||!pendingConflict?.conflict.replaceable)return;
  const pending=pendingConflict;
  if(JSON.stringify(taskPayload())!==pending.signature){$('#task-conflict-dialog').close();toast('配置已变化，请按当前配置重新提交',true);return;}
  conflictBusy=true;$('#replace-task').disabled=true;$('#conflict-close').disabled=true;$('#conflict-view').disabled=true;
  try{
    await api('/api/tasks',{...pending.data,replaceTaskId:pending.conflict.id});
    $('#task-conflict-dialog').close();await taskCreated(true);
  }catch(error){
    if(error.code==='DUPLICATE')showTaskConflict(error,pending.data);
    else {$('#conflict-help').textContent='未能确认重建成功：'+error.message+'。请查看最新任务状态后再操作。';toast(error.message,true);}
    await refresh();
  }finally{conflictBusy=false;$('#replace-task').disabled=false;$('#conflict-close').disabled=false;$('#conflict-view').disabled=false;}
});
$('#open-browser').addEventListener('click',()=>void browserCommand('open'));
$('#check-browser').addEventListener('click',()=>void browserCommand('check'));
$('#logout-browser').addEventListener('click',()=>{$('#logout-clear-credentials').checked=false;$('#logout-dialog').showModal();});
$('#logout-cancel').addEventListener('click',()=>$('#logout-dialog').close());
$('#confirm-logout').addEventListener('click',async()=>{const button=$('#confirm-logout');button.disabled=true;try{await browserCommand('logout',{clearCredentials:$('#logout-clear-credentials').checked});}finally{button.disabled=false;}});
$('#settings-form').addEventListener('submit',async e=>{e.preventDefault();const form=e.target,data=Object.fromEntries(new FormData(form));data.rememberCredentials=form.elements.rememberCredentials.checked;data.webhookEnabled=form.elements.webhookEnabled.checked;data.wechatEnabled=form.elements.wechatEnabled.checked;try{const result=await api('/api/notifications/settings',data);initialSettings=false;toast(result.message);await refresh();}catch(error){toast(error.message,true);}});
$('#read-notifications').addEventListener('click',async()=>{try{await api('/api/notifications/read',{});await refresh();}catch(error){toast(error.message,true);}});
$('#desktop-notify').addEventListener('click',async()=>{if(!('Notification'in window)){toast('当前浏览器不支持桌面通知，请配置微信或 Webhook',true);return;}const result=await Notification.requestPermission();toast(result==='granted'?'桌面提醒已开启，请保持本页面打开':'未启用桌面通知，站内消息仍会保留');});
function tickClock(){$('#clock').textContent=new Date().toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false});}
regions();updateForm();renderBrowser();tickClock();void refresh();setInterval(()=>void refresh(),2000);setInterval(tickClock,30000);
