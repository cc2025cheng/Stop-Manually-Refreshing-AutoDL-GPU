import test from 'node:test';
import assert from 'node:assert/strict';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { pageApiRequest, apiFailure, regionSigns, machineQuery, machinePage, hostFromMachine, compareHosts, MACHINE_LIST, REGION_LIST } from '../src/adapters/autodl-api.mjs';
import { AppError } from '../src/errors.mjs';
// 合成数据：不连接 AutoDL，不使用真实登录信息。
const TOKEN = 'synthetic-token-not-real';
const GB = 1024 ** 3;
const machine = (id, extra = {}) => ({ machine_id: id, machine_alias: id + '机', region_sign: 'beijingDC2', gpu_name: 'RTX 4090', gpu_idle_num: 2, gpu_number: 8,
  on_line: 1, max_instance_num: 8, binding_instance_num: 1, driver_version: '570.1', highest_cuda_version: '12.8', chip_corp: 'nvidia',
  max_data_disk_expand_size: 500 * GB, machine_sku_info: [{ current_price: 2180 }], ...extra });

async function withPage({ storage = {}, respond }, work) {
  const saved = { window: globalThis.window, fetch: globalThis.fetch }, calls = [];
  globalThis.window = { localStorage: { getItem: key => storage[key] ?? null } };
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return respond(url, options); };
  try { return await work(calls); } finally { globalThis.window = saved.window; globalThis.fetch = saved.fetch; }
}
const reply = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json;charset=UTF-8' } });

test('页面内请求：带登录信息和版本号，子账号改走 sub_user；返回结果不含登录信息', async () => {
  const storage = { token: TOKEN, app_version: JSON.stringify({ version: 'v9.9.9' }) };
  await withPage({ storage, respond: () => reply({ code: 'Success', data: { list: [machine('h1')], result_total: 1 } }) }, async calls => {
    const result = await pageApiRequest({ path: MACHINE_LIST, method: 'POST', body: machineQuery({ signs: ['beijingDC2'], model: 'RTX 4090', gpuCount: 1 }) });
    assert.equal(result.ok, true); assert.equal(result.subUser, false); assert.equal(machinePage(result.data).total, 1);
    assert.equal(calls[0].url, '/api/v1/user/machine/list'); assert.equal(calls[0].options.method, 'POST');
    assert.equal(calls[0].options.headers.Authorization, TOKEN); assert.equal(calls[0].options.headers.AppVersion, 'v9.9.9');
    assert.deepEqual(JSON.parse(calls[0].options.body).region_sign_list, ['beijingDC2']);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  });
  await withPage({ storage: { ...storage, user: JSON.stringify({ sub_name: 'synthetic-sub' }) }, respond: () => reply({ code: 'Success', data: [] }) }, async calls => {
    const result = await pageApiRequest({ path: REGION_LIST });
    assert.equal(result.subUser, true); assert.equal(calls[0].url, '/api/v1/sub_user/region/list'); assert.equal(calls[0].options.method, 'GET');
  });
});
test('页面内请求：没有登录信息不发请求；登录失效、HTTP 错误和超时都给出可读原因', async () => {
  await withPage({ respond: () => { throw Error('不应发出请求'); } }, async calls => {
    const result = await pageApiRequest({ path: REGION_LIST });
    assert.equal(result.error, 'NO_TOKEN'); assert.equal(calls.length, 0); assert.match(apiFailure(result), /没有 AutoDL 登录信息/);
  });
  await withPage({ storage: { token: TOKEN }, respond: () => reply({ code: 'AuthorizeFailed', msg: '合成：登录失效' }) }, async () => {
    const result = await pageApiRequest({ path: REGION_LIST });
    assert.equal(result.error, 'CODE'); assert.equal(apiFailure(result), 'AutoDL 登录已失效');
  });
  await withPage({ storage: { token: TOKEN }, respond: () => reply({}, 500) }, async () => {
    assert.equal(apiFailure(await pageApiRequest({ path: REGION_LIST })), '接口返回 HTTP 500');
  });
  await withPage({ storage: { token: TOKEN }, respond: (url, { signal }) => new Promise((resolve, reject) => signal.addEventListener('abort', () => {
    const error = Error('aborted'); error.name = 'AbortError'; reject(error); })) }, async () => {
    assert.equal(apiFailure(await pageApiRequest({ path: REGION_LIST, timeoutMs: 20 })), '接口超时');
  });
});
// 2026-12-26 真实运行的日志只写了「接口返回 未知结果」：HTTP 成功，但正文不是 JSON 或没有 code，原来的写法看不出返回了什么。
test('页面内请求：返回的不是 JSON 或没有 code 时，原因写明 HTTP 状态、内容类型、长度和网页标题，不写正文', async () => {
  const html = '<!DOCTYPE html><html><head><title>\n  合成验证页 \n</title></head><body>synthetic-body-not-logged</body></html>';
  await withPage({ storage: { token: TOKEN }, respond: () => new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }) }, async () => {
    const result = await pageApiRequest({ path: MACHINE_LIST, method: 'POST', body: {} });
    assert.equal(result.ok, false); assert.equal(result.error, 'FORMAT');
    assert.equal(apiFailure(result), '接口返回的不是 JSON：HTTP 200，text/html，共 ' + html.length + ' 字符，网页标题「合成验证页」');
    assert.ok(!JSON.stringify(result).includes('synthetic-body-not-logged'));
  });
  await withPage({ storage: { token: TOKEN }, respond: () => new Response('', { status: 200 }) }, async () => {
    assert.equal(apiFailure(await pageApiRequest({ path: REGION_LIST })), '接口返回的不是 JSON：HTTP 200，text/plain，空内容');
  });
  await withPage({ storage: { token: TOKEN }, respond: () => reply({ data: null, error: 'synthetic' }) }, async () => {
    assert.equal(apiFailure(await pageApiRequest({ path: REGION_LIST })), '接口返回的结果没有 code；字段 data、error');
  });
  await withPage({ storage: { token: TOKEN }, respond: () => reply({ code: '', msg: '合成：系统繁忙' }) }, async () => {
    assert.equal(apiFailure(await pageApiRequest({ path: REGION_LIST })), '接口返回的结果没有 code：合成：系统繁忙；字段 code、msg');
  });
  await withPage({ storage: { token: TOKEN }, respond: () => reply({ code: 'SyntheticBusy', msg: '合成：稍后再试' }) }, async () => {
    const result = await pageApiRequest({ path: REGION_LIST });
    assert.equal(apiFailure(result), '接口返回 SyntheticBusy：合成：稍后再试'); assert.equal(result.keys, undefined);
  });
});
test('接口主机转换与页面显示规则一致：离线或实例数已满时空闲为 0，不可选', () => {
  const host = hostFromMachine(machine('h1'), '北京B区');
  assert.deepEqual(host, { id: 'h1', number: 'h1机', region: '北京B区', sign: 'beijingDC2', gpuModel: 'RTX 4090', available: 2, total: 8,
    expandableGB: 500, driver: '570.1', maxCuda: '12.8', price: 2.18, disabled: false });
  assert.deepEqual([4, 6].map(on_line => hostFromMachine(machine('h2', { on_line }), '北京B区')).map(h => [h.available, h.disabled]), [[0, true], [0, true]]);
  const full = hostFromMachine(machine('h3', { binding_instance_num: 8 }), '北京B区');
  assert.equal(full.available, 0); assert.equal(full.disabled, true);
  const musa = hostFromMachine(machine('h4', { chip_corp: 'mthreads', driver_version: '', highest_cuda_version: '' }), '摩尔线程专区');
  assert.equal(musa.maxCuda, ''); assert.equal(musa.driver, '-');
  const unknown = hostFromMachine({ machine_id: 'h5' }, '北京B区');
  assert.equal(unknown.available, null); assert.equal(unknown.price, null); assert.equal(unknown.expandableGB, null); assert.equal(unknown.disabled, true);
});
test('地区代码按名称精确匹配，排除仅供弹性部署的地区', () => {
  const list = [{ region_name: '北京B区', region_sign: 'beijingDC2' }, { region_name: '北京B区', region_sign: ['beijingDC2', 'beijingDC2b'] },
    { region_name: '北京B区', region_sign: 'deploy-only', used_for: 'deployment' }, { region_name: '北京A区', region_sign: 'beijingDC1' }];
  assert.deepEqual(regionSigns(list, '北京B区'), ['beijingDC2', 'beijingDC2b']);
  assert.deepEqual(regionSigns({ list }, '北京A区'), ['beijingDC1']);
  assert.deepEqual(regionSigns(list, '北京'), []); assert.deepEqual(regionSigns(null, '北京B区'), []);
});
test('对比：按主机 ID 对齐并列出差异；ID 对不上时按主机号对齐；价格只统计比例', () => {
  const api = ['a', 'b', 'c'].map(id => hostFromMachine(machine(id), '北京B区'));
  const dom = [{ ...api[0], price: 1.962 }, { ...api[1], available: 1 }, { ...api[2], id: 'd', number: 'd机' }];
  const result = compareHosts(api, dom);
  assert.equal(result.matchedBy, 'id'); assert.equal(result.matched, 2);
  assert.deepEqual(result.onlyApi, ['c机']); assert.deepEqual(result.onlyDom, ['d机']);
  assert.deepEqual(result.diffs, [{ number: 'b机', field: 'available', api: 2, dom: 1 }]);
  assert.deepEqual(result.priceRatios, [0.9, 1]);
  const renamed = compareHosts(api, api.map(host => ({ ...host, id: 'page-' + host.id })));
  assert.equal(renamed.matchedBy, 'number'); assert.equal(renamed.matched, 3); assert.deepEqual(renamed.diffs, []);
});

// 试读编排：接口替身按每页条数分页；页面替身返回同一批主机。
function trialAdapter({ total = 25, honor = true, domHosts = null, routeRows = null } = {}) {
  const adapter = new AutoDLBrowserAdapter('unused-isolated-api-trial-profile');
  const machines = Array.from({ length: total }, (_, i) => machine('m' + i, i === 0 ? { gpu_idle_num: 0 } : {}));
  const requests = [], visited = [];
  const tab = { evaluate: async (fn, args) => {
    assert.equal(fn, pageApiRequest);
    requests.push(args);
    if (args.path === REGION_LIST) return { ok: true, ms: 5, data: [{ region_name: '北京B区', region_sign: 'beijingDC2' }] };
    const size = honor ? args.body.page_size : 10, start = (args.body.page_index - 1) * size;
    return { ok: true, ms: 7, data: { list: machines.slice(start, start + size), result_total: total } };
  } };
  const pageHosts = domHosts || machines.map(row => hostFromMachine(row, '北京B区'));
  const view = { goto: async url => { visited.push(url); }, radio: async () => {}, selectModel: async () => {},
    scanHosts: async () => ({ hosts: pageHosts, pages: Math.ceil(total / 10), exhausted: true, stalled: false }),
    readHosts: async () => routeRows ?? [pageHosts[1]] };
  adapter.withModelTab = async (work, options) => { assert.equal(options.code, 'API_TRIAL'); return work(view, tab); };
  return { adapter, requests, visited, view };
}
test('快速扫描试读：服务器接受每页 100 台时两次请求读完，结果一致，单台主机地址可用', async () => {
  const { adapter, requests, visited } = trialAdapter();
  const report = await adapter.apiTrial({ regions: ['北京B区'], gpuModels: ['RTX 4090'], gpuCount: 1 });
  assert.deepEqual(report.verdict, { api: true, apiAll: true, pageSize: 'honored', sameHosts: true, sameFields: true, route: true });
  const [combo] = report.combos;
  assert.equal(combo.api.count, 25); assert.equal(combo.api.requests, 2); assert.equal(combo.api.pageSize.returned, 25);
  assert.equal(combo.api.hosts, undefined); assert.equal(combo.api.sample.length, 3); assert.equal(combo.dom.hosts, undefined);
  assert.deepEqual(requests.map(r => r.path), [REGION_LIST, MACHINE_LIST, MACHINE_LIST]);
  assert.deepEqual(requests.slice(1).map(r => [r.body.page_size, r.body.gpu_idle_num, r.body.gpu_type_name[0]]), [[10, 1, 'RTX 4090'], [100, 1, 'RTX 4090']]);
  // 单台主机地址用第一台空闲够数的主机（m0 空闲为 0，跳过）。
  assert.deepEqual(visited, ['https://www.autodl.com/create', 'https://www.autodl.com/create/beijingDC2/m1/1/payg']);
  assert.equal(report.route.number, 'm1机'); assert.equal(report.route.sameHost, true);
});
test('快速扫描试读：服务器只返回每页 10 台时逐页读完，并如实标记；页面多出的主机和差异都列出', async () => {
  const { adapter, requests } = trialAdapter({ honor: false });
  const report = await adapter.apiTrial({ regions: ['北京B区'], gpuModels: ['RTX 4090'], gpuCount: 1 });
  assert.equal(report.verdict.pageSize, 'capped'); assert.equal(report.combos[0].api.count, 25); assert.equal(report.combos[0].api.requests, 4);
  assert.deepEqual(requests.slice(3).map(r => [r.body.page_index, r.body.page_size]), [[2, 10], [3, 10]]);
  const extra = trialAdapter({ total: 3, domHosts: [{ ...hostFromMachine(machine('m1'), '北京B区'), maxCuda: '12.4' }, hostFromMachine(machine('x'), '北京B区')], routeRows: [] });
  const mismatch = await extra.adapter.apiTrial({ regions: ['北京B区', '西北B区'], gpuModels: ['RTX 4090'], gpuCount: 1 });
  assert.equal(mismatch.verdict.sameHosts, false); assert.equal(mismatch.verdict.sameFields, false); assert.equal(mismatch.verdict.route, false);
  assert.equal(mismatch.verdict.pageSize, 'unknown'); assert.equal(mismatch.verdict.apiAll, false);
  assert.deepEqual(mismatch.combos[0].compare.onlyDom, ['x机']); assert.deepEqual(mismatch.combos[0].compare.diffs, [{ number: 'm1机', field: 'maxCuda', api: '12.8', dom: '12.4' }]);
  assert.match(mismatch.combos[1].api.error, /没有“西北B区”/);
});
test('快速扫描试读：页面读取失败只记在该组合；登录失效等会话问题直接停止', async () => {
  const failing = trialAdapter();
  failing.view.selectModel = async () => { throw new AppError('MODEL_MISSING', '合成：没有此型号', { absent: true }); };
  const report = await failing.adapter.apiTrial({ regions: ['北京B区'], gpuModels: ['RTX 4090'], gpuCount: 1 });
  assert.equal(report.combos[0].dom.ok, false); assert.match(report.combos[0].dom.error, /没有此型号/); assert.equal(report.combos[0].compare, null);
  const expired = trialAdapter();
  expired.view.radio = async () => { throw new AppError('LOGIN_REQUIRED', '合成：登录失效'); };
  await assert.rejects(expired.adapter.apiTrial({ regions: ['北京B区'], gpuModels: ['RTX 4090'], gpuCount: 1 }), error => error.code === 'LOGIN_REQUIRED');
});
