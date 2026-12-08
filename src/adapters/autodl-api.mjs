// AutoDL 网站创建页自己调用的主机列表接口。不是官方公开 API，字段可能随网站更新变化。
// 只读：只查地区列表和主机列表，不下单。请求在已登录的专用浏览器页面里发出，登录 Token 不离开浏览器，
// 返回给本程序的只有接口数据，不含请求头。字段含义按 2026-12-01 读到的网站前端代码整理。
import { gpuKey } from '../matching.mjs';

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
    let json = null;
    try { json = await response.json(); } catch {}
    if (!response.ok) return { ok: false, error: 'HTTP', status: response.status, ms };
    if (!json || json.code !== 'Success') return { ok: false, error: 'CODE', status: response.status, ms,
      code: String(json?.code ?? '').slice(0, 60), msg: String(json?.msg ?? '').slice(0, 200) };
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
  if (result.error === 'CODE') return result.code === 'AuthorizeFailed' ? 'AutoDL 登录已失效' : '接口返回 ' + (result.code || '未知结果') + (result.msg ? '：' + result.msg : '');
  if (result.error === 'TIMEOUT') return '接口超时';
  return '请求失败' + (result.msg ? '：' + result.msg : '');
}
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
