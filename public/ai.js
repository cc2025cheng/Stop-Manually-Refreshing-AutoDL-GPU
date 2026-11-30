'use strict';
// 选卡和客服共用连接设置，保存只更新本机配置。
const aiSettingsDialog = $('#ai-settings-dialog');
const aiSettingsForm = $('#ai-settings-form');
const aiSave = aiSettingsForm.querySelector('button[type="submit"]');
const aiClear = $('#ai-clear-key');
let aiSettingsLoaded = false;

function aiShowSettings(settings) {
  const preset = (appState.aiProviders || []).find(p => p.id === 'deepseek') || {};
  const deepseek = settings.provider === 'deepseek';
  aiSettingsForm.elements.enabled.checked = deepseek && !!settings.enabled;
  aiSettingsForm.elements.baseUrl.value = deepseek ? settings.baseUrl || '' : preset.baseUrl || '';
  aiSettingsForm.elements.model.value = (deepseek ? settings.model : preset.model) || preset.model || 'deepseek-flash';
  aiSettingsForm.elements.timeoutSeconds.value = settings.timeoutSeconds ?? 90;
  aiSettingsForm.elements.maxTokens.value = settings.maxTokens ?? 4096;
  aiSettingsForm.elements.rememberKey.checked = !!settings.rememberKey;
  aiSettingsForm.elements.apiKey.value = '';
  $('#ai-provider-hint').textContent = preset.hint || '';
}

function aiRenderState(force = false) {
  const settings = appState.ai;
  if (!settings) return;
  if (!aiSettingsLoaded || force) {
    aiShowSettings(settings);
    aiSettingsLoaded = true;
  }
  const storage = appState.credentialStorage;
  if (storage) {
    aiSettingsForm.elements.rememberKey.disabled = !storage.available;
    if (!storage.available) aiSettingsForm.elements.rememberKey.checked = false;
    $('#ai-storage-hint').textContent = storage.available
      ? '勾选后由 ' + storage.method + ' 加密保存在本机，重启后可继续使用。'
      : '此系统的 Key 仅在本次服务运行期间使用。';
  }
  $('#ai-status').textContent = settings.busy ? '分析中' : settings.ready ? '已配置' : '未启用';
  $('#ai-key-status').textContent = settings.hasKey
    ? (settings.rememberKey ? '本机已记住 Key。留空可保留现有 Key。' : '本次服务已配置 Key。留空可保留现有 Key。')
    : '尚未配置 API Key。';
  if (settings.notice) $('#plan-status').textContent = settings.notice;
}

function aiApplySettings(settings) {
  appState.ai = settings;
  aiRenderState(true);
  window.dispatchEvent(new Event('appstatechange'));
}

function aiLockSettings(locked) {
  aiSave.disabled = locked;
  aiClear.disabled = locked;
}

window.addEventListener('appstatechange', () => aiRenderState());
window.aiRenderState = aiRenderState;
for (const button of $$('[data-ai-settings]')) {
  button.addEventListener('click', () => {
    aiRenderState(true);
    aiSettingsDialog.showModal();
  });
}
aiSettingsDialog.addEventListener('close', () => {
  aiSettingsForm.elements.apiKey.value = '';
  placeToast();
});

aiSettingsForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (aiSave.disabled) return;
  const data = Object.fromEntries(new FormData(aiSettingsForm));
  data.provider = 'deepseek';
  data.enabled = aiSettingsForm.elements.enabled.checked;
  data.rememberKey = aiSettingsForm.elements.rememberKey.checked;
  aiLockSettings(true);
  try {
    const saved = await api('/api/ai/settings', data);
    aiApplySettings(saved.ai);
    aiSettingsDialog.close();
    toast('DeepSeek 设置已保存');
  } catch (error) {
    toast(error.message, true);
  } finally {
    aiSettingsForm.elements.apiKey.value = '';
    aiLockSettings(false);
  }
});

aiClear.addEventListener('click', async () => {
  if (aiClear.disabled) return;
  aiLockSettings(true);
  try {
    const cleared = await api('/api/ai/clear-key', {});
    aiApplySettings(cleared.ai);
    toast('API Key 已清除');
  } catch (error) {
    toast(error.message, true);
  } finally {
    aiLockSettings(false);
  }
});
aiRenderState();
