'use strict';
const imageSelects=['#image-framework','#image-version','#image-python','#image-cuda'].map(id=>$(id));
const imageNames=['框架','框架版本','Python（系统）','CUDA'];
const IMAGE_CACHE_KEY='autodl.official-images.v1', MUSA_CACHE_KEY='autodl.musa-images.v1', IMAGE_CACHE_LIMIT=64;
const imageMenus=new Map(), memoryImageCaches=new Map();
let imageScope=null, cudaSource='official';
const usesMusa=()=>imageScope?.runtime==='musa';
const musaVersion=label=>String(label||'').match(/^(?:MUSA\s*)?([1-9]\d?\.\d{1,2}\.\d{1,2})$/i)?.[1]||'';
function formImageScope(){
  if(currentMode!=='create'||!musaSelected())return {key:'cuda',runtime:'cuda',cache:IMAGE_CACHE_KEY};
  const gpuModels=selectedGpuModels(),gpuCount=$('#task-form').elements.gpuCount.value;
  const body=gpuChoicesComplete()?{region:MUSA_REGION,gpuModels,gpuCount}:null;
  return {key:JSON.stringify(['musa',gpuModels.map(gpuIdentity),gpuCount]),runtime:'musa',cache:MUSA_CACHE_KEY,body};
}
let imageRevision=0,imageLoading=false,imageMode=null,imageCheckedAt=null,imageMessage='',imageWasReady=false,imageCacheStored=true;
function imagePrefix(level){return imageSelects.slice(0,level).map(select=>select.value);}
function imageSelectionValues(){
  const values=imagePrefix(4),end=values.findIndex(value=>!value);
  return end<0?values:values.slice(0,end);
}
function imageSourceMode(){return $('#task-form input[name=imageSource]:checked')?.value||'official';}
function imageSelectionReady(){
  const source=imageSourceMode();
  if(usesMusa()&&(!imageScope.body||source!=='official'))return false;
  if(source==='private')return !privateImages.loading&&!!selectedPrivateImage();
  if(source==='community')return !communityImages.loading&&!!selectedCommunityVersion();
  return !imageLoading&&imageSelectionValues().length===4&&!!$('#task-form').elements.imagePath.value;
}
function imageSelectionHint(){
  const source=imageSourceMode();
  if(usesMusa()&&!imageScope.body)return '先选好摩尔线程 GPU 型号和卡数，再同步官方 MUSA 镜像';
  if(usesMusa())return '请同步官方 MUSA 镜像，并完成四级选择';
  return source==='private'?'请同步我的镜像，并选择一个就绪且 CUDA 明确的镜像':source==='community'?'请按完整名称搜索社区镜像，并选择一个写明 CUDA 的版本':'请同步官方镜像，并完成框架、版本、Python 和 CUDA 的四级选择';
}
function imageMenuKey(prefix){return JSON.stringify(prefix);}
function validImageParts(parts,max){
  return Array.isArray(parts)&&parts.length<=max&&parts.every(part=>typeof part==='string'&&part.trim()===part&&!!part&&part.length<=150&&!/[\/\x00-\x1f\x7f]/.test(part));
}
function checkedImageMenu(result,prefix){
  if(!validImageParts(prefix,3)||result?.level!==prefix.length||imageMenuKey(result.prefix)!==imageMenuKey(prefix)||!Array.isArray(result.options)
    ||result.options.length>512||!Number.isFinite(result.checkedAt)||result.checkedAt<=0)throw Error('官方菜单响应与当前路径不一致，请重新同步');
  const labels=new Set(),options=[];
  for(const item of result.options){
    if(!item||!validImageParts([item.label],1)||labels.has(item.label))throw Error('官方镜像菜单含无效或重名选项，请核对页面');
    labels.add(item.label);options.push({label:item.label,disabled:!!item.disabled});
  }
  if(usesMusa()){
    if(result.runtime!=='musa'||!musaVersion(result.musaVersion)||musaVersion(result.musaVersion)!==result.musaVersion
      ||(prefix.length===3&&options.some(item=>!item.disabled&&musaVersion(item.label)!==result.musaVersion)))throw Error('菜单没有可核实的 MUSA 版本，请重新同步');
  }else if(result.runtime&&result.runtime!=='cuda')throw Error('收到的不是 CUDA 镜像菜单，请重新同步');
  return {prefix:[...prefix],level:prefix.length,options,checkedAt:result.checkedAt,...(usesMusa()?{runtime:'musa',musaVersion:result.musaVersion}:{})};
}
function readImageCache(){
  let raw=memoryImageCaches.get(imageScope.cache);
  if(!raw)try{raw=localStorage.getItem(imageScope.cache);}catch{imageCacheStored=false;return [];}
  if(!raw||raw.length>1024*1024)return [];
  try{
    const saved=JSON.parse(raw);
    if(saved?.version!==1||(usesMusa()&&saved.scope!==imageScope.key)||!Array.isArray(saved.menus)||saved.menus.length>IMAGE_CACHE_LIMIT||!validImageParts(saved.selection,4))return [];
    for(const entry of saved.menus){
      try{const menu=checkedImageMenu(entry,entry.prefix);imageMenus.set(imageMenuKey(menu.prefix),menu);}catch{/* 忽略损坏的分支，其他已读菜单仍可使用。 */}
    }
    if(usesMusa()){
      const expected=imageMenus.get(imageMenuKey([]))?.musaVersion;
      for(const [key,menu] of imageMenus)if(menu.musaVersion!==expected)imageMenus.delete(key);
    }
    return saved.selection;
  }catch{return [];}
}
function saveImageCache(){
  const selection=imageSelectionValues(),pinned=new Set(selection.map((_,level)=>imageMenuKey(selection.slice(0,level))));
  while(imageMenus.size>IMAGE_CACHE_LIMIT){
    const key=[...imageMenus.keys()].find(key=>!pinned.has(key));
    imageMenus.delete(key);
  }
  const raw=JSON.stringify({version:1,selection,menus:[...imageMenus.values()],...(usesMusa()?{scope:imageScope.key}:{})});
  memoryImageCaches.set(imageScope.cache,raw);
  try{localStorage.setItem(imageScope.cache,raw);imageCacheStored=true;}catch{imageCacheStored=false;}
}
function rememberImageMenu(menu){
  if(usesMusa()){
    const rootVersion=imageMenus.get(imageMenuKey([]))?.musaVersion;
    if(rootVersion!==menu.musaVersion){
      imageMenus.clear();
      if(menu.prefix.length){restoreImageMenus([]);saveImageCache();throw Error('可用主机的 MUSA 版本已变化，请从第一级重新同步');}
    }
  }
  const allowed=new Set(menu.options.filter(option=>!option.disabled).map(option=>option.label));
  // 上级菜单已确认移除或禁用的分支不能再从旧缓存中恢复。
  for(const [key,child] of imageMenus){
    if(child.prefix.length>menu.prefix.length&&menu.prefix.every((part,i)=>child.prefix[i]===part)&&!allowed.has(child.prefix[menu.prefix.length]))imageMenus.delete(key);
  }
  const key=imageMenuKey(menu.prefix);imageMenus.delete(key);imageMenus.set(key,menu);
}
function invalidateImagePath(){
  const form=$('#task-form');form.elements.imagePath.value='';
  form.elements.cuda.value='';form.elements.musa.value='';
}
function resetImageLevels(from){
  for(let i=from;i<4;i++){
    const option=new Option(i===0?'请先同步官方镜像':'请先选择'+imageNames[i-1],'');option.disabled=true;
    imageSelects[i].replaceChildren(option);imageSelects[i].value='';imageSelects[i].disabled=true;
  }
  invalidateImagePath();
}
function writeImageSelection(){
  const parts=imageSelectionValues(),complete=parts.length===4;
  const cuda=!usesMusa()&&complete?parts[3].match(/^(?:CUDA\s*)?(1\d\.\d{1,2})$/i)?.[1]:'',musa=usesMusa()&&complete?musaVersion(parts[3]):'';
  const form=$('#task-form');form.elements.imagePath.value=cuda||musa?parts.join(' / '):'';
  form.elements.musa.value=currentMode==='create'&&imageSourceMode()==='official'?musa:'';
  // CUDA 随当前镜像来源：官方取第四级，我的镜像取原基础镜像信息，社区镜像取所选版本。
  form.elements.cuda.value=currentMode!=='create'?'':imageSourceMode()==='official'?(cuda||''):customImageCuda();
}
function restoreImageMenus(wanted){
  resetImageLevels(0);imageCheckedAt=null;
  const prefix=[];
  for(let level=0;level<4;level++){
    const menu=imageMenus.get(imageMenuKey(prefix));
    if(!menu)break;
    const placeholder=new Option('请选择'+imageNames[level],'');placeholder.disabled=true;
    imageSelects[level].replaceChildren(placeholder,...menu.options.map(item=>{const option=new Option(item.label,item.label);option.disabled=item.disabled;return option;}));
    imageSelects[level].value='';imageCheckedAt=menu.checkedAt;
    if(!menu.options.some(item=>item.label===wanted[level]&&!item.disabled))break;
    imageSelects[level].value=wanted[level];prefix.push(wanted[level]);
  }
  writeImageSelection();return prefix;
}
function missingImageLevel(){
  const prefix=[];
  for(let level=0;level<4;level++){
    if(!imageMenus.has(imageMenuKey(prefix)))return level;
    if(!imageSelects[level].value)return null;
    prefix.push(imageSelects[level].value);
  }
  return null;
}
function imageSelectionMessage(){
  const selected=imageSelectionValues(),missing=missingImageLevel(),stamp=imageCheckedAt?' 菜单读取于 '+time(imageCheckedAt,true)+'。':'';
  if(usesMusa()&&!imageScope.body)return '先选好摩尔线程 GPU 型号和卡数，再同步官方 MUSA 镜像。';
  if(usesMusa()&&missing===0)return '请同步官方 MUSA 镜像。首次读取需要官网有可选的对应主机，读过后可使用本机缓存。';
  if(selected.length===4)return $('#task-form').elements.imagePath.value?'已选择完整官方镜像，'+imageNames[3]+'已自动带入；使用本机缓存，可手动刷新。'+stamp+' 实际创建前会再次核对。':'当前镜像的'+imageNames[3]+'无法识别，请选择其他官方选项。';
  if(missing!==null)return missing===0?'请点击“同步官方镜像”读取框架菜单；之后优先使用本机缓存。':'尚未缓存该分支的'+imageNames[missing]+'选项，请点击“补读'+imageNames[missing]+'”。'+stamp;
  const menu=imageMenus.get(imageMenuKey(selected));
  return menu&&!menu.options.some(item=>!item.disabled)?'当前分支暂无可用的'+imageNames[selected.length]+'选项，请改选上级或手动刷新。'+stamp:'已显示本机缓存菜单，请选择'+imageNames[selected.length]+'；需要更新时再手动刷新。'+stamp;
}
function renderImages(){
  // 只有手动同步才读取官方页面；后台会等当前一轮监测结束再读菜单。
  const ready=accountReady(),busy=!!browserAction||!!accountBusy,missing=missingImageLevel(),official=imageSourceMode()==='official';
  $('#official-image-fields').classList.toggle('hidden',!official);
  const button=$('#sync-images');button.disabled=imageLoading||busy||!ready||currentMode!=='create'||!official||(usesMusa()&&!imageScope.body);
  button.textContent=imageLoading?'正在同步…':missing===0?'同步官方镜像':missing!==null?'补读'+imageNames[missing]:'刷新镜像菜单';
  for(let i=0;i<4;i++){
    const select=imageSelects[i];select.required=currentMode==='create'&&official;
    select.disabled=currentMode!=='create'||!official||imageLoading||!ready||!Array.from(select.options).some(option=>!!option.value&&!option.disabled);
  }
  const node=$('#image-status');node.classList.toggle('error',imageMessage.startsWith('同步失败'));
  node.textContent=(!ready?(imageMenus.size?'已显示本机缓存的镜像选择。':'')+'请先登录 AutoDL 并检查登录状态，再手动同步或开始任务。':imageMessage||imageSelectionMessage())
    +(imageCacheStored?'':' 当前浏览器无法保存缓存，关闭页面后不会保留。');
  renderCustomImages();
}
function updateImageForm(){
  const form=$('#task-form'),create=currentMode==='create';
  const next=formImageScope();
  if(imageScope?.key!==next.key||imageMode!==currentMode){
    const changed=imageScope?.key!==next.key;
    imageRevision++;imageLoading=false;imageMode=currentMode;
    if(changed){
      if(usesMusa()!== (next.runtime==='musa')){
        if(next.runtime==='musa')cudaSource=imageSourceMode();
        form.querySelector('[name=imageSource][value="'+(next.runtime==='musa'?'official':cudaSource)+'"]').checked=true;
      }
      imageScope=next;imageNames[3]=usesMusa()?'MUSA 版本':'CUDA';
      $('#image-runtime-label').textContent=usesMusa()?'MUSA 版本':'CUDA 版本';
      $('#image-cuda').setAttribute('aria-label','镜像 '+(usesMusa()?'MUSA':'CUDA')+' 版本');
      imageMenus.clear();const saved=readImageCache();restoreImageMenus(saved);
      imageMessage=(saved.length?'已恢复上次选择。':'')+imageSelectionMessage();
    }else writeImageSelection();
  }
  for(const type of ['private','community']){
    const option=$('#source-option-'+type);option.classList.toggle('hidden',usesMusa());option.querySelector('input').disabled=usesMusa();
  }
  // CUDA 不单独显示：新建由第四级镜像带入隐藏字段，克隆随源实例。
  form.elements.cuda.required=create;
  form.elements.imagePath.required=create;form.elements.imagePath.disabled=!create;
  renderImages();
}
async function syncImageMenus(){
  if(imageLoading||currentMode!=='create'||!accountReady()||(usesMusa()&&!imageScope.body))return;
  const revision=++imageRevision,wanted=imageSelectionValues(),missing=missingImageLevel(),scope=imageScope,session=customSessionKey();
  imageLoading=true;
  imageMessage=missing===null?'正在刷新当前镜像路径的官方菜单…':'正在读取 AutoDL 官方'+imageNames[missing]+'选项…';renderImages();
  try{
    // 缺项只补读一级；已有菜单则刷新当前路径，并保留仍有效的选择。
    for(let level=missing??0;level<4;level++){
      const prefix=wanted.slice(0,level),result=await api('/api/autodl/images',{prefix,...scope.body});
      if(revision!==imageRevision||currentMode!=='create'||scope!==imageScope||session!==customSessionKey())return;
      rememberImageMenu(checkedImageMenu(result,prefix));
      const selected=restoreImageMenus(wanted);saveImageCache();
      if(!wanted[level]||selected[level]!==wanted[level])break;
    }
    imageMessage=imageSelectionMessage();
  }catch(error){
    if(revision!==imageRevision)return;
    imageMessage='同步失败：'+error.message+'；已保留可用的缓存选择，可稍后手动刷新。';toast(imageMessage,true);
  }finally{if(revision===imageRevision){imageLoading=false;renderImages();}}
}
$('#sync-images').addEventListener('click',()=>{void syncImageMenus();});
imageSelects.forEach((select,level)=>select.addEventListener('change',()=>{
  imageRevision++;imageLoading=false;
  // 更换上级时只显示已读下一级，不自动请求，也不替用户选下级版本。
  restoreImageMenus(imagePrefix(level+1));saveImageCache();imageMessage=imageSelectionMessage();renderImages();
}));
window.addEventListener('appstatechange',()=>{
  const ready=accountReady();
  if (!ready && imageWasReady) {
    imageRevision++;
    if (imageLoading) imageMessage = '登录已失效，已取消同步并保留缓存选择。';
    imageLoading = false;
  }
  imageWasReady=ready;renderImages();
});
// 手选、同步、切换模式和会话失效都会让之前的建议过期。
// AI 只填官方基础镜像；用户选了我的镜像或社区镜像时不覆盖。
window.getImagePlanRevision = () => currentMode === 'create' && accountReady() && !imageLoading && !usesMusa() && imageSourceMode() === 'official' ? imageRevision : null;
window.applyImagePlan = (result, revision) => {
  if (revision === null || revision !== window.getImagePlanRevision() || result?.complete !== true || !Array.isArray(result.levels)) return false;
  try{
    const menus=[],selected=[];
    for(const entry of result.levels){
      if(menus.length>=4)throw Error('镜像规划路径层级无效');
      const menu=checkedImageMenu({...entry,prefix:selected,checkedAt:entry.checkedAt ?? result.checkedAt},selected);
      menus.push(menu);
      if(!entry.label)break;
      if(!menu.options.some(option=>option.label===entry.label&&!option.disabled))throw Error('镜像规划选项与官方菜单不一致');
      selected.push(entry.label);
    }
    if (selected.length !== 4 || imageMenuKey(result.path) !== imageMenuKey(selected)) throw Error('镜像规划路径不完整');
    imageRevision++;
    for(const menu of menus)rememberImageMenu(menu);
    restoreImageMenus(selected);saveImageCache();imageMessage=imageSelectionMessage();renderImages();
    return imageSelectionReady();
  }catch(error){
    imageMessage='同步失败：'+error.message;renderImages();return false;
  }
};
// ---- 我的镜像、社区镜像：读到的目录与搜索结果只保存在本页内存中；登录状态变化（重新检查、退出、失效）后清空，换账号时不沿用 ----
const privateImages={items:[],checkedAt:null,loading:false,message:'',revision:0};
const communityImages={result:null,loading:false,message:'',revision:0};
let customSession=null;
function customSessionKey(){return accountReady()?'ready:'+(appState.browser?.session?.readySince??''):null;}
function selectedPrivateImage(){const id=$('#private-image').value;return privateImages.items.find(image=>image.id===id&&image.selectable)||null;}
function communityName(){return $('#community-image-name').value.trim();}
function selectedCommunityVersion(){
  const result=communityImages.result,value=$('#community-image-version').value;
  return result&&result.name===communityName()?result.versions.find(item=>item.version===value&&item.selectable)||null:null;
}
function customImageRef(){
  const source=imageSourceMode();
  if(source==='private'){const image=selectedPrivateImage();return image?{name:image.name,id:image.id}:null;}
  if(source==='community'){const version=selectedCommunityVersion();return version?{name:communityImages.result.name,version:version.version}:null;}
  return null;
}
function customImageCuda(){const source=imageSourceMode();return (source==='private'?selectedPrivateImage()?.cuda:source==='community'?selectedCommunityVersion()?.cuda:'')||'';}
const validImageCuda=value=>typeof value==='string'&&/^1\d\.\d{1,2}$/.test(value);
const plainText=(value,max)=>typeof value==='string'&&!!value&&value.length<=max&&value===value.trim()&&!/[\x00-\x1f\x7f]/.test(value);
function checkedPrivateImages(result){
  if(result?.source!=='private'||!Array.isArray(result.images)||result.images.length>2000||!Number.isFinite(result.checkedAt))throw Error('“我的镜像”响应格式无效，请重新同步');
  const ids=new Set();
  return result.images.map(image=>{
    if(!image||!plainText(image.id,128)||!plainText(image.name,160)||ids.has(image.id)||(image.cuda!=null&&!validImageCuda(image.cuda)))throw Error('“我的镜像”响应含无效条目，请重新同步');
    ids.add(image.id);
    return {id:image.id,name:image.name,status:String(image.status||'').slice(0,20),cuda:image.cuda||null,selectable:image.selectable===true&&validImageCuda(image.cuda),problem:String(image.problem||'').slice(0,80)};
  });
}
function checkedCommunityImage(result,name){
  if(result?.source!=='community'||result.name!==name||!Array.isArray(result.versions)||result.versions.length>500||!Number.isFinite(result.checkedAt))throw Error('社区镜像响应与当前搜索不一致，请重新搜索');
  const seen=new Set();
  return {name,checkedAt:result.checkedAt,versions:result.versions.map(item=>{
    if(!item||typeof item.version!=='string'||!/^v[\p{L}\p{N}][\p{L}\p{N}._+-]{0,63}$/u.test(item.version)||seen.has(item.version)||(item.cuda!=null&&!validImageCuda(item.cuda)))throw Error('社区镜像响应含无效版本，请重新搜索');
    seen.add(item.version);
    return {version:item.version,cuda:item.cuda||null,framework:String(item.framework||'').slice(0,60),selectable:item.selectable===true&&validImageCuda(item.cuda),problem:String(item.problem||'').slice(0,80)};
  })};
}
function fillPrivateOptions(keep){
  const select=$('#private-image'),placeholder=new Option(privateImages.items.some(image=>image.selectable)?'请选择镜像':privateImages.checkedAt?'没有可选的镜像':'请先同步我的镜像','');placeholder.disabled=true;
  select.replaceChildren(placeholder,...privateImages.items.map(image=>{
    const option=new Option(image.name+' · '+(image.cuda?'CUDA '+image.cuda:'CUDA 未知')+' · '+(image.status||'状态未知')+(image.problem?'（'+image.problem+'）':''),image.id);
    option.disabled=!image.selectable;return option;
  }));
  select.value=privateImages.items.some(image=>image.id===keep&&image.selectable)?keep:'';
}
function fillCommunityOptions(keep){
  const select=$('#community-image-version'),result=communityImages.result;
  const placeholder=new Option(result?(result.versions.some(item=>item.selectable)?'请选择版本':'没有可选的版本'):'请先搜索镜像版本','');placeholder.disabled=true;
  select.replaceChildren(placeholder,...(result?.versions||[]).map(item=>{
    const option=new Option(item.version+' · '+(item.cuda?'CUDA '+item.cuda:'CUDA 未知')+(item.framework?' · '+item.framework:'')+(item.problem?'（'+item.problem+'）':''),item.version);
    option.disabled=!item.selectable;return option;
  }));
  select.value=result?.versions.some(item=>item.version===keep&&item.selectable)?keep:'';
}
function customSelectionChanged(){writeImageSelection();renderImages();}
function renderCustomImages(){
  const source=imageSourceMode(),create=currentMode==='create',ready=accountReady(),busy=!!browserAction||!!accountBusy;
  $('#private-image-fields').classList.toggle('hidden',source!=='private');
  $('#community-image-fields').classList.toggle('hidden',source!=='community');
  const privateSelect=$('#private-image'),sync=$('#sync-private-images'),picked=selectedPrivateImage();
  privateSelect.required=create&&source==='private';
  privateSelect.disabled=!create||source!=='private'||privateImages.loading||!ready||!privateImages.items.some(image=>image.selectable);
  sync.disabled=!create||privateImages.loading||busy||!ready;
  sync.textContent=privateImages.loading?'正在同步…':privateImages.checkedAt?'重新同步':'同步我的镜像';
  const privateStatus=$('#private-image-status');privateStatus.classList.toggle('error',privateImages.message.startsWith('同步失败'));
  privateStatus.textContent=!ready?'请先登录 AutoDL 并检查登录状态，再同步我的镜像。':privateImages.message
    ||(picked?'已选择 '+picked.name+'（UUID '+picked.id+'），CUDA '+picked.cuda+' 已带入。列表读取于 '+time(privateImages.checkedAt,true)+'，实际创建前会重新核对。'
    :privateImages.checkedAt?'已读取 '+privateImages.items.length+' 个镜像，其中 '+privateImages.items.filter(image=>image.selectable).length+' 个可选；请选择。'
    :'登录后点“同步我的镜像”，只读读取 AutoDL“我的镜像”列表的名称、UUID、状态和 CUDA。');
  const name=$('#community-image-name'),search=$('#search-community-image'),versions=$('#community-image-version'),version=selectedCommunityVersion();
  name.disabled=!create||communityImages.loading;
  versions.required=create&&source==='community';
  versions.disabled=!create||source!=='community'||communityImages.loading||!ready||!communityImages.result?.versions.some(item=>item.selectable);
  search.disabled=!create||communityImages.loading||busy||!ready;
  search.textContent=communityImages.loading?'正在搜索…':'搜索版本';
  const communityStatus=$('#community-image-status');communityStatus.classList.toggle('error',communityImages.message.startsWith('搜索失败'));
  communityStatus.textContent=!ready?'请先登录 AutoDL 并检查登录状态，再搜索社区镜像。':communityImages.message
    ||(version?'已选择 '+communityImages.result.name+':'+version.version+'，CUDA '+version.cuda+' 已带入。搜索于 '+time(communityImages.result.checkedAt,true)+'，实际创建前会重新核对。'
    :communityImages.result?'找到 '+communityImages.result.versions.length+' 个版本；请选择写明 CUDA 的版本。'
    :'按完整名称只读搜索，列出各版本写明的 CUDA；名称不完全相同的结果不会被选用。');
}
async function syncPrivateImages(){
  if(privateImages.loading||currentMode!=='create'||!accountReady())return;
  const revision=++privateImages.revision,session=customSessionKey(),keep=$('#private-image').value;
  privateImages.loading=true;privateImages.message='正在只读读取 AutoDL“我的镜像”列表…';customSelectionChanged();
  try{
    const result=await api('/api/autodl/images',{source:'private'});
    if(revision!==privateImages.revision||session!==customSessionKey())return;
    privateImages.items=checkedPrivateImages(result);privateImages.checkedAt=result.checkedAt;privateImages.message='';
    fillPrivateOptions(keep);
  }catch(error){
    if(revision!==privateImages.revision)return;
    privateImages.message='同步失败：'+error.message+(privateImages.checkedAt?'；保留上次读取的列表。':'');toast(privateImages.message,true);
  }finally{if(revision===privateImages.revision){privateImages.loading=false;customSelectionChanged();}}
}
async function searchCommunityImages(){
  if(communityImages.loading||currentMode!=='create'||!accountReady())return;
  const name=communityName();
  if(!name||name.length>160||name.includes(':')||/[\x00-\x1f\x7f]/.test(name)){communityImages.message='搜索失败：请填写完整镜像名称，不含“:v版本”。';renderImages();return;}
  const revision=++communityImages.revision,session=customSessionKey(),keep=communityImages.result?.name===name?$('#community-image-version').value:'';
  communityImages.loading=true;communityImages.message='正在 AutoDL 新建表单中只读搜索“'+name+'”…';customSelectionChanged();
  try{
    const result=await api('/api/autodl/images',{source:'community',name});
    if(revision!==communityImages.revision||session!==customSessionKey()||communityName()!==name)return;
    communityImages.result=checkedCommunityImage(result,name);communityImages.message='';
    fillCommunityOptions(keep);
  }catch(error){
    if(revision!==communityImages.revision)return;
    // 忙碌时保留原结果；其他失败（找不到、版本读不出等）不再沿用旧版本。
    if(error.code!=='BUSY'){communityImages.result=null;fillCommunityOptions('');}
    communityImages.message='搜索失败：'+error.message;toast(communityImages.message,true);
  }finally{if(revision===communityImages.revision){communityImages.loading=false;customSelectionChanged();}}
}
function clearCustomImages(){
  const had=!!privateImages.checkedAt||!!communityImages.result,changed='登录状态已变化，已清空上次读取的镜像信息，请重新同步或搜索。';
  privateImages.revision++;communityImages.revision++;privateImages.loading=false;communityImages.loading=false;
  privateImages.items=[];privateImages.checkedAt=null;communityImages.result=null;
  // 有已读信息时说明已清空；没有时只保留这条说明，去掉旧会话的失败提示。
  for(const state of [privateImages,communityImages])state.message=had||state.message===changed?changed:'';
  fillPrivateOptions('');fillCommunityOptions('');
}
$$('#task-form input[name=imageSource]').forEach(input=>input.addEventListener('change',()=>{
  // 切换来源让进行中的官方菜单同步和旧 AI 建议失效；已读的我的镜像与社区搜索结果仍保留在本页。
  imageRevision++;if(imageLoading)imageMessage='上次同步因切换镜像来源已取消，已保留缓存选择。';imageLoading=false;
  updateImageForm();customSelectionChanged();
}));
$('#sync-private-images').addEventListener('click',()=>{void syncPrivateImages();});
$('#private-image').addEventListener('change',customSelectionChanged);
$('#search-community-image').addEventListener('click',()=>{void searchCommunityImages();});
$('#community-image-name').addEventListener('keydown',event=>{if(event.key==='Enter'){event.preventDefault();void searchCommunityImages();}});
$('#community-image-name').addEventListener('input',()=>{
  if(communityImages.result&&communityImages.result.name!==communityName()){communityImages.result=null;communityImages.message='';fillCommunityOptions('');}
  customSelectionChanged();
});
$('#community-image-version').addEventListener('change',customSelectionChanged);
window.addEventListener('appstatechange',()=>{
  const key=customSessionKey();
  if(key===customSession)return;
  clearCustomImages();customSession=key;customSelectionChanged();
});
updateImageForm();
