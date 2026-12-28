// AutoDL 网站创建页自己调用的接口。不是官方公开 API，字段可能随网站更新变化。
// 快速扫描只读地区列表和主机列表（字段按 2026-12-01 读到的网站前端代码整理）。
// 接口下单（2026-12-27 读到的网站前端代码）：新建页与克隆页「创建并开机」按量计费时发的下单请求，会扣费；
// 另有三个只读查询：镜像列表（官方镜像、我的镜像）、实例列表（迁移克隆也用它核对源实例）、实例是否存在。
// 请求都在已登录的专用浏览器页面里发出，登录 Token 不离开浏览器，返回给本程序的只有接口数据，不含请求头。
import { gpuKey, cudaParts } from '../matching.mjs';
import { MUSA_REGION, createImageSource, imageCuda, imageLabel } from '../images.mjs';

export const MACHINE_LIST = 'api/v1/user/machine/list';
export const REGION_LIST = 'api/v1/region/list';
const GB = 1024 ** 3;

// 在页面内执行（page.evaluate），不能引用外部变量。与网站一致：带登录 Token 和版本号，子账号改走 api/v1/sub_user。
export async function pageApiRequest({ path, method = 'GET', body = null, timeoutMs = 10000 }) {
  const read = key => { try { return window.localStorage.getItem(key); } catch { return null; } };
  const token = read('token');
  if (!token) return { ok: false, error: 'NO_TOKEN', ms: 0 };
  let user = {}, version = '0.0.0';
  try { user = JSON.parse(read('user') || '{}') || {}; } catch {}
  try { version = JSON.parse(read('app_version') || '{"version":"0.0.0"}').version || '0.0.0'; } catch {}
  const url = '/' + (user.sub_name ? path.replace('api/v1', 'api/v1/sub_user') : path);
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), timeoutMs), started = performance.now();
  try {
    const response = await fetch(url, { method, signal: controller.signal, body: body ? JSON.stringify(body) : undefined,
      headers: { Authorization: token, AppVersion: version, ...(body ? { 'Content-Type': 'application/json;charset=UTF-8' } : {}) } });
    const ms = Math.round(performance.now() - started);
    // 先读出正文再解析：不是 JSON 时（例如网站的验证页、错误页或空内容）记下内容类型、长度和网页标题，日志里能看出接口实际返回了什么；不记正文。
    let json = null, text = '';
    try { text = await response.text(); json = JSON.parse(text); } catch {}
    if (!response.ok) return { ok: false, error: 'HTTP', status: response.status, ms };
    if (!json || typeof json !== 'object') return { ok: false, error: 'FORMAT', status: response.status, ms,
      type: String(response.headers?.get?.('content-type') || '').split(';')[0].trim().slice(0, 40), size: text.length,
      title: (/<title[^>]*>([^<]*)/i.exec(text)?.[1] || '').replace(/\s+/g, ' ').trim().slice(0, 40) };
    if (json.code !== 'Success') {
      const code = String(json.code ?? '').slice(0, 60);
      return { ok: false, error: 'CODE', status: response.status, ms, code, msg: String(json.msg ?? '').slice(0, 200),
        ...(code ? {} : { keys: Object.keys(json).slice(0, 6).join('、').slice(0, 80) }) };
    }
    return { ok: true, ms, subUser: !!user.sub_name, data: json.data };
  } catch (error) {
    return { ok: false, error: error?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK', ms: Math.round(performance.now() - started), msg: String(error?.message || '').slice(0, 200) };
  } finally { clearTimeout(timer); }
}

const listOf = data => Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : [];
// 接口失败的可读说明（不含请求头）。
export function apiFailure(result) {
  if (!result || result.ok) return '';
  if (result.error === 'NO_TOKEN') return '专用浏览器里没有 AutoDL 登录信息';
  if (result.error === 'HTTP') return '接口返回 HTTP ' + result.status;
  if (result.error === 'FORMAT') return '接口返回的不是 JSON：' + ['HTTP ' + result.status, result.type,
    result.size ? '共 ' + result.size + ' 字符' : '空内容', result.title && '网页标题「' + result.title + '」'].filter(Boolean).join('，');
  if (result.error === 'CODE') return result.code === 'AuthorizeFailed' ? 'AutoDL 登录已失效'
    : result.code ? '接口返回 ' + result.code + (result.msg ? '：' + result.msg : '')
    : '接口返回的结果没有 code' + (result.msg ? '：' + result.msg : '') + (result.keys ? '；字段 ' + result.keys : '');
  if (result.error === 'TIMEOUT') return '接口超时';
  return '请求失败' + (result.msg ? '：' + result.msg : '');
}
// 登录信息缺失或失效（专用浏览器里没有 Token，或接口返回 AuthorizeFailed）：快速扫描据此打开新建页核对登录，不读页面上的主机。
export const apiLoginProblem = result => result?.error === 'NO_TOKEN' || (result?.error === 'CODE' && result.code === 'AuthorizeFailed');
// 地区名称 → region_sign。只按网站返回的名称精确匹配，不猜测；仅供弹性部署的地区不算。
export function regionSigns(data, name) {
  const rows = listOf(data).filter(row => row && row.region_name === name && row.used_for !== 'deployment');
  return [...new Set(rows.flatMap(row => Array.isArray(row.region_sign) ? row.region_sign : [row.region_sign])
    .filter(sign => typeof sign === 'string' && sign))];
}
// 与网站创建页一致的列表查询：按量计费、所选地区、型号；gpu_idle_num 就是页面上的「GPU数量」筛选。
// models 可以有多个（页面的型号筛选本身可多选）；sort 为 'idle-desc' 时按空闲 GPU 从多到少排序（页面「空闲GPU」列的排序）。
export function machineQuery({ signs, model, models = [model], gpuCount, pageIndex = 1, pageSize = 10, sort = null }) {
  return { charge_type: 'payg', region_sign: '', region_sign_list: signs, gpu_type_name: models, machine_tag_name: [],
    gpu_idle_num: gpuCount, mount_net_disk: false, instance_disk_size_order: '', pay_price_order: '', gpu_idle_type: sort === 'idle-desc' ? 'desc' : '',
    default_order: sort !== 'idle-desc', cpu_arch: [], chip_corp: [], page_index: pageIndex, page_size: pageSize };
}
// 只列出一台主机的创建页地址（网站路由 create/:region/:id/:num/:chargeType）。
const SIGN = /^[A-Za-z0-9_-]{1,40}$/, MACHINE_ID = /^[A-Za-z0-9_-]{4,64}$/;
export const CREATE_PATH = /^\/create(?:\/[A-Za-z0-9_-]{1,40}\/[A-Za-z0-9_-]{4,64}\/\d{1,2}\/payg)?\/?$/;
export function hostRoute(host, gpuCount) {
  if (!SIGN.test(host?.sign || '') || !MACHINE_ID.test(host?.id || '') || !Number.isInteger(gpuCount)) return null;
  return `/create/${host.sign}/${host.id}/${gpuCount}/payg`;
}
// 地区名称 → 各自的 region_sign；同时给出 sign → 名称，用于把一次请求读到的主机按地区归类。
export function regionSignMap(data, regions) {
  const byRegion = new Map(regions.map(region => [region, regionSigns(data, region)])), bySign = new Map();
  for (const [region, signs] of byRegion) for (const sign of signs) if (!bySign.has(sign)) bySign.set(sign, region);
  return { byRegion, bySign };
}
export const machinePage = data => ({ list: listOf(data), total: Number.isFinite(Number(data?.result_total)) ? Number(data.result_total) : null });
const num = value => value === null || value === undefined || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
// 接口主机 → 与页面解析（parseHostRow）相同的字段。显示规则与网站一致：离线（on_line 3～6）或实例数已满时空闲显示为 0，单选框不可选。
// price 是按量计费的单卡价，未计会员折扣与优惠券；页面显示的是折扣后价格，二者可能不同。
export function hostFromMachine(machine, region) {
  const offline = [3, 4, 5, 6].includes(machine.on_line), idle = num(machine.gpu_idle_num);
  const slots = num(machine.max_instance_num) > num(machine.binding_instance_num);
  const sku = Array.isArray(machine.machine_sku_info) ? machine.machine_sku_info[0] : null, base = num(sku?.current_price);
  const expand = num(machine.max_data_disk_expand_size);
  return { id: String(machine.machine_id || ''), number: String(machine.machine_alias || ''), region, sign: String(machine.region_sign || ''),
    gpuModel: String(machine.gpu_name || ''), available: idle === null ? null : offline || !slots ? 0 : idle, total: num(machine.gpu_number),
    expandableGB: expand === null ? null : Math.floor(expand / GB), driver: machine.chip_corp === 'cpu' ? '' : String(machine.driver_version || '-'),
    maxCuda: ['huawei', 'mthreads'].includes(machine.chip_corp) ? '' : String(machine.highest_cuda_version ?? ''),
    price: base === null ? null : Math.round(base) / 1000, disabled: offline || !(idle && slots) };
}
// ---- 接口下单 ----
export const ORDER_CREATE = 'api/v1/order/instance/create/payg';
export const ORDER_CLONE = 'api/v1/order/instance/clone/payg';
export const OFFICIAL_IMAGES = 'api/v1/image/all';
export const PRIVATE_IMAGES = 'api/v1/image/private/get';
export const INSTANCE_LIST = 'api/v1/instance';
export const INSTANCE_EXIST = 'api/v1/instance/exist';
// 与实例列表页显示的实例 ID 格式相同（见 dom.mjs）。
export const INSTANCE_ID = /^[a-z0-9]{8,24}-[a-z0-9]{6,24}$/i;
const IMAGE_UUID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
// 网站对安培（CUDA 11 以下）、Ada（11.3 以下）架构的提示只在页面上弹出，所以环境 CUDA 低于 11.3 时仍在页面提交。
export function orderCudaOk(value) {
  const cuda = cudaParts(value);
  return !!cuda && (cuda[0] > 11 || (cuda[0] === 11 && cuda[1] >= 3));
}
// 适用范围：自动创建并开机、快速扫描（按官方报价）、不是摩尔线程；新建另要官方镜像或我的镜像、CUDA 不低于 11.3。
// 迁移克隆的镜像随源实例，源环境 CUDA 要到读出源实例后才知道，准备时再核对（见 apiPrepare）。其余任务照旧在页面上点。
export function apiOrderApplies(c) {
  if (!(c?.action === 'execute' && c.paidConsent === true && c.scanMethod === 'api' && c.pricePolicy === 'official'
    && !c.musa && Array.isArray(c.regions) && !c.regions.includes(MUSA_REGION))) return false;
  return c.mode === 'clone' || (c.mode === 'create' && ['official', 'private'].includes(createImageSource(c)) && orderCudaOk(c.cuda));
}
// 与网站选镜像时一致：按主机的芯片厂商和 CPU 架构查询（CPU 主机不带厂商）。
export function imageQuery(machine) {
  const corp = typeof machine?.chip_corp === 'string' ? machine.chip_corp : '', arch = typeof machine?.cpu_arch === 'string' ? machine.cpu_arch : '';
  return { cpu_arch: arch ? [arch] : [], chip_corp: corp && corp !== 'cpu' ? [corp] : [] };
}
// 镜像是否适用于这台主机，与网站新建页的规则一致（主机变化后不适用时网站会清空所选镜像）：主机有芯片厂商时，镜像的芯片厂商和 CPU 架构都要与主机相同，
// CPU 主机只比架构；缺的字段按空字符串比较。返回问题说明，适用时为空字符串。
const chipOf = value => ({ corp: typeof value?.chip_corp === 'string' ? value.chip_corp : '', arch: typeof value?.cpu_arch === 'string' ? value.cpu_arch : '' });
export function imageHostProblem(image, machine) {
  const own = chipOf(image), host = chipOf(machine);
  const fits = !host.corp ? !!own.corp : host.corp === 'cpu' ? own.arch === host.arch : own.corp === host.corp && own.arch === host.arch;
  if (fits) return '';
  return own.corp || own.arch ? '与这台主机的芯片或 CPU 架构不一致' : '没有芯片厂商和 CPU 架构信息，无法确认是否适用于这台主机';
}
// 官方镜像是四级菜单（框架名称 / 框架版本 / Python版本 / CUDA版本），每级显示 label；最后一级的 label_name 带镜像 UUID（uuid）、CUDA（v）和芯片信息。
// 按网站显示的文字逐级精确匹配任务路径，只有唯一一条才用。返回 { uuid, cuda, label } 或 { problem }。
export function officialImage(tree, path, cuda, machine = {}) {
  if (!Array.isArray(path) || path.length !== 4) return { problem: '任务的官方镜像路径不是四级' };
  const found = [], wanted = '「' + path.join(' / ') + '」';
  const walk = (nodes, level, labels) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (typeof node?.label !== 'string' || imageLabel(node.label, level) !== imageLabel(path[level], level)) continue;
      if (level < 3) walk(node.children, level + 1, [...labels, node.label.trim()]);
      else found.push({ node, labels: [...labels, node.label.trim()] });
    }
  };
  walk(tree, 0, []);
  if (!found.length) return { problem: '官方镜像列表里没有' + wanted };
  if (found.length > 1) return { problem: '官方镜像列表里有 ' + found.length + ' 个' + wanted + '，无法确认是哪一个' };
  const [{ node, labels }] = found, leaf = node.label_name;
  if (!leaf || typeof leaf !== 'object' || (Array.isArray(node.children) && node.children.length)) return { problem: '官方镜像' + wanted + '最后一级的结构无法识别' };
  if (typeof leaf.uuid !== 'string' || !IMAGE_UUID.test(leaf.uuid)) return { problem: '官方镜像' + wanted + '没有可识别的 UUID' };
  const leafCuda = imageCuda(String(leaf.v ?? ''));
  if (leafCuda !== cuda) return { problem: '官方镜像' + wanted + '的 CUDA 为 ' + (leafCuda || String(leaf.v || '未知').slice(0, 20)) + '，与任务的 CUDA ' + cuda + ' 不一致' };
  const chip = imageHostProblem(leaf, machine);
  if (chip) return { problem: '官方镜像' + wanted + chip };
  return { uuid: leaf.uuid, cuda: leafCuda, label: labels.join(' / ') };
}
// 我的镜像：网站新建页的下拉列表（按主机的芯片和架构查询），每项有 image_uuid、name、cuda_v、chip_corp、cpu_arch。
// UUID 唯一、名称和 CUDA 都与任务一致、芯片和架构适用于这台主机才用。
export function privateImage(data, ref, cuda, machine = {}) {
  const rows = listOf(data).filter(row => row && row.image_uuid === ref?.id), wanted = '「' + ref?.name + '」';
  if (!rows.length) return { problem: '「我的镜像」列表里没有' + wanted + '（UUID ' + ref?.id + '；可能不适用于这台主机或尚未就绪）' };
  if (rows.length > 1) return { problem: '「我的镜像」列表里有 ' + rows.length + ' 个 UUID 为 ' + ref.id + ' 的镜像' };
  const [row] = rows, rowCuda = imageCuda(String(row.cuda_v ?? ''));
  if (row.name !== ref.name) return { problem: '「我的镜像」里这个 UUID 的名称是「' + String(row.name ?? '').slice(0, 60) + '」，不是' + wanted };
  if (rowCuda !== cuda) return { problem: '「我的镜像」' + wanted + '的 CUDA 为 ' + (rowCuda || String(row.cuda_v || '未知').slice(0, 20)) + '，与任务的 CUDA ' + cuda + ' 不一致' };
  const chip = imageHostProblem(row, machine);
  if (chip) return { problem: '「我的镜像」' + wanted + chip };
  return { uuid: ref.id, cuda: rowCuda, name: row.name };
}
// 数据盘扩容的日费（元/日，未计会员折扣，向上取到分）：网站按主机的 data_disk_expand_price.daily_price（千分之一元/GB/日）计算。读不到时为 null。
export function diskDaily(machine, gb) {
  if (!(gb > 0)) return 0;
  const price = num(machine?.data_disk_expand_price?.daily_price);
  return price === null || price < 0 ? null : Math.ceil(price * gb / 10 - 1e-9) / 100;
}
// 与实例列表页默认查询一致：不按状态、计费方式、名称、标签或子账号筛选。
export const instanceQuery = (pageIndex, pageSize) => ({ page_index: pageIndex, page_size: pageSize, status: [], charge_type: [], sub_name: '', unbind_sub_user: false });
// 实例列表接口的一行 → 对账所用的字段。实例列表页显示的就是这几个字段：uuid（实例 ID）、地区 / 主机号、型号 * 卡数。
export const instanceFromRow = row => ({ id: String(row?.uuid ?? ''), region: String(row?.region_name ?? ''), hostNumber: String(row?.machine_alias ?? ''),
  gpuModel: String(row?.snapshot_gpu_alias_name ?? ''), gpuCount: num(row?.req_gpu_amount) });
// 新建、按量计费、官方镜像或我的镜像时网站发出的下单请求体：字段与网站一致，不用优惠券，扩容按字节，duration 为网站默认的 1。
export function orderBody({ machineId, gpuCount, extraDiskGB = 0, baseImageUuid = '', privateImageUuid = '' }) {
  const expand = extraDiskGB > 0 ? extraDiskGB * GB : 0;
  return {
    instance_info: { machine_id: machineId, charge_type: 'payg', req_gpu_amount: gpuCount, base_image_uuid: baseImageUuid, private_image_uuid: privateImageUuid,
      reproduction_uuid: '', cg_application_uuid: '', cg_application_info: { image_name: '', current_version_id: 0, current_version: '', image_id: 0 },
      instance_name: '', expand_data_disk: expand, reproduction_id: 0 },
    price_info: { coupon_id_list: [], machine_id: machineId, charge_type: 'payg', duration: 1, num: gpuCount, expand_data_disk: expand },
  };
}
// 迁移克隆：网站克隆页（clone-instance 路由）下单要带上的源实例字段，由克隆对话框按源实例写进克隆页地址，克隆页原样带上。
// 这几个都在、而且像网站生成的值才用（cg_application_info 没有时与网站一样按 {}）；否则返回 { problem }，本轮改在页面提交。
// chip 是源镜像的芯片厂商和 CPU 架构（地址里的 chip_corp、cpu_arch），用来核对目标主机。
const URL_UUID = /^(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,127})?$/;
const CLONE_ORDER_FIELDS = ['base_image_uuid', 'private_image_uuid', 'reproduction_uuid', 'cg_application_uuid'];
export function cloneOrderFields(url) {
  const q = url.searchParams, missing = [...CLONE_ORDER_FIELDS, 'reproduction_id'].filter(name => !q.has(name));
  if (missing.length) return { problem: '克隆页地址缺少 ' + missing.join('、') };
  const odd = CLONE_ORDER_FIELDS.filter(name => !URL_UUID.test(q.get(name)));
  if (!/^\d{1,12}$/.test(q.get('reproduction_id'))) odd.push('reproduction_id');
  const text = q.get('cg_application_info') || '';
  let app = {};
  if (text) { try { app = text.length <= 4000 ? JSON.parse(text) : null; } catch { app = null; } }
  if (!app || typeof app !== 'object' || Array.isArray(app)) odd.push('cg_application_info');
  if (odd.length) return { problem: '克隆页地址里的 ' + odd.join('、') + ' 无法识别' };
  return { fields: { baseImageUuid: q.get('base_image_uuid'), privateImageUuid: q.get('private_image_uuid'), reproductionUuid: q.get('reproduction_uuid'),
    cgApplicationUuid: q.get('cg_application_uuid'), cgApplicationInfo: app, reproductionId: Number(q.get('reproduction_id')),
    copyDataDisk: !!q.get('copy_data_disk'), ftSparse: !!q.get('ft_sparse') },
    chip: { chip_corp: q.get('chip_corp') || '', cpu_arch: q.get('cpu_arch') || '' } };
}
// 迁移克隆、按量计费时网站克隆页发出的下单请求体：instance_uuid 为源实例；主机、卡数、扩容（按字节）与新建相同，不用优惠券；
// 源实例字段取自克隆页地址（见 cloneOrderFields）；不把源实例的自定义服务地址转给新实例（本程序要求克隆页地址的 use_address 为空）。
export function cloneOrderBody({ sourceId, machineId, gpuCount, extraDiskGB = 0, fields }) {
  const expand = extraDiskGB > 0 ? extraDiskGB * GB : 0;
  return {
    instance_uuid: sourceId,
    instance_info: { machine_id: machineId, charge_type: 'payg', req_gpu_amount: gpuCount, base_image_uuid: fields.baseImageUuid, instance_name: '',
      private_image_uuid: fields.privateImageUuid, reproduction_uuid: fields.reproductionUuid, cg_application_uuid: fields.cgApplicationUuid,
      cg_application_info: fields.cgApplicationInfo, expand_data_disk: expand, copy_data_disk_after_clone: fields.copyDataDisk,
      keep_src_user_service_address_after_clone: false, reproduction_id: fields.reproductionId, ft_sparse: fields.ftSparse },
    price_info: { coupon_id_list: [], machine_id: machineId, charge_type: 'payg', duration: 1, num: gpuCount, expand_data_disk: expand },
  };
}
// 迁移克隆的源实例（实例列表接口的一行）：仍在、已关机（status 为 shutdown）、在任务地区、GPU 规格与打开克隆页时读到的相同；
// 复制数据盘时，数据盘扩容容量（expand_data_disk_size，克隆对话框写进克隆页地址的 expand_size 就是它）与克隆页地址里的相同。
// 只认 shutdown：其余关机类状态（如开机失败后关机）交给页面核对。返回问题说明，都对得上时为空字符串。
export function sourceRowProblem(row, config, previous, diskBytes = null) {
  if (!row) return '实例列表接口里没有源实例';
  const now = instanceFromRow(row);
  if (row.status !== 'shutdown') return '源实例状态为「' + (String(row.status ?? '').slice(0, 40) || '未知') + '」，不是已关机';
  if (now.region !== config.regions?.[0]) return '源实例地区为「' + (now.region.slice(0, 20) || '未知') + '」，与任务地区不一致';
  if (!previous || gpuKey(now.gpuModel) !== gpuKey(previous.gpuModel) || now.gpuCount !== previous.gpuCount) return '源实例的 GPU 规格与打开克隆页时读到的不同';
  if (diskBytes === null) return '';
  const bytes = num(row.expand_data_disk_size);
  if (bytes === null) return '实例列表接口没有给出源实例的数据盘扩容容量';
  return bytes === diskBytes ? '' : '源实例的数据盘扩容容量已改变';
}
// 网站认识的下单失败码（新建页按这些码弹出不同提示；克隆页认其中充值、实名两种，其余直接显示返回的说明）。stock：这台主机的卡已被租走；account：账户问题。
export const ORDER_CODES = Object.freeze({
  MachineGpuNumUpdateFailed: { kind: 'stock', text: '该主机空闲GPU数量不足，请更换主机' },
  TORecharge: { kind: 'account', text: '余额不足，请先充值' },
  TORealName: { kind: 'account', text: '需要先完成实名认证' },
  OrderUnpaidMoreThanThree: { kind: 'account', text: '您已有3个未支付的订单，请先完成支付' },
});
// 下单结果：created（成功；id 为新实例 ID，读不出时为 null）、rejected（平台返回了失败码）、unclear（请求可能已到平台，但没拿到明确结果）。
export function orderOutcome(result) {
  if (result?.ok) {
    const id = typeof result.data === 'string' ? result.data : '';
    return { kind: 'created', id: INSTANCE_ID.test(id) ? id : null };
  }
  if (result?.error === 'CODE' && result.code) return { kind: 'rejected', code: result.code, msg: result.msg || '', known: ORDER_CODES[result.code] || null };
  return { kind: 'unclear', reason: apiFailure(result) || '没有收到结果' };
}
const FIELDS = ['number', 'gpuModel', 'available', 'total', 'driver', 'maxCuda', 'expandableGB', 'disabled'];
const same = (field, a, b) => field === 'gpuModel' ? gpuKey(a) === gpuKey(b) : a === b;
// 试读对比：先按主机 ID 对齐；一台都对不上时改按主机号对齐。价格单独统计（页面价可能含会员折扣）。
export function compareHosts(apiHosts, domHosts) {
  const byId = new Map(domHosts.map(host => [host.id, host]));
  const matchedBy = apiHosts.some(host => byId.has(host.id)) || !apiHosts.length || !domHosts.length ? 'id' : 'number';
  const key = host => matchedBy === 'id' ? host.id : host.number;
  const dom = new Map(domHosts.map(host => [key(host), host])), api = new Map(apiHosts.map(host => [key(host), host]));
  const diffs = [], prices = [];
  let matched = 0;
  for (const [id, a] of api) {
    const b = dom.get(id);
    if (!b) continue;
    matched++;
    for (const field of FIELDS) if (!same(field, a[field], b[field])) diffs.push({ number: a.number || b.number, field, api: a[field], dom: b[field] });
    if (Number.isFinite(a.price) && Number.isFinite(b.price) && a.price > 0) prices.push(Math.round(b.price / a.price * 1000) / 1000);
  }
  const label = host => host.number || host.id;
  return { matchedBy, matched, apiCount: api.size, domCount: dom.size,
    onlyApi: [...api.keys()].filter(id => !dom.has(id)).map(id => label(api.get(id))),
    onlyDom: [...dom.keys()].filter(id => !api.has(id)).map(id => label(dom.get(id))),
    diffs, priceRatios: [...new Set(prices)].sort((a, b) => a - b) };
}
