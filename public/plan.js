import { collectProjectFiles } from './project-files.js';
// AI 选卡：DeepSeek 结合 GPU 知识库与型号目录给出每张卡的结论，信息不够时先追问；程序核验后由用户确认，再填入新建任务。
// 没有 Key 时可以用规则估算（旧版的确定性规则），结果只作参考。
const planForm = $('#plan-form'), answersForm = $('#plan-answers');
const planFolder = $('#plan-folder'), planFolderButton = $('#plan-folder-button');
let selectedFolderLabel = '';
let planBusy = false, projectLoading = false, lastPlan = null, pendingAsk = null, inputRevision = 0, fillRevision = 0;
const PLAN_STATUS = { ok: ['可用', ''], warn: ['有风险', 'warning'], check: ['需核对', 'neutral'], excluded: ['不满足', 'error'] };
const planSource = s => s === 'model' ? '<span class="badge warning">模型补充</span>' : s === 'estimate' ? '<span class="badge neutral">估算</span>' : '<span class="badge">规则</span>';
const aiReady = () => !!appState.ai?.ready && appState.ai.provider === 'deepseek';
function renderPlanControls() {
  const ready = aiReady();
  $('#plan-setup').classList.toggle('hidden', ready);
  $('#plan-consent').classList.toggle('hidden', !ready);
  $('#plan-submit').disabled = planBusy || projectLoading || !ready;
  $('#plan-rules').disabled = planBusy || projectLoading;
  planFolder.disabled = planFolderButton.disabled = planBusy || projectLoading;
  $('#plan-folder-clear').disabled = planBusy || projectLoading;
  planForm.elements.projectText.disabled = projectLoading;
  $('#plan-cancel').disabled = !planBusy;
  for (const button of answersForm.querySelectorAll('button')) button.disabled = planBusy || projectLoading;
}
// 页面输入：问答轮次与补充回答在“继续分析”时一起发送；改了资料或需求则重新开始。
function planInput(extra = {}) {
  return { request: planForm.elements.request.value, projectText: planForm.elements.projectText.value, gpuCount: planForm.elements.gpuCount.value === 'auto' ? 'auto' : Number(planForm.elements.gpuCount.value),
    consent: planForm.elements.consent.checked, answers: [], round: 0, ...extra };
}
async function runAdvice(data) {
  if (planBusy || projectLoading) return;
  if (!data.request.trim() && !data.projectText.trim()) { toast('请写下你要做什么，或粘贴项目资料', true); return; }
  const consent = planForm.elements.consent.checked;
  if (!consent) { toast('请先勾选同意把本次文本发送给 DeepSeek 分析', true); return; }
  const revision = inputRevision;
  planBusy = true; renderPlanControls();
  $('#plan-status').textContent = '正在请求 DeepSeek；资源监测继续运行。';
  try {
    const result = await api('/api/plan/advise', { ...data, consent });
    if (revision !== inputRevision) { $('#plan-status').textContent = '资料已变更，请重新分析；上次结果未采用。'; return; }
    if (result.status === 'need_info') { pendingAsk = { ...data }; renderQuestions(result); $('#plan-status').textContent = 'AI 需要先确认几件事，回答后继续分析。'; }
    else { pendingAsk = null; $('#plan-questions').hidden = true; renderAdvice(result, data); $('#plan-status').textContent = '分析完成。结论待你确认，没有创建任务。'; }
  } catch (error) { $('#plan-status').textContent = error.message; toast(error.message, true); }
  finally { planBusy = false; renderPlanControls(); }
}
function renderQuestions(result) {
  const panel = $('#plan-questions'); panel.hidden = false;
  answersForm.innerHTML = '<h2>AI 想先确认几件事</h2>' + (result.summary ? '<p class="hint">' + esc(result.summary) + '</p>' : '') +
    result.questions.map((q, i) => '<fieldset class="plan-question"><legend>' + esc(q.question) + '</legend>' +
      (q.options.length ? '<div class="plan-options">' + q.options.map(o => '<label><input type="radio" name="q' + i + '" value="' + esc(o) + '">' + esc(o) + '</label>').join('') + '</div>' : '') +
      '<input name="t' + i + '" maxlength="300" placeholder="' + (q.options.length ? '或自己填写' : '请填写') + '"></fieldset>').join('') +
    '<p class="hint">回答会和资料一起再发给 DeepSeek（再计费一次）。不想回答可以跳过，AI 会说明它的假设。</p>' +
    '<div class="ai-actions"><button class="button primary" type="submit">继续分析</button><button class="button small" type="button" data-plan-skip>跳过，直接给结论</button></div>';
  answersForm.dataset.questions = JSON.stringify(result.questions.map(q => q.question));
  renderPlanControls();
  panel.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}
answersForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!pendingAsk) return;
  const asked = JSON.parse(answersForm.dataset.questions || '[]');
  const answers = asked.map((question, i) => ({ question, answer: (answersForm.elements['t' + i]?.value || '').trim() || answersForm.querySelector('[name="q' + i + '"]:checked')?.value || '' })).filter(a => a.answer);
  if (!answers.length) { toast('请至少回答一个问题，或点“跳过”', true); return; }
  void runAdvice({ ...pendingAsk, answers: [...pendingAsk.answers, ...answers].slice(-9), round: pendingAsk.round + 1 });
});
answersForm.addEventListener('click', event => {
  if (!event.target.closest('[data-plan-skip]') || !pendingAsk) return;
  void runAdvice({ ...pendingAsk, skip: true });
});
const vramText = g => g.vramGB ? g.vramGB + 'GB' : '显存未知';
const stockText = g => g.regions.map(r => esc(r.region) + ' ' + (Number.isInteger(r.available) ? esc(r.available) + '/' + esc(r.total ?? '?') : '?') + (r.disabled ? '（不可选）' : '')).join('<br>');
const catalogNote = at => at ? '型号目录同步于 ' + time(at, true) + '（' + sinceText(at) + '），括号内是当时的空闲/总数，不是实时库存。' : '还没有同步 AutoDL 型号目录：请先在“资源监测”页登录并点“同步 AutoDL 型号”。';
function understandingRows(u, need) {
  const rows = [['要跑的模型', [u.model, u.paramsB ? u.paramsB + 'B' : ''].filter(Boolean).join(' · ')],
    ['任务', { infer: '推理', lora: 'LoRA 微调', qlora: 'QLoRA 微调', full: '全参数微调', train: '从头训练', other: '其他', unknown: '未知' }[u.task]],
    ['精度 / 量化', u.precision], ['框架', u.framework], ['PyTorch', u.torch], ['CUDA', u.cuda], ['Python', u.python], ['特性', u.features.join('、')],
    ['资料中的卡数', u.gpuCountNeeded], ['每卡所需显存', need ? need.gb + 'GB（' + (need.basis === 'stated' ? '资料写明' : '估算') + '）' : '未知']].filter(([, v]) => v !== null && v !== undefined && v !== '');
  const quotes = u.evidence.map(e => '<li><code>' + esc(e.quote) + '</code> ' + (e.file ? '<small>' + esc(e.file) + ':L' + esc(e.line) + '</small> ' : '') + (e.verified ? '<span class="badge">原文已核对</span>' : '<span class="badge warning">未在资料中找到</span>') + '</li>').join('');
  return '<table class="plan-table"><tbody>' + rows.map(([k, v]) => '<tr><th>' + esc(k) + '</th><td>' + esc(v) + (['PyTorch', 'CUDA', 'Python'].includes(k) ? (u.firm?.[k === 'PyTorch' ? 'torch' : k.toLowerCase()] ? '（资料要求）' : '（AI 推断，需核对）') : '') + '</td></tr>').join('') + '</tbody></table>' +
    (u.vramNote ? '<p class="hint">AI 的显存说明：' + esc(u.vramNote) + '</p>' : '') + (quotes ? '<details><summary>AI 引用的原文（' + esc(u.evidence.length) + '）</summary><ul class="plan-quotes">' + quotes + '</ul></details>' : '');
}
function usableRegions(gpu) {
  return gpu.regions.filter(r => !r.disabled && appState.regions?.includes(r.region)).map(r => r.region);
}
function canFillGpu(gpu) {
  const count = String(lastPlan?.gpuCount);
  const options = Array.from($('#task-form').elements.gpuCount.options);
  return !!gpu && ['ok', 'warn'].includes(gpu.verdict ?? gpu.status) && usableRegions(gpu).length > 0
    && options.some(option => option.value === count && !option.disabled);
}
function adviceRows(list, pick) {
  return list.map(g => {
    const [label, style] = PLAN_STATUS[g.verdict], [aiLabel] = g.aiVerdict ? PLAN_STATUS[g.aiVerdict] : ['—'];
    const checks = g.checks.map(c => '<li>' + esc(c.reason) + (c.sources.length ? ' <small>出处：' + c.sources.map(s => esc(s.title)).join('；') + '</small>' : '') + '</li>').join('');
    return '<tr><td><strong>' + esc(g.model) + '</strong><small>' + esc([g.arch && g.arch + ' sm_' + g.sm, vramText(g)].filter(Boolean).join(' · ')) + '</small></td>' +
      '<td><span class="badge ' + style + '">' + label + '</span>' + (g.changed ? '<small>AI 原判：' + esc(aiLabel) + '</small>' : '') + '</td><td>' + stockText(g) + '</td>' +
      '<td>' + (g.aiReason ? '<p>' + esc(g.aiReason) + '</p>' : '') + (checks ? '<ul class="plan-checks">' + checks + '</ul>' : '') + '</td>' +
      (pick ? '<td>' + (!canFillGpu(g) ? '' : '<button type="button" class="button small" data-plan-pick="' + esc(g.model) + '">填入新建任务</button>') + '</td>' : '') + '</tr>';
  }).join('');
}
function renderAdvice(plan, sent) {
  lastPlan = { kind: 'ai', gpus: plan.gpus.map(g => ({ model: g.model, regions: g.regions, imageHint: plan.imageHints[g.model] || null, status: g.verdict })), gpuCount: plan.configuration.gpuCount };
  const panel = $('#plan-results'); panel.hidden = false;
  const usable = plan.gpus.filter(g => g.verdict !== 'excluded'), excluded = plan.gpus.filter(g => g.verdict === 'excluded');
  const rec = plan.recommendation, meta = plan.meta || {};
  panel.innerHTML = '<h2>AI 选卡结果 · 待你确认</h2>' +
    (plan.summary ? '<p class="ai-summary">' + esc(plan.summary) + '</p>' : '') +
    (rec ? '<div class="plan-recommend"><span class="eyebrow">推荐</span><strong>' + esc(rec.model) + ' · ' + esc(plan.configuration.gpuCount) + ' 张</strong><p>' + esc(rec.why) + '</p>' +
      (canFillGpu(lastPlan.gpus.find(g => g.model === rec.model)) ? '<button type="button" class="button primary small" data-plan-pick="' + esc(rec.model) + '">填入新建任务</button>' : '') + '</div>' : '<p class="notice">没有型号能判为“可用”或“有风险”，见下表原因。</p>') +
    '<p class="hint">卡数：' + esc(plan.configuration.gpuCount) + ' 张（' + (plan.configuration.mode === 'ai' ? 'AI 建议' : '用户指定') + '）' + (plan.configuration.why ? ' · ' + esc(plan.configuration.why) : '') + '</p>' +
    (plan.notices || []).map(n => '<p class="notice">' + esc(n) + '</p>').join('') +
    '<p class="hint">' + esc(meta.model || 'DeepSeek') + ' · ' + esc(((meta.elapsedMs || 0) / 1000).toFixed(1)) + ' 秒' + (meta.usage?.total_tokens ? ' · ' + esc(meta.usage.total_tokens) + ' Token（服务商返回）' : '') + ' · GPU 知识库查证于 ' + esc(plan.knowledgeChecked) + '</p>' +
    '<div class="ai-result-section"><h3>AI 对需求的理解</h3>' + understandingRows(plan.understanding, plan.vramNeed) +
    (plan.assumptions.length ? '<p class="hint">AI 的假设：' + plan.assumptions.map(esc).join('；') + '</p>' : '') + (plan.warnings.length ? '<p class="hint">提醒：' + plan.warnings.map(esc).join('；') + '</p>' : '') + '</div>' +
    '<div class="ai-result-section"><h3>可以等待的型号</h3><p class="hint">' + esc(catalogNote(plan.catalogCheckedAt)) + ' 一个任务只等一种型号；想同时等多种，请分别建任务，两边都创建成功会各自计费。“结论”是程序核验后的结果，与 AI 原判不同时会注明。</p>' +
    (usable.length ? '<table class="plan-table"><thead><tr><th>型号</th><th>结论</th><th>各地区空闲/总数</th><th>原因与核验</th><th></th></tr></thead><tbody>' + adviceRows(usable, true) + '</tbody></table>' : '<p class="notice">目录中没有可用或有风险的型号。</p>') +
    (excluded.length ? '<details><summary>不满足条件的型号（' + esc(excluded.length) + '）</summary><table class="plan-table"><tbody>' + adviceRows(excluded, false) + '</tbody></table></details>' : '') + '</div>' +
    '<div class="ai-result-section"><h3>拿到实例后的检查</h3><p class="hint">在实例终端里运行，核对型号、显存、驱动与 PyTorch 能否使用这张卡。克隆到其他型号前，也可在源实例运行第二条，把输出贴回上方再分析一次。本工具不会替你执行。</p><pre class="plan-commands">' +
    plan.setupCommands.map(esc).join('\n') + '</pre></div>' +
    '<p class="notice">AI 选卡只读取你提交的文本和本机保存的型号目录。填入后，请核对配置并启动任务。点击自动创建或自动克隆的启动按钮即授权该任务按 AutoDL 实际报价执行。提交前程序会核对库存、驱动、价格与镜像。</p>';
  panel.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}
// ---- 没有 Key 时的规则估算（旧版确定性规则，只作参考） ----
function ruleConstraints(rows) {
  if (!rows.length) return '<p class="hint">资料里没有读出版本或显存要求，下面只按型号本身判断。</p>';
  return '<table class="plan-table"><thead><tr><th>条件</th><th>读到的值</th><th>来源</th><th>原文依据</th></tr></thead><tbody>' + rows.map(r =>
    '<tr><td>' + esc(r.label) + '</td><td><strong>' + esc(r.value) + '</strong>' + (r.ambiguous ? ' <span class="badge warning">待确认</span>' : '') + (r.note ? '<small>' + esc(r.note) + '</small>' : '') +
    '</td><td>' + planSource(r.source) + '</td><td>' + (r.evidence || []).map(e => '<code>' + esc(e) + '</code>').join('') + '</td></tr>').join('') + '</tbody></table>';
}
function ruleRows(list, pick) {
  return list.map(g => {
    const [label, style] = PLAN_STATUS[g.status];
    return '<tr><td><strong>' + esc(g.model) + '</strong><small>' + esc([g.arch && g.arch + ' sm_' + g.sm, vramText(g)].filter(Boolean).join(' · ')) + '</small></td>' +
      '<td><span class="badge ' + style + '">' + label + '</span></td><td>' + stockText(g) + '</td><td>' + (g.reasons.length ? g.reasons.map(esc).join('<br>') : '满足已读出的条件') + '</td>' +
      (pick ? '<td>' + (!canFillGpu(g) ? '' : '<button type="button" class="button small" data-plan-pick="' + esc(g.model) + '">填入新建任务</button>') + '</td>' : '') + '</tr>';
  }).join('');
}
function renderRules(plan, sent) {
  lastPlan = { kind: 'rules', gpus: plan.gpus, gpuCount: sent.gpuCount };
  const panel = $('#plan-results'); panel.hidden = false;
  const usable = plan.gpus.filter(g => g.status !== 'excluded'), excluded = plan.gpus.filter(g => g.status === 'excluded');
  panel.innerHTML = '<h2>规则估算 · 只作参考</h2><p class="notice">这是没有 AI 时的规则估算：只认识常见写法，可能读错推理/训练、漏读版本要求。建议在下方填写 DeepSeek Key 后用“AI 分析并选卡”。</p>' +
    (plan.notices || []).map(n => '<p class="notice">' + esc(n) + '</p>').join('') +
    '<div class="ai-result-section"><h3>读出的条件</h3>' + ruleConstraints(plan.constraints) + '</div>' +
    '<div class="ai-result-section"><h3>可以等待的型号</h3><p class="hint">' + esc(catalogNote(plan.catalogCheckedAt)) + '</p>' +
    (usable.length ? '<table class="plan-table"><thead><tr><th>型号</th><th>结论</th><th>各地区空闲/总数</th><th>原因</th><th></th></tr></thead><tbody>' + ruleRows(usable, true) + '</tbody></table>' : '<p class="notice">目录中没有满足条件的型号。</p>') +
    (excluded.length ? '<details><summary>不满足条件的型号（' + esc(excluded.length) + '）</summary><table class="plan-table"><tbody>' + ruleRows(excluded, false) + '</tbody></table></details>' : '') + '</div>' +
    '<div class="ai-result-section"><h3>拿到实例后的检查</h3><pre class="plan-commands">' + plan.setupCommands.map(esc).join('\n') + '</pre></div>';
}
$('#plan-rules').addEventListener('click', async () => {
  if (planBusy || projectLoading) return;
  const data = planInput(), revision = inputRevision;
  const automatic = data.gpuCount === 'auto';
  if (automatic) data.gpuCount = 1;
  if (!data.request.trim() && !data.projectText.trim()) { toast('请写下你要做什么，或粘贴项目资料', true); return; }
  planBusy = true; renderPlanControls(); $('#plan-status').textContent = '正在按规则估算……';
  try { const plan = await api('/api/plan', { request: data.request, projectText: data.projectText, gpuCount: data.gpuCount }); if (revision !== inputRevision) return; if (automatic) plan.notices.unshift('规则估算不会自动选卡数，本次按 1 张卡估算；可手动指定卡数后重算。'); $('#plan-questions').hidden = true; renderRules(plan, data); $('#plan-status').textContent = '规则估算完成，只作参考，没有创建任务。'; }
  catch (error) { $('#plan-status').textContent = error.message; toast(error.message, true); }
  finally { planBusy = false; renderPlanControls(); }
});
planForm.addEventListener('submit', event => { event.preventDefault(); pendingAsk = null; void runAdvice(planInput()); });
$('#plan-cancel').addEventListener('click', async () => {
  try { await api('/api/ai/cancel', {}); $('#plan-status').textContent = '已请求取消等待；已发送的请求可能仍由服务商计费。'; }
  catch (error) { toast(error.message, true); }
});
// ---- 填入新建任务 ----
$('#plan-results').addEventListener('click', async event => {
  const button = event.target.closest('[data-plan-pick]');
  if (!button || !lastPlan) return;
  const gpu = lastPlan.gpus.find(g => g.model === button.dataset.planPick);
  if (!canFillGpu(gpu)) { toast('该配置没有可选地区或卡数，请重新确认选卡建议', true); return; }
  const revision = ++fillRevision, planRevision = inputRevision;
  const selected = usableRegions(gpu), count = String(lastPlan.gpuCount);
  if (currentMode !== 'create') $('[data-mode="create"]').click();
  $('[data-view="dashboard"]').click();
  regions(selected);
  setGpuCandidateValues();
  keepGpuModel(gpu.model, lastPlan.kind === 'ai' ? 'AI 选卡' : '规则估算');
  const form = $('#task-form');
  form.elements.gpuCount.value = count;
  form.elements.gpuModel.dispatchEvent(new Event('change'));
  const imageRevision = window.getImagePlanRevision();
  if (!gpu.imageHint || imageRevision === null) { toast('已填入 ' + gpu.model + ' 与地区，请核对镜像选择'); return; }
  const current = () => revision === fillRevision && planRevision === inputRevision && window.getImagePlanRevision() === imageRevision
    && selectedGpuModels().length === 1 && selectedGpuModel() === gpu.model && form.elements.gpuCount.value === count && selected.every(region => checkedRegions().includes(region))
    && selected.length === checkedRegions().length;
  toast('已填入 ' + gpu.model + '，正在读取官方镜像菜单……');
  try {
    const result = await api('/api/plan/image', { hint: gpu.imageHint });
    if (!current()) return;
    if (!result.complete) {
      const reason = result.levels.find(level => !level.label)?.reason || '请手动选镜像';
      toast('型号已填入。' + reason + '，请核对镜像选择', true);
      return;
    }
    const filled = window.applyImagePlan(result, imageRevision);
    toast(filled ? '已填入 ' + gpu.model + ' 与镜像 ' + result.path.join(' / ') + '，请核对后授权提交' : '型号已填入，请核对镜像选择', !filled);
  } catch (error) {
    if (current()) toast('型号已填入。读取镜像失败：' + error.message, true);
  }
});
function invalidatePlan() {
  inputRevision++; planForm.elements.consent.checked = false; pendingAsk = null; lastPlan = null;
  $('#plan-questions').hidden = true; $('#plan-results').hidden = true;
}
function showFolderSelection(label) {
  const selection = $('#plan-folder-selection');
  selection.textContent = selection.title = label;
}
planFolderButton.addEventListener('click', () => planFolder.click());
planFolder.addEventListener('change', async () => {
  const files = planFolder.files;
  if (!files?.length || planBusy || projectLoading) return;
  const folderName = files[0].webkitRelativePath?.match(/^([^/]+)\//)?.[1];
  invalidatePlan(); projectLoading = true; renderPlanControls();
  showFolderSelection(folderName ? '正在整理：' + folderName : '正在整理文件夹…');
  $('#plan-project-summary').hidden = false;
  $('#plan-folder-status').textContent = '正在本地整理文件，尚未发送……';
  try {
    const result = await collectProjectFiles(files), s = result.stats;
    planForm.elements.projectText.value = result.text;
    $('#plan-folder-status').textContent = '已从 ' + s.selected + ' 个文件整理 ' + s.used + ' 份文本' + (s.weightCount ? '、' + s.weightCount + ' 份权重元数据' : '') + '，共 ' + result.text.length + '/24000 字符；' + s.partial + ' 份只摘录部分内容，跳过 ' + s.skipped + ' 个文件、' + s.tooLarge + ' 个过大文件、' + s.unreadable + ' 个读取失败文件。请检查下方实际发送的资料。';
    $('#plan-project-files ul').innerHTML = result.files.map(f => '<li><code>' + esc(f.path) + '</code><span>' + esc(f.lines) + (f.partial ? '（节选）' : '') + '</span></li>').join('');
    selectedFolderLabel = folderName ? '已选择：' + folderName : '已选择文件夹';
    showFolderSelection(selectedFolderLabel);
    $('#plan-status').textContent = '项目资料已在本机整理，尚未发送或分析。';
    toast('资料已整理，请检查后再分析');
  } catch (error) {
    showFolderSelection(selectedFolderLabel || '文件夹未整理');
    $('#plan-folder-status').textContent = error.message + '；原有资料已保留。'; toast(error.message, true);
  } finally {
    // 重置原生输入以允许重选同一目录，页面继续显示本机已整理的文件夹。
    projectLoading = false; planFolder.value = ''; renderPlanControls();
  }
});
$('#plan-folder-clear').addEventListener('click', () => {
  if (planBusy || projectLoading) return;
  planForm.elements.projectText.value = ''; invalidatePlan(); $('#plan-project-summary').hidden = true;
  selectedFolderLabel = ''; showFolderSelection('未选择文件夹');
  $('#plan-project-files ul').innerHTML = ''; $('#plan-status').textContent = '项目资料已清除。';
});
for (const name of ['request', 'projectText', 'gpuCount']) planForm.elements[name].addEventListener('input', () => {
  invalidatePlan();
  if (name === 'projectText' && !$('#plan-project-summary').hidden) $('#plan-folder-status').textContent = '资料已手动修改，以文本框里的实际内容为准；文件清单仅记录最初摘录的位置。';
});
window.addEventListener('appstatechange', renderPlanControls);
renderPlanControls();
