'use strict';
// DeepSeek 连接设置：Key 只发给本机后台，保存不调用模型。
let aiSettingsLoaded = false, aiSettingsDirty = false;
const aiSettingsForm = $('#ai-settings-form');
function aiHint() {
  const preset = (appState.aiProviders || []).find(p => p.id === 'deepseek');
  $('#ai-provider-hint').textContent = preset?.hint || '';
}
function aiShowSettings(settings) {
  // 本版只接 DeepSeek：旧配置里是其他接口时按 DeepSeek 默认值显示，保存后改用 DeepSeek（需重新填写 Key）。
  const preset = (appState.aiProviders || []).find(p => p.id === 'deepseek') || {};
  const deepseek = settings.provider === 'deepseek';
  aiSettingsForm.elements.enabled.checked = deepseek && !!settings.enabled;
  aiSettingsForm.elements.baseUrl.value = deepseek ? settings.baseUrl || '' : preset.baseUrl || '';
  aiSettingsForm.elements.model.value = deepseek ? settings.model || '' : preset.model || '';
  aiSettingsForm.elements.timeoutSeconds.value = settings.timeoutSeconds ?? 90;
  aiSettingsForm.elements.maxTokens.value = settings.maxTokens ?? 4096;
  aiSettingsForm.elements.rememberKey.checked = !!settings.rememberKey;
  aiSettingsForm.elements.apiKey.value = '';
  aiHint();
}
function aiRenderState(force = false) {
  if (!appState.ai) return;
  const settings = appState.ai;
  if (!aiSettingsLoaded || force) { aiShowSettings(settings); aiSettingsLoaded = true; aiSettingsDirty = false; }
  const storage=appState.credentialStorage;
  if(storage){aiSettingsForm.elements.rememberKey.disabled=!storage.available;if(!storage.available)aiSettingsForm.elements.rememberKey.checked=false;$('#ai-storage-hint').textContent=storage.available?'记住后由 '+storage.method+' 加密保护，下次自动恢复为已配置；真实 Key 不回填页面。不勾选则仅在本次服务中使用。':'此系统尚无可用的安全凭据存储，Key 仅在本次服务内存中使用。';}
  const other = settings.provider !== 'deepseek';
  $('#ai-status').textContent = settings.busy ? '分析中' : settings.ready && !other ? '已配置 · 按需调用' : other && settings.enabled ? '请改用 DeepSeek' : settings.enabled ? '等待 API Key' : '未启用 · 核心功能可用';
  $('#ai-key-status').textContent = other && settings.hasKey ? '之前保存的是其他接口的 Key；本版只支持 DeepSeek，请填写 DeepSeek 的 Key 后保存。'
    : settings.hasKey ? (settings.rememberKey ? '已记住本机 Key，接口不会回显原文。' : 'Key 仅在本次服务运行期间保存，重启后需重新填写。') : '尚未配置 API Key。';
  if (settings.notice) $('#plan-status').textContent = settings.notice;
}
window.addEventListener('appstatechange', () => aiRenderState());
window.aiRenderState = aiRenderState;
aiSettingsForm.addEventListener('input', () => { aiSettingsDirty = true; });
aiSettingsForm.addEventListener('submit', async event => {
  event.preventDefault();
  const button = aiSettingsForm.querySelector('button[type="submit"]'); button.disabled = true;
  const data = Object.fromEntries(new FormData(aiSettingsForm));
  data.provider = 'deepseek'; data.enabled = aiSettingsForm.elements.enabled.checked; data.rememberKey = aiSettingsForm.elements.rememberKey.checked;
  try {
    const saved = await api('/api/ai/settings', data); appState.ai = saved.ai; aiRenderState(true);
    window.dispatchEvent(new Event('appstatechange'));
    toast(saved.ai.ready ? 'DeepSeek 设置已保存，未调用模型' : 'AI 已停用；核心功能仍可使用');
  } catch (error) { toast(error.message, true); }
  finally { aiSettingsForm.elements.apiKey.value = ''; button.disabled = false; }
});
$('#ai-clear-key').addEventListener('click', async () => {
  try {
    const cleared = await api('/api/ai/clear-key', {}); appState.ai = cleared.ai; aiRenderState(true);
    window.dispatchEvent(new Event('appstatechange'));
    toast('API Key 已清除，AI 已停用；核心功能仍可使用');
  } catch (error) { toast(error.message, true); }
});
aiRenderState();
