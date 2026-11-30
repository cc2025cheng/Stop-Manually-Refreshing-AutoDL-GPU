import { AppError, fail } from './errors.mjs';
import { normalizeAdviseInput, advisorMessages, reviewAdvice } from './gpu-advisor.mjs';
import { redactProjectText } from '../public/project-files.js';
import { SUPPORT_MAX_IMAGES } from '../public/support-image.js';
import { normalizeSupportInput, redactSupportDetails, retrieveSupportKnowledge, reviewSupportReply, supportMessages, supportsScreenshot } from './support.mjs';

// 本版只接 DeepSeek（OpenAI 兼容的 Chat Completions，JSON 输出、关闭思考）。旧配置里的其他接口按无效处理并停用 AI。
export const AI_PROVIDERS = [
  { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash',
    hint: '默认模型 deepseek-flash（2026-11 官方文档）；也可填账号已开通的 deepseek-v4-pro。按 DeepSeek 的价格计费，工作日部分时段为高峰价。' },
];
const RESPONSE_LIMIT = 262144;
const DEFAULTS = { enabled: false, provider: 'deepseek', baseUrl: AI_PROVIDERS[0].baseUrl,
  model: AI_PROVIDERS[0].model, timeoutSeconds: 90, maxTokens: 4096, rememberKey: false };

function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function text(value, limit, label, required = false) {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim()))
    fail('AI_INPUT', label + '格式无效或超过长度限制');
  return value.trim();
}
function integer(value, fallback, min, max, label) {
  const n = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) fail('AI_CONFIG', label + '超出允许范围');
  return n;
}
function normalizeBaseUrl(value) {
  if (!value) fail('AI_CONFIG', 'DeepSeek 接口地址不能为空');
  let url;
  try { url = new URL(value); } catch { fail('AI_CONFIG', '模型Base URL无效'); }
  const official = AI_PROVIDERS[0].baseUrl;
  const pathname = url.pathname.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  if (url.origin !== official || url.username || url.password || url.search || url.hash || !['', '/v1'].includes(pathname))
    fail('AI_CONFIG', '仅支持 DeepSeek 官方 HTTPS 接口');
  return official;
}
export function normalizeAiSettings(input, previous = DEFAULTS) {
  if (!object(input)) fail('AI_CONFIG', 'AI设置必须是对象');
  const provider = input.provider ?? previous.provider;
  const preset = AI_PROVIDERS.find(p => p.id === provider);
  if (!preset) fail('AI_CONFIG', '请选择受支持的模型接口类型');
  const changed = provider !== previous.provider;
  const baseUrl = normalizeBaseUrl(text(input.baseUrl ?? (changed ? preset.baseUrl : previous.baseUrl), 2048, 'DeepSeek 接口'));
  const model = text(input.model ?? (changed ? preset.model : previous.model), 150, '模型ID');
  if (/\s|[\x00-\x1f\x7f]/.test(model)) fail('AI_CONFIG', '模型ID不能包含空白或控制字符');
  const enabled = input.enabled === undefined ? previous.enabled : input.enabled === true;
  if (enabled && (!baseUrl || !model)) fail('AI_CONFIG', '启用 AI 前请填写模型 ID');
  return { enabled, provider, baseUrl, model,
    timeoutSeconds: integer(input.timeoutSeconds, previous.timeoutSeconds, 5, 180, '请求超时（5—180秒）'),
    maxTokens: integer(input.maxTokens, previous.maxTokens, 256, 8192, '输出Token上限（256—8192）'),
    rememberKey: input.rememberKey === undefined ? previous.rememberKey : input.rememberKey === true };
}
function keyValue(value) {
  const key = text(value, 2048, 'API Key');
  if (/\s|[\x00-\x1f\x7f]/.test(key)) fail('AI_CONFIG', 'API Key不能包含空白或控制字符');
  return key;
}
export function redactAiText(value, apiKey = '') {
  const text = String(value);
  return redactProjectText(apiKey ? text.split(apiKey).join('[已隐藏Key]') : text);
}
async function responseJson(response) {
  if (!response.body?.getReader) fail('AI_RESULT', '模型响应没有可读取的内容');
  const reader = response.body.getReader(), chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > RESPONSE_LIMIT) { await reader.cancel(); fail('AI_RESULT', '模型响应超过大小限制，已停止读取'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { fail('AI_RESULT', '模型服务未返回有效JSON响应，请核对接口协议'); }
}
// 上游错误：读取有限长度的错误正文（脱敏后）给出可操作的说明；不自动重试。
async function errorDetail(response, apiKey) {
  const reader = response.body?.getReader?.(), chunks = [];
  let size = 0;
  try {
    while (reader && size < 4096) { const { done, value } = await reader.read(); if (done) break; size += value.byteLength; chunks.push(value); }
  } catch {} finally { await reader?.cancel().catch(() => {}); }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8').slice(0, 4096)), error = data?.error ?? data;
    const clip = v => typeof v === 'string' || typeof v === 'number' ? redactAiText(String(v), apiKey).slice(0, 200) : '';
    return { code: clip(error?.code || error?.type), message: clip(error?.message) };
  } catch { return {}; }
}
async function upstreamError(response, apiKey, showDetail = true) {
  const status = response.status, detail = await errorDetail(response, apiKey), said = [detail.code, detail.message].filter(Boolean).join(' ');
  const tail = showDetail && said ? '（服务商返回：' + said + '）' : '';
  if (status === 402 || /arrearage|insufficient[_\s-]?balance|欠费|余额不足/i.test(said))
    return new AppError('AI_BALANCE', '模型服务账户余额不足或已欠费，请到服务商控制台充值后再试' + tail, { status: 502 });
  if (/free[_\s-]?tier|免费额度/i.test(said))
    return new AppError('AI_QUOTA', '模型的免费额度已用完，请在服务商控制台开通付费或换用其他模型' + tail, { status: 502 });
  if (/thinking/i.test(said))
    return new AppError('AI_MODEL', '所选模型不支持关闭思考或 JSON 输出，请改用 deepseek-flash' + tail, { status: 502 });
  if (status === 401 || status === 403) return new AppError('AI_AUTH', '模型鉴权失败，请检查自己的API Key、权限和地域' + tail, { status: 502 });
  if (status === 429) return new AppError('AI_RATE_LIMIT', '模型服务限流或额度不足，请到服务商控制台核对；本工具不会自动重试' + tail, { status: 429 });
  if (status === 404) return new AppError('AI_ENDPOINT', '模型接口或模型ID不存在，请核对Base URL和已开通的模型' + tail, { status: 502 });
  return new AppError('AI_UPSTREAM', '模型服务请求失败（HTTP ' + status + '）' + (status >= 500 ? '，请稍后手动重试' : '，请核对配置') + tail, { status: 502 });
}
// 模型回复中取出 JSON：去掉推理模型的 <think> 段与 Markdown 围栏，回复前后有说明文字时取第一个 { 到最后一个 }。
function jsonText(content) {
  let s = String(content ?? '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = s.match(/\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60/i);
  if (fenced) s = fenced[1].trim();
  const start = s.indexOf('{'), end = s.lastIndexOf('}');
  return start >= 0 && end > start ? s.slice(start, end + 1) : s;
}
function publicUsage(value) {
  const usage = {};
  for (const name of ['prompt_tokens', 'completion_tokens', 'total_tokens'])
    if (Number.isSafeInteger(value?.[name]) && value[name] >= 0) usage[name] = value[name];
  return usage;
}
export class AiAssistant {
  constructor(store, { fetchImpl = globalThis.fetch, clock = () => Date.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.store = store; this.fetch = fetchImpl; this.clock = clock; this.setTimer = setTimer; this.clearTimer = clearTimer;
    this.settings = { ...DEFAULTS }; this.key = ''; this.active = null; this.supportActive = null; this.closed = false; this.notice = '';
    if (store.data.aiSettings !== undefined) {
      try {
        this.settings = normalizeAiSettings(store.data.aiSettings);
        if (this.settings.rememberKey) this.key = keyValue(store.data.aiSettings.apiKey ?? '');
      } catch {
        this.settings = { ...DEFAULTS }; this.key = '';
        this.notice = '原AI配置无效，已停用AI，请重新保存配置；核心监测和执行不受影响。';
      }
    }
  }
  publicState() {
    return { ...this.settings, hasKey: !!this.key, ready: this.settings.enabled && !!this.key,
      busy: !!this.active, supportReady: !!(this.key && this.settings.model), supportBusy: !!this.supportActive,
      supportImages: supportsScreenshot(this.settings.model), supportMaxImages: SUPPORT_MAX_IMAGES,
      notice: this.notice };
  }
  saveSettings(input) {
    if (this.closed) fail('AI_CLOSED', '服务正在关闭', { status: 409 });
    const settings = normalizeAiSettings(input, this.settings);
    const entered = keyValue(input.apiKey ?? '');
    const sameConnection = settings.provider === this.settings.provider && settings.baseUrl === this.settings.baseUrl;
    const key = input.clearKey === true ? '' : entered || (sameConnection ? this.key : '');
    if (input.clearKey === true) { settings.enabled = false; settings.rememberKey = false; }
    if (settings.enabled && !key) fail('AI_KEY', '请填写自己的 DeepSeek API Key');
    const previous = this.store.data.aiSettings;
    this.store.data.aiSettings = { ...settings, ...(settings.rememberKey && key ? { apiKey: key } : {}) };
    try { this.store.save(); }
    catch (error) { this.store.data.aiSettings = previous; throw error; }
    this.cancel();
    if (!sameConnection || key !== this.key || settings.model !== this.settings.model) this.#cancelOperation(this.supportActive);
    this.settings = settings; this.key = key; this.notice = '';
    return this.publicState();
  }
  clearKey() { return this.saveSettings({ ...this.settings, enabled: false, clearKey: true }); }
  #cancelOperation(operation) {
    if (!operation) return;
    operation.cancelled = true;
    operation.controller.abort();
  }
  cancel() { this.#cancelOperation(this.active); }
  close() {
    this.closed = true;
    this.cancel();
    this.#cancelOperation(this.supportActive);
    this.key = '';
  }
  async support(input, { signal } = {}) {
    this.#ready(true);
    const key = this.key;
    const clean = value => redactSupportDetails(redactAiText(value, key));
    const sent = normalizeSupportInput(input, clean);
    const hasImage = sent.images.length > 0;
    if (hasImage && !supportsScreenshot(this.settings.model))
      fail('SUPPORT_IMAGE_MODEL', '当前模型无法读取截图。请在「配置 DeepSeek」选择 deepseek-flash，或移除截图后发送文字。', { status: 409 });
    const previousQuestions = sent.history.map(turn => turn.hadImage ? `${turn.question}\n${turn.answer}` : turn.question);
    const knowledge = retrieveSupportKnowledge(sent.question, previousQuestions, { hasImage });
    const { content } = await this.#run(supportMessages(sent, knowledge), { support: true, signal });
    let data;
    try { data = JSON.parse(jsonText(content)); }
    catch { fail('AI_RESULT', 'DeepSeek 没有返回有效答复，请手动重试'); }
    // 客服页只保存脱敏后的问题，不把原始输入写入浏览器历史。
    return { ...reviewSupportReply(data, knowledge, clean), question: sent.question };
  }
  // AI 选卡：资料、GPU 知识库与 AutoDL 型号目录一起发给模型；模型追问或给出结论，程序按知识库核验后返回。不创建任务。
  async advise(input, catalog) {
    this.#ready();
    const sent = normalizeAdviseInput(input);
    if (!catalog?.regions?.some(r => r.models?.length)) fail('PLAN_CATALOG', '还没有同步 AutoDL 型号目录：请先在“资源监测”页登录并点“同步 AutoDL 型号”', { status: 409 });
    const { messages, context } = advisorMessages(sent, catalog, { redact: t => redactAiText(t, this.key) });
    const { content, meta } = await this.#run(messages);
    let data;
    try { data = JSON.parse(jsonText(content)); }
    catch { fail('AI_RESULT', String(content ?? '').trim() ? '模型没有按约定返回 JSON 结果，请重试' : '模型返回了空内容，请重试'); }
    // 模型回复里的所有文字先脱敏再核验：即使模型照抄了资料中的密钥，也不会显示在页面上。
    const clean = value => typeof value === 'string' ? redactAiText(value, this.key) : Array.isArray(value) ? value.map(clean)
      : object(value) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)])) : value;
    return { ...reviewAdvice(clean(data), context), meta: { ...meta, sentChars: messages.reduce((n, m) => n + m.content.length, 0) } };
  }
  // 评测对照组用：同样的连接与限制，但不附知识库、不核验（scripts/eval-plan.mjs 的 bare 组）。
  async runRaw(messages) { this.#ready(); return this.#run(messages); }
  #ready(support = false) {
    if (this.closed) fail('AI_CLOSED', '服务正在关闭', { status: 409 });
    if (support) {
      if (!this.key || !this.settings.model) fail('AI_KEY', '请先在「配置 DeepSeek」填写自己的 Key 和模型', { status: 409 });
      if (this.supportActive) fail('AI_BUSY', '已有一条客服消息正在等待答复', { status: 409 });
      return;
    }
    if (!this.settings.enabled) fail('AI_DISABLED', 'AI助手未启用；不影响监测、新建、克隆和通知', { status: 409 });
    if (!this.key) fail('AI_KEY', '本次运行尚未填写API Key；请重新配置，核心功能仍可使用', { status: 409 });
    if (this.active) fail('AI_BUSY', '已有一次AI分析正在进行，请等待或取消', { status: 409 });
  }
  async #run(messages, { support = false, signal } = {}) {
    const key = this.key, settings = { ...this.settings };
    const slot = support ? 'supportActive' : 'active';
    const operation = { controller: new AbortController(), timedOut: false, cancelled: false };
    const onAbort = () => this.#cancelOperation(operation);
    this[slot] = operation;
    signal?.addEventListener('abort', onAbort, { once: true });
    const started = this.clock();
    const timer = this.setTimer(() => { operation.timedOut = true; operation.controller.abort(); }, settings.timeoutSeconds * 1000);
    try {
      if (signal?.aborted) {
        onAbort();
        operation.controller.signal.throwIfAborted();
      }
      // 两种请求共用 JSON 输出和超时控制。客服答复单独限制输出长度。
      const payload = { model: settings.model, messages, max_tokens: support ? Math.min(1024, settings.maxTokens) : settings.maxTokens, stream: false,
        response_format: { type: 'json_object' }, thinking: { type: 'disabled' } };
      const response = await this.fetch(settings.baseUrl + '/chat/completions', {
        method: 'POST', redirect: 'error', credentials: 'omit', signal: operation.controller.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key }, body: JSON.stringify(payload),
      });
      if (!response.ok) throw await upstreamError(response, key, !support);
      const data = await responseJson(response);
      if (operation.controller.signal.aborted) throw new Error('cancelled');
      if (!object(data)) fail('AI_RESULT', '模型服务返回的响应结构无效，请核对接口协议');
      const choice = data?.choices?.[0];
      if (choice?.finish_reason === 'length') fail('AI_TRUNCATED', support
        ? '客服回复达到长度上限，请把问题拆开再问'
        : '模型输出达到Token上限，建议缩短输入或调整输出上限后手动重试');
      if (choice?.message?.tool_calls?.length) fail('AI_RESULT', '模型返回了工具调用；此助手只接受建议，不执行工具');
      return { content: choice?.message?.content, key, meta: { provider: settings.provider, model: settings.model,
        elapsedMs: Math.max(0, this.clock() - started), usage: publicUsage(data.usage), advisoryOnly: true, automaticExecution: false } };
    } catch (error) {
      if (operation.timedOut) throw new AppError('AI_TIMEOUT', support
        ? '客服等待已超时。请求可能已计费，可手动重试。'
        : 'AI分析超时，已停止等待；请求可能已计费，不会自动重试，核心任务不受影响', { status: 504 });
      if (operation.cancelled) throw new AppError('AI_CANCELLED', support
        ? '已停止等待。DeepSeek 可能已对发送的请求计费。'
        : 'AI分析已取消；已经发送的请求可能仍由服务商计费，核心任务不受影响', { status: 409 });
      if (error instanceof AppError) throw error;
      throw new AppError('AI_NETWORK', '无法连接模型服务，请检查网络和接口配置；未自动重试，核心任务不受影响', { status: 502 });
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.clearTimer(timer);
      if (this[slot] === operation) this[slot] = null;
    }
  }
}
