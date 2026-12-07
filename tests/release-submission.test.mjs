import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.mjs';
import { Engine } from '../src/engine.mjs';
import { blocksTask } from '../src/task-conflicts.mjs';
import { AutoDLBrowserAdapter } from '../src/adapters/autodl.mjs';
import { testConfig } from './fixtures/config.mjs';
import { fixture } from './helpers.mjs';
// Issue #3：点击后平台提示“该主机已租满”，程序却判为结果不明，任务一直待核对，旧提交记录又挡住新建任务。
// 用户到 AutoDL 核对后，可以明确确认未创建并解除这条提交记录。全部为内存合成数据与临时目录，不访问 AutoDL、不发送通知。
const pending = (f, patch = {}) => {
  const operation = { id: 'synthetic-op-0001', stage: 'click_started', at: f.clock() - 3 * 60000, clickedAt: f.clock() - 3 * 60000 + 500,
    baselineIds: ['synthetic-old00001'], noAutoBind: true, quote: { host: { number: '922机', region: '北京B区', gpuModel: 'RTX 4090' } } };
  f.store.patch(f.task, { state: 'cancelled', lastError: '合成：平台提示已租满，但原表单无法核实', ...patch, operation });
  return operation;
};
const release = (f, value = {}) => f.engine.releaseSubmission(f.task, { confirmed: true, operationId: f.task.operation?.id, ...value });
const execute = input => testConfig({ action: 'execute', paidConsent: true, ...input });
const isolatedAdapter = () => Object.assign(new AutoDLBrowserAdapter('unused-isolated-release-profile'), { claimedIds: () => new Set() });

test('解除提交记录需要明确确认、对应的提交记录与点击后至少 2 分钟；条件不符时原记录不变，也不读取列表', async t => {
  const f = fixture(t); let reads = 0;
  f.adapter.recheckSubmission = async () => { reads++; return { extra: [] }; };
  await assert.rejects(release(f), { code: 'STATE' });
  const op = pending(f);
  await assert.rejects(f.engine.releaseSubmission(f.task, { operationId: op.id }), { code: 'CONFIRM' });
  await assert.rejects(release(f, { operationId: 'synthetic-other-op' }), { code: 'TASK_CHANGED' });
  await assert.rejects(f.engine.releaseSubmission(f.task, { confirmed: true }), { code: 'TASK_CHANGED' });
  await assert.rejects(release(f, { knownIds: 'synthetic-id' }), { code: 'CONFIRM' });
  await assert.rejects(release(f, { knownIds: ['不是 实例 ID'] }), { code: 'CONFIRM' });
  f.store.patch(f.task, { operation: { ...op, clickedAt: f.clock() - 60000 } });
  await assert.rejects(release(f), { code: 'TOO_EARLY' });
  f.store.patch(f.task, { operation: op });
  f.engine.busy = true;
  try { await assert.rejects(release(f), { code: 'BUSY' }); } finally { f.engine.busy = false; }
  // 进行中的任务、已绑定目标实例的提交都不能解除。
  f.store.patch(f.task, { state: 'verifying' });
  await assert.rejects(release(f), { code: 'STATE' });
  f.store.patch(f.task, { state: 'cancelled', operation: { ...op, stage: 'accepted', receipt: { acceptedAt: op.at, instanceId: 'synthetic-target' } } });
  await assert.rejects(release(f), { code: 'STATE' });
  f.store.patch(f.task, { operation: op });
  assert.equal(reads, 0); assert.equal(f.task.operation, op); assert.equal(f.task.releasedSubmissions, undefined);
  assert.equal(blocksTask(f.task, f.task.config), true);
  // 后台停止期间不开始。
  await f.engine.stop();
  await assert.rejects(release(f), { code: 'BUSY' });
  assert.equal(reads, 0); assert.equal(f.task.operation, op);
});

test('列表有提交前没有的实例时不解除，标出与任务相符的实例；用户逐个确认不是这次点击创建的才解除，并记为已知', async t => {
  const f = fixture(t); const op = pending(f);
  f.adapter.extraInstances = [{ id: 'synthetic-match01', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1 },
    { id: 'synthetic-other01', region: '北京B区', gpuModel: 'L20', gpuCount: 1 }];
  const first = await release(f);
  assert.equal(first.released, false);
  assert.deepEqual(first.extra.map(i => [i.id, i.matchesTask]), [['synthetic-match01', true], ['synthetic-other01', false]]);
  assert.equal(f.task.operation, op); assert.equal(blocksTask(f.task, f.task.config), true);
  assert.match(f.task.logs.at(-1).message, /2 个提交前没有的实例.*提交记录保留/);
  // 只确认了一部分：仍不解除。
  assert.equal((await release(f, { knownIds: ['synthetic-other01'] })).released, false);
  assert.equal(f.task.operation, op);
  assert.deepEqual(await release(f, { knownIds: ['synthetic-match01', 'synthetic-other01'] }), { released: true, extra: [] });
  assert.deepEqual(f.task.submitRejections.at(-1).baselineIds, ['synthetic-old00001', 'synthetic-match01', 'synthetic-other01']);
  assert.deepEqual(f.task.releasedSubmissions.at(-1).knownIds, ['synthetic-match01', 'synthetic-other01']);
  assert.match(f.task.logs.at(-1).message, /synthetic-match01/);
});

test('读取实例列表期间提交记录变化时不解除', async t => {
  const f = fixture(t); const op = pending(f);
  f.adapter.recheckSubmission = async task => { f.store.patch(task, { operation: { ...op, recheckFailures: 1 } }); return { extra: [] }; };
  await assert.rejects(release(f), { code: 'TASK_CHANGED' });
  assert.equal(f.task.operation.id, op.id); assert.equal(f.task.releasedSubmissions, undefined);
});

test('Issue #3：已停止的克隆任务确认未创建后解除，可用同一个源实例另建（换型号也可以），延迟创建保护按当时的型号沿用', async t => {
  const f = fixture(t, { mode: 'clone' }); const op = pending(f);
  const next = execute({ mode: 'clone', gpuModel: 'RTX 4090D' });
  assert.equal(blocksTask(f.task, next), true);
  const notices = f.store.data.notifications.length;
  assert.deepEqual(await release(f), { released: true, extra: [] });
  assert.equal(f.task.state, 'cancelled'); assert.equal(f.task.operation, null); assert.equal(f.task.lastError, null);
  assert.equal(blocksTask(f.task, next), false); assert.equal(blocksTask(f.task, f.task.config), false);
  // 原提交记录存档，不直接删除。
  const archived = f.task.releasedSubmissions[0];
  assert.equal(archived.id, op.id); assert.equal(archived.stage, 'click_started'); assert.equal(archived.noAutoBind, true);
  assert.equal(archived.releasedAt, f.clock()); assert.deepEqual(archived.knownIds, []);
  const record = f.task.submitRejections.at(-1);
  assert.equal(record.released, true); assert.equal(record.operationId, op.id); assert.equal(record.hostNumber, '922机');
  assert.deepEqual(record.baselineIds, ['synthetic-old00001']);
  assert.deepEqual(record.identity, { regions: ['北京B区'], gpuModel: 'RTX 4090', gpuModels: ['RTX 4090'], gpuCount: 1, sourceId: 'synthetic-source' });
  assert.match(f.task.logs.at(-1).message, /确认此次点击未创建实例.*任务保持停止/);
  assert.equal(f.store.data.notifications.length, notices);
  await assert.rejects(release(f, { operationId: op.id }), { code: 'STATE' });
  // 解除结果已落盘：重新读取状态并重启引擎后，不会恢复旧记录。
  const reopened = new Store(f.dir, { clock: f.clock });
  const engine = new Engine(reopened, { autodl: f.adapter }, f.notifier, { clock: f.clock, random: () => 0 });
  t.after(() => engine.stop());
  const saved = reopened.get(f.task.id);
  assert.equal(saved.operation, null); assert.equal(saved.state, 'cancelled'); assert.equal(saved.releasedSubmissions[0].id, op.id);
  // 用同一个源实例另建 RTX 4090D 克隆：沿用这条记录，并在日志中说明。
  const created = f.store.create(next);
  assert.deepEqual(created.submitRejections.map(r => r.operationId), [op.id]);
  assert.ok(created.logs.some(l => /用户确认未创建的提交记录/.test(l.message)));
  // 之后实例列表出现当时型号（RTX 4090）的新实例：新任务停止自动提交，避免多租。
  const adapter = isolatedAdapter();
  const late = { id: 'synthetic-late0001', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1, hostNumber: '923机' };
  const existing = { id: 'synthetic-old00001', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1 };
  assert.throws(() => adapter.lateCreation(created, [existing, late]), e => e.code === 'SUBMIT_LATE' && e.lateIds.join() === late.id);
  // 卡数或地区不同的实例、源实例和提交前已有的实例不算。
  assert.doesNotThrow(() => adapter.lateCreation(created, [existing, { ...late, gpuCount: 2 }, { ...late, region: '西北B区' }, { ...late, id: 'synthetic-source' }]));
});
test('待核对任务解除后转为暂停，解除本身不会再次提交；由用户恢复或重建，拒绝证据随之保留', async t => {
  const f = fixture(t); const op = pending(f, { state: 'reconciling' });
  assert.throws(() => f.engine.control(f.task, 'resume'), { code: 'RECONCILE' });
  assert.equal((await release(f)).released, true);
  assert.equal(f.task.state, 'paused'); assert.equal(f.task.operation, null);
  assert.match(f.task.logs.at(-1).message, /任务已暂停/);
  await f.due(60000);
  assert.equal(f.task.state, 'paused'); assert.equal(f.submissions, 0);
  f.engine.control(f.task, 'resume');
  assert.equal(f.task.state, 'watching'); assert.equal(f.task.submitRejections.at(-1).operationId, op.id);
  f.engine.control(f.task, 'pause');
  // 暂停的旧任务可按当前配置重建：沿用这条记录，不重复。
  const rebuilt = f.store.create(f.task.config, { replaces: f.task });
  assert.deepEqual(rebuilt.submitRejections.map(r => r.operationId), [op.id]);
  assert.equal(f.task.state, 'cancelled');
});

test('新建任务只沿用同一资源 30 分钟内用户确认未创建的记录；平台拒绝的记录不跨任务沿用，同一条只沿用一次', t => {
  const f = fixture(t);
  const identity = { regions: ['北京B区'], gpuModel: 'RTX 4090', gpuModels: ['RTX 4090'], gpuCount: 1 };
  f.store.patch(f.task, { state: 'cancelled', submitRejections: [
    { at: f.clock() - 31 * 60000, operationId: 'synthetic-op-old', baselineIds: [], released: true, identity },
    { at: f.clock() - 30000, operationId: 'synthetic-op-b', baselineIds: [], hostNumber: '923机' },
    { at: f.clock() - 60000, operationId: 'synthetic-op-a', baselineIds: [], hostNumber: '922机', released: true, identity },
  ] });
  const same = f.store.create(execute());
  assert.deepEqual(same.submitRejections.map(r => r.operationId), ['synthetic-op-a']);
  const other = f.store.create(execute({ gpuModel: 'L20' }));
  assert.equal(other.submitRejections, undefined);
  assert.ok(!other.logs.some(l => /用户确认未创建/.test(l.message)));
  f.store.patch(same, { state: 'cancelled' });
  const third = f.store.create(execute());
  assert.deepEqual(third.submitRejections.map(r => r.operationId), ['synthetic-op-a']);
});
test('延迟创建提醒（可能多租）也按解除记录中当时的型号识别；没有身份信息的旧记录照旧只按本任务型号', () => {
  const adapter = isolatedAdapter();
  const task = { config: execute({ mode: 'clone', gpuModel: 'RTX 4090D' }), operation: { baselineIds: ['synthetic-old00001'] },
    submitRejections: [{ at: Date.now() - 60000, baselineIds: ['synthetic-old00001'], released: true,
      identity: { regions: ['北京B区'], gpuModel: 'RTX 4090', gpuModels: ['RTX 4090'], gpuCount: 1, sourceId: 'synthetic-source' } }] };
  const rows = [{ id: 'synthetic-old00001', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1 },
    { id: 'synthetic-late0001', region: '北京B区', gpuModel: 'RTX 4090', gpuCount: 1 },
    { id: 'synthetic-bound001', region: '北京B区', gpuModel: 'RTX 4090D', gpuCount: 1 },
    { id: 'synthetic-l20-0001', region: '北京B区', gpuModel: 'L20', gpuCount: 1 }];
  assert.deepEqual(adapter.strays(task, rows, 'synthetic-bound001'), ['synthetic-late0001']);
  delete task.submitRejections[0].identity;
  assert.deepEqual(adapter.strays(task, rows, 'synthetic-bound001'), []);
  assert.doesNotThrow(() => adapter.lateCreation(task, rows.filter(i => i.gpuModel === 'RTX 4090')));
});
test('平台拒绝后原表单无法核实时逐项写明原因', () => {
  const adapter = new AutoDLBrowserAdapter('unused-isolated-release-profile');
  const page = { url: () => 'https://www.autodl.com/create', isClosed: () => false };
  adapter.page = page;
  const form = { page, url: 'https://www.autodl.com/create', documentAt: 1 };
  const clean = { url: form.url, documentAt: 1, attemptId: 'synthetic-attempt', toasts: ['该主机已租满，请更换主机重新创建实例'], dialogs: [], others: [],
    processing: false, uncertain: false, unrecognized: false, button: { disabled: false, loading: false, pageMaskOnly: false } };
  const reasons = signals => adapter.rejectionBlockers(form, 'synthetic-attempt', { ...clean, ...signals });
  assert.deepEqual(reasons({}), []);
  assert.equal(adapter.canConfirmRejection(form, 'synthetic-attempt', clean), true);
  assert.deepEqual(reasons({ button: { disabled: false, loading: true, pageMaskOnly: true } }), ['页面仍在加载（遮罩未盖住提交按钮）']);
  assert.deepEqual(reasons({ button: { disabled: false, loading: true, pageMaskOnly: false } }), ['提交按钮仍在加载']);
  assert.deepEqual(reasons({ button: { disabled: true, loading: false } }), ['提交按钮不可用']);
  assert.deepEqual(reasons({ button: null }), ['提交按钮已重新渲染或不再唯一']);
  assert.deepEqual(reasons({ documentAt: 2 }), ['页面已刷新']);
  assert.deepEqual(reasons({ url: form.url + '?changed=1' }), ['页面地址已变化']);
  assert.deepEqual(reasons({ attemptId: null }), ['无法确认是本次点击的观察记录']);
  assert.deepEqual(reasons({ processing: true }), ['页面提示处理中']);
  assert.deepEqual(reasons({ uncertain: true }), ['页面提示超时或结果待确认']);
  assert.deepEqual(reasons({ unrecognized: true }), ['出现过未识别的提示或弹窗']);
  assert.deepEqual(reasons({ unrecognized: true, others: ['el-message：请查看订单详情'] }), ['出现未识别的提示：el-message：请查看订单详情']);
  assert.deepEqual(reasons({ dialogs: ['是否继续？'] }), ['出现无法确认含义的弹窗']);
  assert.deepEqual(reasons({ dialogs: ['Blackwell架构的GPU（如50系列等）, 该架构的GPU需使用CUDA12.8及以上版本的CUDA'] }), []);
  assert.deepEqual(reasons({ processing: true, button: { disabled: false, loading: true, pageMaskOnly: true } }), ['页面提示处理中', '页面仍在加载（遮罩未盖住提交按钮）']);
  adapter.page = { ...page };
  assert.deepEqual(adapter.rejectionBlockers(form, 'synthetic-attempt', clean), ['浏览器标签页已切换或关闭']);
});
