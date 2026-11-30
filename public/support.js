import { prepareSupportImage, SUPPORT_MAX_IMAGES, supportImageQuestion } from './support-image.js';

const supportForm = $('#support-form');
const supportInput = $('#support-question');
const supportSend = $('#support-send');
const supportCancel = $('#support-cancel');
const supportNew = $('#support-new');
const supportStatus = $('#support-status');
const supportError = $('#support-error');
const supportThread = $('#support-thread');
const supportMessages = $('#support-messages');
const supportEmpty = $('#support-empty');
const supportFile = $('#support-file');
const supportAttach = $('#support-attach');
const supportAttachment = $('#support-attachment');
const supportImageCount = $('#support-image-count');
const supportImageList = $('#support-image-list');
const supportImageModel = $('#support-image-model');
const supportHistoryOpen = $('#support-history-open');
const supportHistoryDialog = $('#support-history-dialog');
const supportHistoryList = $('#support-history-list');
const supportHistoryEmpty = $('#support-history-empty');
const supportHistoryKey = 'autodl-support-history-v1';
const maxSavedConversations = 20;
const maxSavedTurns = 20;
const sourceBase = 'https://github.com/cc2025cheng/Stop-Manually-Refreshing-AutoDL-GPU/blob/main/docs/';
const sourcePrefixes = ['USER_GUIDE.md#', 'AI_ASSISTANT.md#'].map(file => sourceBase + file);
const formatHistoryDate = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
let supportArchive = { activeId: null, conversations: [] };
let supportActiveId = null;
let supportTurns = [];
const supportImages = [];
let supportPending = null;
let preparingImages = false;

// 单图版后台仍在运行时也会读取新版页面。后端报告上限后再启用多图。
const supportImageLimit = () => appState.ai?.supportMaxImages ?? 1;

function renderSupport() {
  const settings = appState.ai;
  const busy = !!supportPending || !!settings?.supportBusy;
  supportStatus.textContent = busy ? '正在等待 DeepSeek 回复…' : settings?.supportReady ? 'DeepSeek 已配置'
    : settings ? '请先配置 DeepSeek' : '正在连接本机服务…';
  const count = supportImages.length;
  const limit = supportImageLimit();
  supportSend.disabled = busy || preparingImages || !settings?.supportReady
    || (count ? !settings.supportImages || count > limit : !supportInput.value.trim());
  supportAttach.disabled = busy || preparingImages || !settings?.supportImages || count >= limit;
  supportAttach.textContent = preparingImages ? '正在处理截图…' : '添加截图';
  supportImageModel.hidden = !settings || !!settings.supportImages;
  const countLabel = `${count} / ${limit} 张截图`;
  if (supportImageCount.textContent !== countLabel) supportImageCount.textContent = countLabel;
  for (const button of supportImageList.querySelectorAll('button')) button.disabled = !!supportPending || preparingImages;
  supportCancel.hidden = !supportPending;
  supportInput.readOnly = !!supportPending;
  supportNew.disabled = supportHistoryOpen.disabled = !!supportPending || preparingImages;
  supportNew.hidden = supportMessages.childElementCount === 0;
  supportEmpty.hidden = !supportNew.hidden;
}

function showSupportError(message = '') {
  supportError.textContent = message;
  supportError.hidden = !message;
}

function renderSupportImages() {
  supportAttachment.hidden = !supportImages.length;
  supportImageList.replaceChildren(...supportImages.map((image, index) => {
    const item = document.createElement('li');
    const preview = document.createElement('img');
    preview.alt = `待发送截图 ${index + 1}`;
    preview.src = image;
    const controls = document.createElement('div');
    controls.className = 'support-image-controls';
    const label = document.createElement('span');
    label.className = 'hint';
    label.textContent = `截图 ${index + 1}`;
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button small';
    remove.textContent = '移除';
    remove.setAttribute('aria-label', `移除截图 ${index + 1}`);
    remove.addEventListener('click', () => {
      if (supportPending || preparingImages) return;
      supportImages.splice(index, 1);
      renderSupportImages();
      showSupportError();
      renderSupport();
      const next = supportImageList.children[Math.min(index, supportImages.length - 1)]?.querySelector('button');
      (next ?? supportInput).focus();
    });
    controls.append(label, remove);
    item.append(preview, controls);
    return item;
  }));
}

async function loadSupportImages(files) {
  if (!files.length || supportPending || preparingImages || appState.ai?.supportBusy) return;
  if (!appState.ai?.supportImages) {
    showSupportError(supportImageModel.textContent);
    return;
  }
  const limit = supportImageLimit();
  const remaining = limit - supportImages.length;
  if (files.length > remaining) {
    showSupportError(remaining > 0 ? `还可添加 ${remaining} 张截图，请减少选择的数量后再试。`
      : `每条消息最多添加 ${limit} 张截图，请先移除一张。`);
    return;
  }
  preparingImages = true;
  showSupportError();
  renderSupport();
  const errors = [];
  try {
    for (const [index, file] of files.entries()) {
      try {
        supportImages.push(await prepareSupportImage(file));
      } catch (error) {
        errors.push(files.length === 1 ? error.message : `第 ${index + 1} 张截图未添加。${error.message}`);
      }
    }
    showSupportError(errors.join(' '));
  } finally {
    preparingImages = false;
    renderSupportImages();
    renderSupport();
  }
}

function addSupportMessage(role, text, citations = []) {
  const message = document.createElement('article');
  message.className = 'support-message';
  message.dataset.role = role;
  const label = document.createElement('span');
  label.className = 'support-message-label';
  label.textContent = role === 'user' ? '你' : 'AI 客服';
  const body = document.createElement('p');
  body.textContent = text;
  message.append(label, body);
  if (citations.length) {
    const sources = document.createElement('ul');
    sources.className = 'support-sources';
    sources.setAttribute('aria-label', '参考指南');
    for (const citation of citations) {
      const item = document.createElement('li');
      const link = document.createElement('a');
      link.href = citation.url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      link.textContent = citation.title;
      item.append(link);
      sources.append(item);
    }
    message.append(sources);
  }
  supportMessages.append(message);
  return message;
}

function showSupportHistoryNotice(text = '') {
  for (const node of [$('#support-history-notice'), $('#support-history-dialog-notice')]) {
    if (node.textContent !== text) node.textContent = text;
    node.hidden = !text;
  }
}

function supportCitations(items) {
  if (!Array.isArray(items)) return [];
  return items.slice(0, 3).filter(item => typeof item?.title === 'string' && item.title.trim() && item.title.length <= 200
    && typeof item.url === 'string' && item.url.length <= 1000 && sourcePrefixes.some(prefix => item.url.startsWith(prefix)))
    .map(({ title, url }) => ({ title, url }));
}

function savedTurn(turn) {
  if (typeof turn?.question !== 'string' || !turn.question.trim() || turn.question.length > 2000
      || typeof turn.answer !== 'string' || !turn.answer.trim() || turn.answer.length > 1200) return null;
  const imageCount = Number.isInteger(turn.imageCount) && turn.imageCount > 0 && turn.imageCount <= SUPPORT_MAX_IMAGES ? turn.imageCount : 0;
  // 明确列出持久化字段。不保留附件内容、请求、草稿或设置。
  return { question: turn.question, answer: turn.answer, imageCount, citations: supportCitations(turn.citations) };
}

function readSupportArchive() {
  let raw;
  try {
    raw = localStorage.getItem(supportHistoryKey);
  } catch {
    showSupportHistoryNotice('浏览器未开放本地存储，无法读取或更新客服历史。');
    return false;
  }
  let data;
  try { data = JSON.parse(raw); } catch { /* 损坏的历史不影响客服对话。 */ }
  const conversations = [];
  for (const chat of Array.isArray(data?.conversations) ? data.conversations.slice(0, maxSavedConversations) : []) {
    if (typeof chat?.id !== 'string' || !/^[0-9a-f-]{36}$/u.test(chat.id) || conversations.some(item => item.id === chat.id)
        || !Number.isSafeInteger(chat.updatedAt) || chat.updatedAt <= 0 || chat.updatedAt > 8640000000000000
        || !Array.isArray(chat.turns)) continue;
    const turns = chat.turns.slice(-maxSavedTurns).map(savedTurn).filter(Boolean);
    if (turns.length) conversations.push({ id: chat.id, updatedAt: chat.updatedAt, turns });
  }
  supportArchive = { activeId: conversations.some(chat => chat.id === data?.activeId) ? data.activeId : null, conversations };
  return true;
}

function writeSupportArchive(conversations, activeId) {
  const next = { activeId, conversations };
  try {
    if (conversations.length) localStorage.setItem(supportHistoryKey, JSON.stringify(next));
    else localStorage.removeItem(supportHistoryKey);
  } catch {
    showSupportHistoryNotice('浏览器无法更新历史记录，本次更改未保存。');
    return false;
  }
  supportArchive = next;
  showSupportHistoryNotice();
  return true;
}

function saveSupportTurn(turn) {
  if (!readSupportArchive()) return;
  const previous = supportArchive.conversations.find(chat => chat.id === supportActiveId);
  if (supportActiveId && !previous) {
    showSupportHistoryNotice('这段对话已不在历史中，本轮不再保存。');
    return;
  }
  const id = supportActiveId ?? crypto.randomUUID();
  const chat = { id, updatedAt: Date.now(), turns: [...(previous?.turns ?? []), turn].slice(-maxSavedTurns) };
  const next = [chat, ...supportArchive.conversations.filter(entry => entry.id !== id)].slice(0, maxSavedConversations);
  if (writeSupportArchive(next, id)) supportActiveId = id;
}

function supportUserText(question, imageCount) {
  if (!imageCount) return question;
  const text = question === supportImageQuestion(imageCount) ? '' : question;
  return [text, '附有 ' + imageCount + ' 张截图'].filter(Boolean).join('\n');
}

function scrollSupportThread() {
  supportThread.scrollTop = supportThread.scrollHeight;
}

function showSupportConversation(chat, { clearDraft = true } = {}) {
  supportActiveId = chat?.id ?? null;
  supportTurns = [...(chat?.turns ?? [])];
  supportMessages.replaceChildren();
  for (const turn of supportTurns) {
    addSupportMessage('user', supportUserText(turn.question, turn.imageCount));
    addSupportMessage('assistant', turn.answer, turn.citations);
  }
  if (clearDraft) {
    supportInput.value = '';
    supportImages.length = 0;
    renderSupportImages();
  }
  showSupportError();
  renderSupport();
  scrollSupportThread();
}

function syncSupportArchive() {
  if (!readSupportArchive()) return false;
  // 另一标签页可能已经删除这段对话。保留未发送的草稿，但不再沿用已删的上下文。
  if (!supportPending && supportActiveId && !supportArchive.conversations.some(chat => chat.id === supportActiveId)) {
    showSupportConversation(null, { clearDraft: false });
    showSupportHistoryNotice('原对话已不在历史中，下次发送将开启新对话。');
  }
  return true;
}

function renderSupportHistory() {
  const items = supportArchive.conversations.map(chat => {
    const item = document.createElement('li');
    const title = chat.turns[0].question.replace(/\s+/gu, ' ').slice(0, 70);
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'button support-history-entry';
    open.dataset.supportOpen = chat.id;
    if (chat.id === supportActiveId) open.setAttribute('aria-current', 'true');
    const name = document.createElement('span');
    name.textContent = title;
    const detail = document.createElement('span');
    detail.className = 'hint';
    detail.textContent = formatHistoryDate.format(chat.updatedAt) + ' · ' + chat.turns.length + ' 轮';
    open.append(name, detail);
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'button small';
    remove.textContent = '删除';
    remove.dataset.supportDelete = chat.id;
    remove.setAttribute('aria-label', '删除对话：' + title);
    item.append(open, remove);
    return item;
  });
  supportHistoryList.replaceChildren(...items);
  supportHistoryEmpty.hidden = !!items.length;
}

const hasSupportDraft = () => !!(supportInput.value.trim() || supportImages.length);

// 反馈入口只打开本地提示，不依赖模型或对话状态。
$('#support-feedback-open').addEventListener('click', () => $('#support-feedback-dialog').showModal());

supportHistoryOpen.addEventListener('click', () => {
  syncSupportArchive();
  renderSupportHistory();
  supportHistoryDialog.showModal();
});
supportHistoryList.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || supportPending || preparingImages) return;
  const { supportOpen: open, supportDelete: remove } = button.dataset;
  if (open) {
    syncSupportArchive();
    const chat = supportArchive.conversations.find(item => item.id === open);
    if (!chat) { renderSupportHistory(); return; }
    if (chat.id !== supportActiveId) {
      if (hasSupportDraft() && !window.confirm('切换对话会清除未发送的文字和截图。继续切换？')) return;
      writeSupportArchive(supportArchive.conversations, chat.id);
      showSupportConversation(chat);
    }
    supportHistoryDialog.close();
    supportInput.focus();
  } else if (remove) {
    if (!window.confirm('删除此浏览器中的这段对话？此操作不能撤回，也不会删除 DeepSeek 侧的数据。')) return;
    if (!syncSupportArchive()) return;
    const next = supportArchive.conversations.filter(chat => chat.id !== remove);
    const removingCurrent = supportActiveId === remove;
    const activeId = removingCurrent || supportArchive.activeId === remove ? null : supportArchive.activeId;
    if (!writeSupportArchive(next, activeId)) return;
    if (removingCurrent) showSupportConversation(null, { clearDraft: false });
    renderSupportHistory();
    (supportHistoryList.querySelector('button') ?? supportHistoryDialog.querySelector('button')).focus();
  }
});
window.addEventListener('storage', event => {
  if (event.key !== null && event.key !== supportHistoryKey) return;
  syncSupportArchive();
  if (supportHistoryDialog.open) renderSupportHistory();
});
$('[data-view=support]').addEventListener('click', scrollSupportThread);
window.addEventListener('appstatechange', renderSupport);
supportInput.addEventListener('input', () => {
  showSupportError();
  renderSupport();
});
supportInput.addEventListener('paste', event => {
  const images = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'));
  if (!images.length) return;
  event.preventDefault();
  void loadSupportImages(images);
});
supportAttach.addEventListener('click', () => supportFile.click());
supportFile.addEventListener('change', () => {
  const files = Array.from(supportFile.files);
  supportFile.value = '';
  void loadSupportImages(files);
});
for (const button of $$('[data-support-example]')) {
  button.addEventListener('click', () => {
    supportInput.value = button.textContent;
    showSupportError();
    renderSupport();
    supportInput.focus();
  });
}

supportNew.addEventListener('click', () => {
  if (supportPending || preparingImages) return;
  if (syncSupportArchive()) writeSupportArchive(supportArchive.conversations, null);
  showSupportConversation(null);
  supportInput.focus();
});

supportForm.addEventListener('submit', async event => {
  event.preventDefault();
  if (supportSend.disabled) return;
  syncSupportArchive();
  const question = supportInput.value.trim();
  const images = supportImages.slice();
  const controller = new AbortController();
  supportPending = controller;
  showSupportError();
  const pendingMessage = addSupportMessage('user', supportUserText(question, images.length));
  supportInput.value = '';
  renderSupport();
  supportThread.scrollTop = supportThread.scrollHeight;
  try {
    const history = supportTurns.slice(-3).map(turn => ({ question: turn.question, answer: turn.answer,
      ...(turn.imageCount ? { hadImage: true } : {}) }));
    const data = { question, history, consent: true };
    if (images.length === 1) data.image = images[0];
    if (images.length > 1) data.images = images;
    const result = await api('/api/support/chat', data, { signal: controller.signal });
    const saved = savedTurn({ question: result.question, answer: result.answer, imageCount: images.length, citations: result.citations });
    const turn = saved ?? { question: question || supportImageQuestion(images.length), answer: result.answer,
      imageCount: images.length, citations: supportCitations(result.citations) };
    pendingMessage.querySelector('p').textContent = supportUserText(turn.question, turn.imageCount);
    addSupportMessage('assistant', turn.answer, turn.citations);
    supportTurns.push(turn);
    if (supportTurns.length > maxSavedTurns) {
      supportTurns.shift();
      supportMessages.firstElementChild.remove();
      supportMessages.firstElementChild.remove();
    }
    if (saved) saveSupportTurn(saved);
    else showSupportHistoryNotice('后台未提供脱敏后的问题，本轮未写入历史。');
    supportImages.length = 0;
    renderSupportImages();
  } catch (error) {
    pendingMessage.remove();
    supportInput.value = question;
    showSupportError(controller.signal.aborted ? '已停止等待。这条请求可能已计费。' : error.message);
  } finally {
    supportPending = null;
    renderSupport();
    supportThread.scrollTop = supportThread.scrollHeight;
  }
});

supportCancel.addEventListener('click', () => supportPending?.abort());
readSupportArchive();
showSupportConversation(supportArchive.conversations.find(chat => chat.id === supportArchive.activeId));
