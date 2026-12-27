import { fail } from './errors.mjs';
import { archCudaProblem, gpuKey } from './matching.mjs';
import { CREATE_IMAGE_SOURCES, createImageSource, imageCuda, imageMusa, MUSA_REGION, normalizeImageRef } from './images.mjs';
export const REGIONS = ['北京B区', '西北B区', '重庆A区', '内蒙B区', '北京A区', '佛山区', 'V100专区', 'A800专区', MUSA_REGION];
// GPU 型号不再内置预设：表单从 AutoDL 创建页按地区同步官方型号（gpu-catalog.mjs），其他型号由用户精确填写。
export const GPU_MODEL_MAX_LENGTH = 80;
export const MAX_TASK_GPU_MODELS = 20;
export const GPU_COUNTS = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 10, 12]);
export function parseGpuCount(value, fallback = 1) {
  if (value === undefined) return fallback;
  const count = typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : value;
  return GPU_COUNTS.includes(count) ? count : null;
}
export const POLL_SECONDS = Object.freeze({ min: 1, max: 600, default: 1 });
// 首页优先：每轮只读各地区第一页（快速扫描只读按空闲排序的第一批主机），命中即核验；离上次完整检查结束满间隔再完整检查。
// 默认 60 秒（2026-12-08 用户确认），不是测得的最优值：读页面时一次完整翻页要 15～65 秒，间隔从开始算或太短时几乎每轮都完整翻页。
export const SCAN_SCOPES = ['full', 'first-page'];
// 扫描方式：api＝用 AutoDL 网站新建页和克隆页自己的主机列表接口读完全部主机（非官方公开接口），读不出时下一轮再用接口读，不改读页面；page＝只读页面。
// 迁移克隆用接口时，源实例的镜像 CUDA 与数据盘容量仍从克隆页读取。
export const SCAN_METHODS = ['page', 'api'];
export const FULL_SCAN_SECONDS = Object.freeze({ min: 10, max: 3600, default: 60 });
// 读页面时完整翻页的间隔（秒）：首页优先任务按自己的设置；每轮完整检查的快速扫描任务读页面时（只有设了价格上限的才读页面）按默认 60 秒，平时只读首页；
// 只读页面且每轮完整翻页的任务没有间隔（null）。
export function pageFullSeconds(config) {
  if (config.scanScope === 'first-page') return config.fullScanSeconds;
  return config.scanMethod === 'api' ? FULL_SCAN_SECONDS.default : null;
}
export function normalizeGpuModel(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim() === '__custom__') fail('CONFIG', '请选择 GPU 精确型号，或填写其他型号');
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value)) fail('CONFIG', 'GPU 型号必须是单行名称，不能包含控制字符');
  const model = value.trim().replace(/\s+/gu, ' ');
  if (model.length > GPU_MODEL_MAX_LENGTH || !/[\p{L}\p{N}]/u.test(model)) fail('CONFIG', 'GPU 型号应为 1～80 字符的精确名称，不能仅有符号');
  return model;
}
export function normalizeGpuModels(input) {
  if (input.gpuModels === undefined) return [normalizeGpuModel(input.gpuModel)];
  if (!Array.isArray(input.gpuModels) || !input.gpuModels.length || input.gpuModels.length > MAX_TASK_GPU_MODELS)
    fail('CONFIG', `请选择 1～${MAX_TASK_GPU_MODELS} 个 GPU 精确型号`);
  const models = new Map();
  for (const value of input.gpuModels) {
    const model = normalizeGpuModel(value), key = gpuKey(model);
    if (!models.has(key)) models.set(key, model);
  }
  return [...models.values()];
}
const text = (value, max = 120) => String(value ?? '').trim().slice(0, max);
// 只接受数字或十进制数字字符串；true、[5]、"0x10" 之类经 Number() 会变成数字的值一律拒绝。
function num(value, fallback, min, max, label, integer = false) {
  const n = value === '' || value == null ? fallback
    : typeof value === 'number' ? value : typeof value === 'string' && /^\s*-?\d+(?:\.\d+)?\s*$/.test(value) ? Number(value) : NaN;
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) fail('CONFIG', `${label}应在 ${min}～${max} 之间${integer ? '，且为整数' : ''}`);
  return n;
}
export function normalizeConfig(input = {}) {
  for (const key of ['copyDataDisk','balanceGuard','includeVouchers']) {
    if (input[key] !== undefined && typeof input[key] !== 'boolean') fail('CONFIG', `${key} 必须为布尔值`);
  }
  const provider = input.provider ?? 'autodl';
  if (provider !== 'autodl') fail('CONFIG', '仅支持真实 AutoDL；旧版演练任务已停用');
  const mode = input.mode ?? 'create';
  if (!['create', 'clone'].includes(mode)) fail('CONFIG', '任务模式无效');
  const action = input.action ?? 'observe';
  if (!['observe', 'execute'].includes(action)) fail('CONFIG', '执行方式无效');
  if (action === 'execute' && input.paidConsent !== true) fail('CONSENT', '自动创建会产生 AutoDL 费用，请在表单中明确启用并确认预算');
  const gpuModels = normalizeGpuModels(input), [gpuModel] = gpuModels;
  if (input.regions !== undefined && (!Array.isArray(input.regions) || input.regions.some(region => typeof region !== 'string')))
    fail('CONFIG', '地区必须由有效地区组成');
  const regions = [...new Set((input.regions ?? ['北京B区']).map(x => x.trim()))];
  if (!regions.length || regions.some(x => !REGIONS.includes(x))) fail('CONFIG', '至少选择一个有效地区');
  if (mode === 'clone' && regions.length !== 1) fail('CONFIG', '克隆任务必须指定源实例所在的单个地区');
  const musaRegion = regions.includes(MUSA_REGION);
  if (musaRegion && regions.length !== 1) fail('CONFIG', '摩尔线程专区使用 MUSA 镜像，请与其他地区分开建任务');
  if (musaRegion && mode === 'clone') fail('CONFIG', '摩尔线程专区暂只支持使用官方 MUSA 镜像新建，不支持克隆');
  // 旧新建任务使用基础镜像，克隆继续从源实例读取 CUDA。
  const imageSource = mode === 'clone' ? null : createImageSource(input);
  if (mode === 'create' && !CREATE_IMAGE_SOURCES.includes(imageSource)) fail('CONFIG', '镜像来源无效');
  const customImage = mode === 'create' && imageSource !== 'official';
  if (musaRegion && customImage) fail('CONFIG', '摩尔线程专区请使用官方 MUSA 镜像，暂不支持我的镜像或社区镜像');
  if (!musaRegion && input.musa) fail('CONFIG', 'MUSA 镜像只能用于摩尔线程专区');
  const musa = musaRegion ? input.musa : '';
  if (musaRegion && (typeof musa !== 'string' || imageMusa(musa) !== musa || input.cuda))
    fail('CONFIG', '请为摩尔线程专区同步并选定官方 MUSA 镜像，不使用 CUDA 镜像');
  const imageRef = customImage ? normalizeImageRef(imageSource, input.imageRef) : null;
  const cuda = mode === 'clone' || musaRegion ? '' : customImage ? input.cuda : text(input.cuda || '12.1', 10);
  if (mode === 'create' && !musaRegion && (typeof cuda !== 'string' || !/^1\d\.\d{1,2}$/.test(cuda)))
    fail('CONFIG', customImage ? '所选镜像的 CUDA 未确认，请重新读取镜像目录' : 'CUDA 版本请写成 12.1、12.8、13.0 等格式');
  const gpuCount = parseGpuCount(input.gpuCount);
  if (gpuCount === null) fail('CONFIG', 'GPU 数量必须是 AutoDL 支持的 1–8、10 或 12 张');
  const sourceId = text(input.sourceId, 80);
  if (mode === 'clone' && !/^[a-zA-Z0-9]+-[a-zA-Z0-9]+$/.test(sourceId)) fail('CONFIG', '请填写完整源实例 ID（含中间横线）');
  const imagePath = imageSource === 'official'
    ? (Array.isArray(input.imagePath) ? input.imagePath : text(input.imagePath, 500).split('/')).map(x => text(x, 150)).filter(Boolean)
    : [];
  if (imageSource === 'official') {
    if (imagePath.length !== 4) fail('CONFIG', '请选择官方镜像的完整四级路径：框架 / 框架版本 / Python(系统) / ' + (musaRegion ? 'MUSA' : 'CUDA'));
    if (musaRegion ? imageMusa(imagePath.at(-1)) !== musa : imageCuda(imagePath.at(-1)) !== cuda)
      fail('CONFIG', '镜像路径最后一级必须与任务的 ' + (musaRegion ? 'MUSA' : 'CUDA') + ' 版本完全一致');
  }
  if (mode === 'create' && !musaRegion) {
    const arch = gpuModels.map(model => archCudaProblem(model, cuda)).find(Boolean);
    if (arch) fail('CONFIG', arch + '。请改选 CUDA 12.8 及以上的镜像或其他 GPU 型号');
  }
  // 旧任务继续尊重既有价格边界；新表单明确选择按官方实时报价。
  const pricePolicy=input.pricePolicy ?? 'limits';
  if(!['official','limits'].includes(pricePolicy))fail('CONFIG','价格策略无效');
  const maxGpuHourly = pricePolicy === 'official' ? null : num(input.maxGpuHourly, undefined, 0.01, 1000, '单卡每小时价格上限');
  const maxTotalHourly = pricePolicy === 'official' ? null : num(input.maxTotalHourly, undefined, 0.01, 10000, '配置每小时总价上限');
  const maxStorageDaily = pricePolicy === 'official' ? null : num(input.maxStorageDaily, undefined, 0, 10000, '磁盘每日费用上限');
  // 未指定时保持旧行为（每轮完整翻页）。控制台新表单：快速扫描默认每轮完整检查，只读页面默认首页优先。
  const scanScope = input.scanScope ?? 'full';
  if (!SCAN_SCOPES.includes(scanScope)) fail('CONFIG', '扫描方式无效');
  // 未指定时保持旧行为（读页面）；控制台新建与迁移克隆表单默认提交快速扫描。
  const scanMethod = input.scanMethod ?? 'page';
  if (!SCAN_METHODS.includes(scanMethod)) fail('CONFIG', '扫描方式无效');
  return {
    name: text(input.name || `${mode === 'clone' ? '迁移克隆' : '新建实例'} · ${gpuModels.join(' / ')}`, 80),
    provider, mode, action, paidConsent: action === 'execute', gpuModel, gpuModels, gpuCount, regions, cuda, ...(musa ? { musa } : {}),
    sourceId: mode === 'clone' ? sourceId : '',
    imageSource, imagePath, imageRef,
    copyDataDisk: mode === 'clone' && input.copyDataDisk !== false,
    balanceGuard: input.balanceGuard === true, includeVouchers: input.includeVouchers === true,
    expectedHours: num(input.expectedHours, 1, 0.1, 8760, '预计运行小时'),
    balanceReserve: num(input.balanceReserve, 0, 0, 1000000, '保留余额'),
    extraDiskGB: num(input.extraDiskGB, 0, 0, 100000, '数据盘额外扩容 GB', true),
    pricePolicy, maxGpuHourly, maxTotalHourly, maxStorageDaily,
    pollSeconds: num(input.pollSeconds, POLL_SECONDS.default, POLL_SECONDS.min, POLL_SECONDS.max, '检查间隔秒', true),
    scanMethod, scanScope, fullScanSeconds: scanScope === 'first-page' ? num(input.fullScanSeconds, FULL_SCAN_SECONDS.default, FULL_SCAN_SECONDS.min, FULL_SCAN_SECONDS.max, scanMethod === 'api' ? '完整检查间隔秒' : '完整翻页间隔秒', true) : null,
    timeoutMinutes: num(input.timeoutMinutes, 1440, 1, 10080, '监测时长分钟', true),
  };
}
export function normalizeNotifications(input, previous = {}) {
  if(input.rememberCredentials !== undefined && typeof input.rememberCredentials !== 'boolean') fail('CONFIG','是否记住通知凭据必须为布尔值');
  const value = {
    rememberCredentials: input.rememberCredentials === undefined ? previous.rememberCredentials !== false : input.rememberCredentials === true,
    webhookEnabled: input.webhookEnabled === true,
    webhookUrl: input.webhookUrl === '***' ? (previous.webhookUrl || '') : text(input.webhookUrl, 2048),
    webhookToken: input.webhookToken === '***' ? (previous.webhookToken || '') : text(input.webhookToken, 500),
    wechatEnabled: input.wechatEnabled === true,
    wechatToken: input.wechatToken === '***' ? (previous.wechatToken || '') : text(input.wechatToken, 500),
  };
  // Webhook 地址换到另一个网站时，原 Token 不能沿用：否则会发给新的接收方。与 AI 设置更换 Base URL 后需重新填写 Key 一致。
  if (input.webhookToken === '***' && value.webhookToken && previous.webhookUrl && value.webhookUrl !== previous.webhookUrl) {
    const origin = u => { try { return new URL(u).origin; } catch { return ''; } };
    if (origin(value.webhookUrl) !== origin(previous.webhookUrl)) fail('CONFIG', 'Webhook 地址换到了另一个网站，请重新填写 Webhook Token（原 Token 不会发给新地址）；不需要 Token 时请清空');
  }
  if (value.webhookEnabled) {
    let url; try { url = new URL(value.webhookUrl); } catch { fail('CONFIG', 'Webhook URL 格式无效'); }
    if (url.protocol !== 'https:' || url.username || url.password) fail('CONFIG', 'Webhook 需使用 HTTPS，且不能在 URL 中包含用户名密码');
  }
  // Token 只能是单行可见字符：含换行等控制字符时发送请求会失败，报错原文还会带出 Token。
  for (const [key, label] of [['webhookToken', 'Webhook Token'], ['wechatToken', '微信消息 Token']])
    if (/[\s\u0000-\u001f\u007f]/u.test(value[key])) fail('CONFIG', label + '不能包含空格、换行或其他控制字符');
  if (value.wechatEnabled && !value.wechatToken) fail('CONFIG', '请填写 AutoDL 微信消息 Token');
  return value;
}
