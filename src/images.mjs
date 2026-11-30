import { fail } from './errors.mjs';
export const MUSA_REGION = '摩尔线程专区';
export const CREATE_IMAGE_SOURCES = Object.freeze(['official', 'private', 'community']);
export const createImageSource = config => config.imageSource ?? 'official';
export const privateImageId = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,127}$/i.test(value);
export const communityImageVersion = value => typeof value === 'string' && /^v[\p{L}\p{N}][\p{L}\p{N}._+-]{0,63}$/u.test(value);
export function validImageName(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 160 && value === value.trim()
    && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u.test(value);
}
export function normalizeCommunityImageName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!validImageName(name) || name.includes(':')) fail('IMAGE_NAME', '请填写社区镜像的完整名称，版本在搜索结果中另选');
  return name;
}
export function normalizeImageRef(source, ref) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) fail('CONFIG', '请先在 AutoDL 镜像目录中选择镜像');
  if (source === 'private') {
    if (!validImageName(ref.name) || !privateImageId(ref.id)) fail('CONFIG', '我的镜像需要完整名称和 UUID，请同步后重新选择');
    return { name: ref.name, id: ref.id };
  }
  if (!validImageName(ref.name) || ref.name.includes(':') || !communityImageVersion(ref.version))
    fail('CONFIG', '请在社区镜像搜索结果中选择具体版本');
  return { name: ref.name, version: ref.version };
}
export function imageRefKey(source, ref, cuda) {
  return JSON.stringify([source, ref?.name, source === 'private' ? ref?.id : ref?.version, cuda]);
}
export const IMAGE_SOURCE_LABELS = Object.freeze({ official: '官方基础镜像', private: '我的镜像', community: '社区镜像' });
// 任务、日志与报价中显示的镜像说明；旧任务没有来源字段时按官方基础镜像显示。
export function describeImage(config) {
  if (config.mode === 'clone') return '继承源实例系统盘';
  const source = createImageSource(config), ref = config.imageRef;
  if (source === 'private') return '我的镜像 ' + ref?.name + '（UUID ' + ref?.id + '）';
  if (source === 'community') return '社区镜像 ' + ref?.name + ':' + ref?.version;
  return (config.imagePath || []).join(' / ');
}
// 读取“我的镜像”目录或按完整名称搜索社区镜像（只读）的请求。
export function normalizeCustomImageRequest(data = {}) {
  if (data.source === 'private') return { source: 'private' };
  if (data.source === 'community') return { source: 'community', name: normalizeCommunityImageName(data.name) };
  fail('IMAGE_SOURCE', '镜像来源无效');
}
export const IMAGE_LEVELS = ['框架名称', '框架版本', 'Python版本', 'CUDA版本'];
export function normalizeImagePrefix(prefix = []) {
  if (!Array.isArray(prefix) || prefix.length > 3 || prefix.some(part => typeof part !== 'string' || !part.trim() || part.length > 150 || /[\/\x00-\x1f]/.test(part)))
    fail('IMAGE_PREFIX', '镜像前缀必须是最多三级的官方菜单路径');
  return prefix.map(part => part.trim());
}
export const imageLevelName = (level, runtime = 'cuda') => level === 3 && runtime === 'musa' ? 'MUSA版本' : IMAGE_LEVELS[level];
export function imageLabel(text, level, runtime) {
  const label = String(text ?? '').trim(), heading = imageLevelName(level, runtime);
  return (heading && label.startsWith(heading) ? label.slice(heading.length) : label).trim();
}
export function imageCuda(label) { return String(label ?? '').match(/^(?:CUDA\s*)?(1\d\.\d{1,2})$/i)?.[1] ?? null; }
export function imageMusa(label) { return String(label ?? '').trim().match(/^(?:MUSA\s*)?([1-9]\d?\.\d{1,2}\.\d{1,2})$/i)?.[1] ?? null; }
// 只放行 AutoDL 公开创建表单已明确列出的驱动/镜像组合，不推断其他版本。
export const musaForDriver = driver => driver === '2.7.0' ? '3.1.0' : driver === '5.2.0-server' ? '5.2.0' : '';
export function exactImagePath(selected, expected, runtime) {
  const parts = String(selected).split('/').map(part => part.trim());
  return parts.length === expected.length && parts.every((part, i) => imageLabel(part, i, runtime) === imageLabel(expected[i], i, runtime));
}
