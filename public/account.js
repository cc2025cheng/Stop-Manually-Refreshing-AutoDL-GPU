'use strict';
let accountBusy = null, instanceSignature = null, sourceLocked = false, manualResource = null, appliedSource = null;
let walletSettingsLoaded = false, unitPriceBusy = false, unitPriceNotice = '';
const money = n => Number.isFinite(n) ? '¥' + n.toFixed(3) : '—';
function priceRange(min, max) {
  const low = money(min), high = money(max);
  return low === high ? low : `${low}～${high}`;
}
function cachedUnitPrice() {
  if (currentMode === 'clone' && !pickedSource()) return null;
  const models = selectedGpuModels(), regions = checkedRegions();
  if (!gpuChoicesComplete() || !regions.length) return null;
  const results = [], missing = [];
  for (const region of regions) {
    const saved = appState.gpuUnitPrices?.regions.find(row => row.region === region);
    for (const model of models) {
      const price = saved?.models.find(item => gpuIdentity(item.model) === gpuIdentity(model));
      if (price) results.push({ region, checkedAt: saved.checkedAt, ...price });
      else missing.push(region + (models.length>1?' '+model:''));
    }
  }
  if (!results.length) return null;
  if (models.length>1) return {
    min: Math.min(...results.map(row => row.min)), max: Math.max(...results.map(row => row.max)), partial: !!missing.length,
    source: '已缓存 '+results.length+' / '+(models.length*regions.length)+' 个地区与型号组合 · 估算，不是最终报价'
      +(missing.length?' · 暂无单价：'+missing.slice(0,3).join('、')+(missing.length>3?' 等 '+missing.length+' 项':''):''),
  };
  const covered = results.map(({ region, checkedAt, min, max }) => regions.length > 1
    ? `${region} ${priceRange(min, max)}（${time(checkedAt, true)}）` : `${region} · ${time(checkedAt, true)}`);
  return {
    min: Math.min(...results.map(row => row.min)),
    max: Math.max(...results.map(row => row.max)),
    partial: missing.length > 0,
    source: `已缓存 · ${covered.join(' / ')}${missing.length ? ' · '+missing.join('、')+' 暂无单价' : ''}`,
  };
}
function scalePrice(price, factor) {
  if (!price || !Number.isFinite(factor) || factor <= 0) return null;
  const min = price.min * factor, max = price.max * factor;
  return Number.isFinite(max) ? { min, max } : null;
}
function renderPricing(unit, hourly, total, count) {
  $('#price-unit').textContent = unit ? priceRange(unit.min, unit.max) : '—';
  $('#price-hourly').textContent = hourly ? priceRange(hourly.min, hourly.max) : '—';
  $('#price-total').textContent = total ? priceRange(total.min, total.max) : '—';
  $('#price-cards').textContent = hourly && count > 1 ? '（' + count + ' 卡）' : '';
  $('#price-detail').hidden = !hourly || count === 1;
  const source = $('#price-source');
  source.textContent = unit?.source || '';
  source.hidden = !unit;

  let guidance = '';
  if (currentMode === 'clone' && !pickedSource()) guidance = '选择源实例后显示所在地区的单价。';
  else if (!gpuChoicesComplete() || !checkedRegions().length) guidance = '选好 GPU 型号和地区后显示单价。';
  else if (!unit) guidance = appState.gpuUnitPrices ? '所选型号和地区暂无缓存单价。' : '首次使用请同步 GPU 单价。';
  else if (!hourly) guidance = '请选择 GPU 卡数。';
  else if (!total) guidance = '请填写有效的预计运行时长。';
  const status = $('#price-status');
  if (status.textContent !== guidance) status.textContent = guidance;
  status.hidden = !guidance;

  const progress = appState.gpuPriceSync, syncing = unitPriceBusy || !!progress;
  const syncButton = $('#sync-unit-prices'), syncStatus = $('#unit-price-sync');
  syncButton.disabled = syncing || !!accountBusy || !!browserAction || !accountReady();
  syncButton.textContent = syncing ? '同步中…' : appState.gpuUnitPrices ? '刷新 GPU 单价' : '同步 GPU 单价';
  let syncMessage = unitPriceNotice;
  if (syncing) syncMessage = progress ? `${progress.region ? '正在读取 ' + progress.region + '，' : ''}已处理 ${progress.done} / ${progress.total} 个地区。` : '正在打开 AutoDL 单价列表…';
  if (syncStatus.textContent !== syncMessage) syncStatus.textContent = syncMessage;
  syncStatus.hidden = !syncMessage;
}
function accountReady() { return appState.browser?.session?.state === 'ready' && appState.browser.session.browserOpen; }
function pickedSource() { return appState.autodlInstances?.instances?.find(i => i.id === $('#task-form').elements.sourceId.value); }
function rememberAccountResource() {
  const form=$('#task-form');
  if(!sourceLocked)manualResource={model:form.elements.gpuModel.value,custom:form.elements.customGpuModel.value,count:form.elements.gpuCount.value,models:gpuCandidateValues(),regions:$$('input[name=region]:checked').map(n=>n.value)};
}
function updateAccountForm(options) {
  const form=$('#task-form'),locked=currentMode==='clone';
  if(locked&&!sourceLocked&&!manualResource) rememberAccountResource();
  if(!locked&&sourceLocked&&manualResource) {
    form.elements.customGpuModel.value=manualResource.custom;form.elements.gpuCount.value=manualResource.count;
    // 先恢复地区，再按新地区的型号列表恢复原来的型号选择。
    regions(manualResource.regions);keepGpuModel(manualResource.model,'所选地区当前未列出');setGpuCandidateValues(manualResource.models);updateGpuSelection();manualResource=null;
  }
  if(!locked)appliedSource=null;
  sourceLocked=locked;
  const source=locked?pickedSource():null;
  if(source&&source.cloneable&&!appState.autodlInstances?.error&&accountReady()) {
    // 克隆只能在源实例所在地区，地区锁定。GPU 型号和数量在选中源实例时带入源实例的规格，之后可以改成其他型号或数量。
    // 地区按钮已是源实例所在地区时不重建（每2秒刷新一次，重建会让按钮失去焦点）。
    if(checkedRegions().join('|')!==source.region||$('#regions input')?.type!=='radio')regions([source.region]);
    if(appliedSource!==source.id){setGpuCandidateValues();keepGpuModel(source.gpuModel,'源实例型号');form.elements.gpuCount.value=String(source.gpuCount);appliedSource=source.id;}
    updateGpuSelection();
    const models=selectedGpuModels().filter(Boolean),changed=!!models.length&&(models.length>1||gpuIdentity(models[0])!==gpuIdentity(source.gpuModel)||form.elements.gpuCount.value!==String(source.gpuCount));
    const text=source.id+' · '+source.region+' · '+source.gpuModel+' × '+source.gpuCount+'。地区固定为源实例所在地区；目标 GPU 型号和数量默认与源实例相同，可以更换。源实例只被读取，不会被改动。'
      +(changed?'已改为 '+models.join(' / ')+' × '+form.elements.gpuCount.value+'：克隆后的环境与源实例相同，请确认它能在这张卡上运行（例如 50 系列需要 CUDA 12.8 及以上，程序会检查）。':'');
    if($('#source-summary').textContent!==text)$('#source-summary').textContent=text;
  } else if(locked) {
    if(appliedSource&&form.elements.sourceId.value!==appliedSource){appliedSource=null;setGpuCandidateValues();updateGpuSelection();}
    $('#source-summary').textContent='请先同步并选择已关机的源实例；无法识别地区或型号的实例不可用于自动克隆。';
  }
  // 克隆只锁地区；源实例本身只被读取，程序不会改动它。
  form.elements.gpuModel.disabled=false;form.elements.gpuCount.disabled=false;
  form.elements.customGpuModel.disabled=form.elements.gpuModel.value!==CUSTOM_GPU_MODEL;
  form.elements.customGpuModel.required=form.elements.gpuModel.value===CUSTOM_GPU_MODEL;
  $$('input[name=region]').forEach(n=>n.disabled=locked);
  form.elements.sourceId.disabled=!locked;form.elements.sourceId.required=locked;
  $('#copy-disk-note').textContent=form.elements.copyDataDisk.checked?'克隆系统盘并复制数据盘，目标扩容至少等于源扩容。源实例和源数据盘只被读取，原样保留。':'仅克隆系统盘，数据盘文件不会自动复制。目标数据盘按填写的扩容配置；源实例和源数据盘原样保留。';
  renderBudget(options);
}
function renderBudget({ refreshIfStale = false } = {}) {
  const fields = $('#task-form').elements;
  const unit = cachedUnitPrice(), count = Number(fields.gpuCount.value);
  const hourly = scalePrice(unit, count);
  const total = scalePrice(hourly, fields.expectedHours.validity.valid ? fields.expectedHours.valueAsNumber : 0);
  renderPricing(unit, hourly, total, count);

  const node = $('#budget-status');
  let message, shortfall = false, queryBalance = false;
  if (!fields.balanceGuard.checked) message = '提交前余额检查已关闭。';
  else if (!fields.balanceReserve.validity.valid) message = '请填写有效的保留余额。';
  else {
    const reserve = fields.balanceReserve.valueAsNumber;
    // 与提交前余额检查一样，所需金额按千分元向上取整。缓存只包含 GPU 价格。
    const low = total ? Math.ceil((total.min + reserve) * 1000 - 1e-8) : null;
    const high = total ? Math.ceil((total.max + reserve) * 1000 - 1e-8) : null;
    const hasEstimate = Number.isSafeInteger(high);
    const scope = unit?.partial ? '已读地区的 ' : '';
    message = hasEstimate ? scope + 'GPU 费用加保留余额约 ' + priceRange(low / 1000, high / 1000) + '。' : '等待所选配置的费用估算。';
    const wallet = appState.wallet, snapshot = wallet?.snapshot;
    if (!wallet?.configured) message += '可在「AutoDL 账户」连接余额 Token。';
    else if (accountBusy === 'wallet-refresh' || wallet.status === 'refreshing') message += '正在查询余额…';
    else if (wallet.lastError) message += '余额查询失败，可手动刷新。';
    else if (!snapshot || wallet.stale) {
      message += snapshot ? '余额待更新。' : '尚未查询余额。';
      queryBalance = refreshIfStale && hasEstimate && !accountBusy
        && !$('#dashboard').classList.contains('hidden') && !accountDialog.open;
    } else {
      const includeVouchers = fields.includeVouchers.checked;
      const available = Math.round(snapshot.balance * 1000) + (includeVouchers ? Math.round(snapshot.vouchers * 1000) : 0);
      message += '可用余额 ' + money(available / 1000) + '（' + (includeVouchers ? '含' : '不含') + '代金券）。';
      if (hasEstimate && available < low) {
        message += '余额低于预估下限。';
        shortfall = true;
      } else if (hasEstimate && available < high) message += '区间内较高的价格可能超出余额。';
    }
  }
  node.classList.toggle('error', shortfall);
  if (node.textContent !== message) node.textContent = message;
  if (queryBalance) void refreshAccountWallet({ quiet: true });
}
function renderAccount() {
  const sync=appState.autodlInstances||{instances:[],checkedAt:null},rows=sync.instances||[],select=$('#task-form').elements.sourceId;
  const signature=JSON.stringify([rows,sync.checkedAt,sync.error,accountReady()]);
  if(signature!==instanceSignature) {
    instanceSignature=signature;const selected=select.value;
    const placeholder=new Option(sync.checkedAt?'请选择已关机的源实例':'请先同步 AutoDL 实例','');placeholder.disabled=true;
    const options=rows.map(i=>{const option=new Option(i.id+' · '+(i.region||'地区未知')+' · '+(i.gpuModel||'型号未知')+' × '+(i.gpuCount??'?')+' · '+i.status,i.id);option.disabled=!i.cloneable||!!sync.error||!accountReady();return option;});
    select.replaceChildren(placeholder,...options);select.value=options.some(o=>o.value===selected&&!o.disabled)?selected:'';
    $('#account-instances').innerHTML=rows.length?rows.map(i=>'<article class="instance-row"><div><strong>'+esc(i.gpuModel||'型号待核对')+' × '+esc(i.gpuCount??'?')+'</strong><span>'+esc(i.region||'地区待核对')+' · '+esc(i.status)+'</span><small>'+esc(i.id)+'</small>'+(i.reason?'<small class="instance-reason">'+esc(i.reason)+'</small>':'')+'</div><button type="button" class="button small" data-source="'+esc(i.id)+'"'+(!i.cloneable||sync.error||!accountReady()?' disabled':'')+'>用作克隆源</button></article>').join(''):'<p class="hint">'+(sync.checkedAt?'当前账号没有实例。':'登录并同步后显示实例，不会自动创建资源。')+'</p>';
  }
  $('#instances-status').textContent=sync.error?'同步失败：'+sync.error:sync.checkedAt?'最近同步 '+time(sync.checkedAt,true)+' · '+rows.length+' 个实例，点击同步更新平台状态。':'登录并同步后，可选择已关机实例进行同地区克隆。';
  const busy=!!accountBusy||!!appState.browser?.busy||!!browserAction;
  for(const id of ['sync-instances','refresh-sources']){const b=$('#'+id);b.disabled=busy||!accountReady();b.textContent=accountBusy==='instances'?'正在同步…':id==='sync-instances'?'同步实例':'同步实例列表';}
  const wallet=appState.wallet||{},s=wallet.snapshot;
  $('#wallet-balance').textContent=money(s?.balance);$('#wallet-vouchers').textContent=money(s?.vouchers);
  let walletStatus;
  if (accountBusy === 'wallet-refresh' || wallet.status === 'refreshing') walletStatus = '正在查询余额…';
  else if (wallet.lastError) walletStatus = '余额查询失败：' + wallet.lastError;
  else if (s) walletStatus = '最近查询 ' + time(s.checkedAt, true) + (wallet.stale ? ' · 余额可能已变动' : '');
  else walletStatus = wallet.configured ? 'Token 已连接，请查询余额。' : '余额 Token 尚未连接。';
  $('#wallet-status').textContent = walletStatus;
  const wf=$('#wallet-form'),storage=appState.credentialStorage;
  if(appState.wallet&&!walletSettingsLoaded){wf.elements.rememberToken.checked=!!wallet.rememberToken;walletSettingsLoaded=true;}
  wf.elements.token.required=!wallet.configured;
  wf.elements.token.placeholder=wallet.configured?'已配置，留空保留；填写可替换':'从 AutoDL 控制台 · 设置获取';
  $('#wallet-key-status').textContent=(wallet.configured?(wallet.rememberToken?'已配置 · 已加密记住':'已配置 · 仅本次服务使用'):'尚未配置')+(storage?' · '+storage.method:'');
  if(storage){for(const form of [wf,$('#settings-form')]){const field=form.elements.rememberToken||form.elements.rememberCredentials;field.disabled=!storage.available;if(!storage.available)field.checked=false;}}
  $('#refresh-wallet').disabled=!!accountBusy||!wallet.configured;$('#clear-wallet').disabled=!!accountBusy||!wallet.configured;
  $('#refresh-budget-wallet').disabled = !!accountBusy || !wallet.configured;
  $('#refresh-budget-wallet').title = wallet.configured ? '' : '请先连接余额 Token';
  $('#wallet-form button[type=submit]').disabled=!!accountBusy;
  updateAccountForm();
}
async function accountCommand(action, work, { quiet = false } = {}) {
  if(accountBusy)return;accountBusy=action;renderAccount();
  try{await work();}catch(error){if (!quiet) toast(error.message,true);}
  finally{accountBusy=null;await refresh();renderAccount();}
}
async function syncAccountInstances() {
  await accountCommand('instances',async()=>{const result=await api('/api/autodl/instances',{});appState.autodlInstances=result;renderAccount();toast('已同步 '+result.instances.length+' 个 AutoDL 实例');});
}
$('#sync-instances').addEventListener('click',()=>void syncAccountInstances());
$('#refresh-sources').addEventListener('click',()=>void syncAccountInstances());
const balancePreviewFields = new Set(['gpuModel', 'customGpuModel', 'gpuCount', 'region', 'sourceId',
  'expectedHours', 'balanceReserve', 'balanceGuard', 'includeVouchers']);
$('#task-form').addEventListener('input', () => renderBudget());
$('#task-form').addEventListener('change', ({ target }) => {
  updateAccountForm({ refreshIfStale: balancePreviewFields.has(target.name) });
});
$('#sync-unit-prices').addEventListener('click', async () => {
  if (unitPriceBusy || appState.gpuPriceSync) return;
  unitPriceBusy=true;
  unitPriceNotice='';
  renderBudget();
  let updatedPrices = false;
  try {
    const result=await api('/api/pricing/unit-prices', { preferredRegions: checkedRegions() });
    appState.gpuUnitPrices=result.cache;
    updatedPrices = result.updated.length > 0;
    const failed=result.failed.map(row=>row.region).join('、');
    unitPriceNotice=`已更新 ${result.updated.length} 个地区，用时 ${(result.elapsedMs/1000).toFixed(1)} 秒。`;
    if (failed) unitPriceNotice+=`${failed}未更新，有旧单价时继续显示原读取时间。`;
    if (result.interrupted) unitPriceNotice+=`同步提前结束。${result.interrupted}`;
  } catch (error) {
    unitPriceNotice=error.message;
  } finally {
    unitPriceBusy=false;
    renderBudget({ refreshIfStale: updatedPrices });
    await refresh();
  }
});
$('#wallet-form').addEventListener('submit',e=>{e.preventDefault();const f=e.target,value=f.elements.token.value,rememberToken=f.elements.rememberToken.checked;f.elements.token.value='';void accountCommand('wallet',async()=>{const result=await api('/api/wallet/token',{token:value,rememberToken});appState.wallet=result.wallet;walletSettingsLoaded=false;toast(rememberToken?'Token 已加密记住，余额已同步':'余额已同步；Token 仅在本次服务中使用');});});
function refreshAccountWallet({ quiet = false } = {}) {
  return accountCommand('wallet-refresh', async () => {
    const result = await api('/api/wallet/refresh', {});
    appState.wallet = result.wallet;
    if (!quiet) toast('余额已更新');
  }, { quiet });
}
for (const id of ['refresh-wallet', 'refresh-budget-wallet']) {
  $('#' + id).addEventListener('click', () => void refreshAccountWallet());
}
$('#clear-wallet').addEventListener('click',()=>void accountCommand('wallet',async()=>{const result=await api('/api/wallet/clear-token',{});appState.wallet=result.wallet;walletSettingsLoaded=false;$('#wallet-form').elements.token.value='';toast('余额 Token 已从内存及保存配置中清除');}));
function resetAccountState(){walletSettingsLoaded=false;instanceSignature=null;$('#wallet-form').reset();}
$('#account-instances').addEventListener('click', event => {
  const button = event.target.closest('[data-source]');
  if (!button || button.disabled) return;
  accountDialog.close();
  showView('dashboard');
  $('[data-mode=clone]').click();
  const source = $('#task-form').elements.sourceId;
  source.value = button.dataset.source;
  updateAccountForm({ refreshIfStale: true });
  source.focus({ preventScroll: true });
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  $('#live-source-fields').scrollIntoView({ block: 'center', behavior: reduceMotion ? 'auto' : 'smooth' });
});
window.addEventListener('appstatechange',renderAccount);
// 状态轮询只更新显示。第一次加载可按需查询余额，之后由页面切换和表单操作触发。
window.addEventListener('appstatechange', () => renderBudget({ refreshIfStale: true }), { once: true });
renderAccount();
