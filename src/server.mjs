import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { Store } from './store.mjs';
import { Engine } from './engine.mjs';
import { Notifier } from './notifications.mjs';
import { normalizeConfig, normalizeGpuModels, normalizeNotifications, parseGpuCount, REGIONS, MAX_TASK_GPU_MODELS } from './config.mjs';
import { normalizeGpuCatalog, catalogModelCount } from './gpu-catalog.mjs';
import { gpuModelsOf, officialPricing } from './matching.mjs';
import { blocksTask, sameTaskResource, canReplaceTask, conflictError, hasConfirmedTarget } from './task-conflicts.mjs';
import { previewPricing, pricingKey, QUOTE_MAX_AGE } from './pricing.mjs';
import { normalizeGpuUnitPrices } from './gpu-unit-prices.mjs';
import { MUSA_REGION, normalizeImagePrefix, normalizeCustomImageRequest, createImageSource } from './images.mjs';
import { Wallet, minimumBudget, availableMilli } from './wallet.mjs';
import { validateCloneSource, publicInstance } from './instances.mjs';
import { AppError, redact, messageOf, fail } from './errors.mjs';
import { assertLocalRequest } from './local-access.mjs';
import { AutoDLBrowserAdapter } from './adapters/autodl.mjs';
import { AiAssistant, AI_PROVIDERS } from './ai.mjs';
import { normalizePlanInput, extractConstraints, buildPlan, normalizeImageHint, findOfficialImagePath } from './env-plan.mjs';
import { SUPPORT_IMAGE_URL_LIMIT, SUPPORT_MAX_IMAGES } from '../public/support-image.js';
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BODY_LIMIT = 98_304;
const SUPPORT_BODY_LIMIT = BODY_LIMIT + SUPPORT_MAX_IMAGES * SUPPORT_IMAGE_URL_LIMIT;
const backgroundFiles = new Map([
  ['/backgrounds/forest.webp', 'backgrounds/forest.webp'],
  ['/backgrounds/violet.webp', 'backgrounds/violet.webp'],
  ['/backgrounds/blossom.webp', 'backgrounds/blossom.webp'],
  ['/backgrounds/maple.webp', 'backgrounds/maple.webp'],
  ['/backgrounds/sky.webp', 'backgrounds/sky.webp'],
]);
export const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
export function serverPort(value = process.env.PORT) {
  const text = value?.trim() || '8787';
  const port = Number(text);
  if (!/^\d{1,5}$/.test(text) || port < 1 || port > 65535)
    fail('PORT', 'PORT 必须是 1 到 65535 之间的整数');
  return port;
}
export function resolveRuntimeDir({ platform = process.platform, override = process.env.AUTODL_RUNTIME_DIR } = {}) {
  return path.resolve(override || path.join(ROOT, platform === 'darwin' ? '.runtime-macos' : '.runtime'));
}
const validPid = pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;
function runtimeIdentity(dir) {
  return createHash('sha256').update(fs.realpathSync.native(dir)).digest('hex');
}
export function ownsRunningBackend(info, pid, lockPath) {
  if (!validPid(pid) || info.pid !== pid || !info.runtimeId) return false;
  try {
    return readLockPid(lockPath) === pid && info.runtimeId === runtimeIdentity(path.dirname(lockPath));
  } catch { return false; }
}
export function readLockPid(lockPath) {
  try {
    const text = fs.readFileSync(lockPath, 'utf8').trim();
    const pid = /^\d+$/.test(text) ? Number(text) : null;
    return validPid(pid) ? pid : null;
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function pidExited(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}
function writeNewLock(file, pid) {
  const fd = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(fd, String(pid)); } finally { fs.closeSync(fd); }
}
function reserveTakeover(lockPath) {
  const staleGuards = [];
  // 保留失效标记直到原锁替换完毕，让并发启动者争用同一个下级接管标记。
  for (let generation = 0; ; generation++) {
    const guard = lockPath + '.takeover' + (generation ? '.' + generation : '');
    try {
      writeNewLock(guard, process.pid);
      return { guard, staleGuards };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const pid = readLockPid(guard);
      if (!pid || !pidExited(pid)) fail('LOCK', '另一个启动进程正在接管运行锁，或接管标记无法核实，请稍后检查');
      staleGuards.push({ guard, pid });
    }
  }
}
// 只有持有接管标记的启动者能替换失效锁。原锁始终存在，独占创建与接管之间没有空档。
function acquireRunLock(lockPath) {
  try { writeNewLock(lockPath, process.pid); return; }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const previousPid = readLockPid(lockPath);
  if (!previousPid) fail('LOCK', '无法核实运行锁记录，请检查后台进程后重试');
  if (!pidExited(previousPid)) fail('LOCK', '已有服务正在使用此状态目录');
  const { guard, staleGuards } = reserveTakeover(lockPath);
  const replacement = lockPath + '.' + randomBytes(12).toString('hex') + '.tmp';
  try {
    if (readLockPid(lockPath) !== previousPid || !pidExited(previousPid)) fail('LOCK', '运行锁归属已变，请稍后重试');
    writeNewLock(replacement, process.pid);
    fs.renameSync(replacement, lockPath);
    for (const stale of staleGuards) {
      // 主锁已归当前进程。只清理仍属于已退出进程的接管标记。
      try { if (readLockPid(stale.guard) === stale.pid && pidExited(stale.pid)) fs.unlinkSync(stale.guard); } catch {}
    }
  } finally {
    // 清理失败时不撤销已写入的主锁，也不影响本次正常取得所有权。
    try { fs.unlinkSync(replacement); } catch {}
    try { if (readLockPid(guard) === process.pid) fs.unlinkSync(guard); } catch {}
  }
}
function taskCounts(tasks) {
  const current = tasks.filter(t => t.config.provider === 'autodl');
  return {
    active: current.filter(t => ['queued', 'watching', 'preparing', 'submitting', 'verifying', 'reconciling'].includes(t.state)).length,
    pendingSubmissions: current.filter(t => t.state !== 'completed' && ['click_started', 'accepted'].includes(t.operation?.stage)
      && !hasConfirmedTarget(t)).length,
  };
}
const validCount = count => Number.isSafeInteger(count) && count >= 0 ? count : null;
function describeTaskCounts({ active, pendingSubmissions }) {
  return '当前监测、提交或核对中的任务 ' + (active ?? '未知') + ' 个，尚未核对完成的提交 ' + (pendingSubmissions ?? '未知') + ' 笔。';
}
// 只读取身份和任务数量，令牌仅用于同一端口上的受保护接口。
export async function inspectRunningBackend(port, { fetchImpl = fetch } = {}) {
  const base = 'http://127.0.0.1:' + port;
  try {
    const html = await (await fetchImpl(base + '/', { signal: AbortSignal.timeout(3000), redirect: 'error' })).text();
    const token = html.match(/name="local-token" content="([0-9a-f]+)"/)?.[1];
    if (!token) return { kind: 'unreachable' };
    const response = await fetchImpl(base + '/api/server/status', { headers: { 'X-Local-Token': token }, signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (response.status === 404 || response.status === 405) return { kind: 'legacy' };
    if (!response.ok) return { kind: 'unreachable' };
    const state = await response.json();
    if (!validPid(state.pid) || !Number.isFinite(state.startedAt)) return { kind: 'unreachable' };
    if (typeof state.runtimeId !== 'string' || !/^[a-f0-9]{64}$/.test(state.runtimeId)) return { kind: 'legacy' };
    const stop = () => fetchImpl(base + '/api/server/stop', { method: 'POST', headers: { 'X-Local-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true }), signal: AbortSignal.timeout(15000), redirect: 'error' });
    return { kind: state.codeChanged ? 'outdated' : 'current', pid: state.pid, runtimeId: state.runtimeId, startedAt: state.startedAt,
      active: validCount(state.active), pendingSubmissions: validCount(state.pendingSubmissions), canStop: state.canStop === true, stop };
  } catch { return { kind: 'unreachable' }; }
}
export function describeRunningBackend(info, { pid, port, lockPath }) {
  const head = 'PID ' + pid + ' 正在使用当前运行目录，本次未启动另一个后台。关闭网页不会停止后台。';
  if (info.kind === 'legacy') return head + '\n端口 ' + port + ' 上的旧版后台无法证明进程归属。请在原启动窗口核对任务状态后按 Ctrl+C 正常停止。';
  if (!ownsRunningBackend(info, pid, lockPath)) return head + '\n无法确认端口 ' + port + ' 上的服务属于当前运行目录。请核对后台进程和端口。';
  if (info.kind === 'current') return head + '\n后台使用当前代码，控制台在 http://127.0.0.1:' + port + '。可在项目目录运行 ' + npmCommand + ' run stop 正常停止。';
  if (info.kind === 'outdated') return head + '\n后台仍在运行启动时的代码。' + describeTaskCounts(info) + '正常重启会等当前页面操作结束。';
  return head;
}
export function lockReleased(lockPath, pid) {
  try {
    const owner = readLockPid(lockPath);
    return owner === null ? !fs.existsSync(lockPath) : owner !== pid || pidExited(pid);
  } catch { return false; }
}
// 首次请求和重试都核对运行目录、锁、PID 和启动时间，使用刚核验的端口令牌。
export async function stopRunningBackend(info, { pid, port, lockPath, name = '旧后台', waitSeconds = 180, fetchImpl = fetch,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), released = () => lockReleased(lockPath, pid),
  log = console.log, warn = console.error } = {}) {
  const send = async () => {
    try {
      if (!ownsRunningBackend(info, pid, lockPath))
        return { refused: '无法确认运行锁与后台进程一致' };
      const current = await inspectRunningBackend(port, { fetchImpl });
      if (current.kind === 'unreachable') return { lost: '端口暂时无法核验' };
      if (!ownsRunningBackend(current, pid, lockPath) || current.startedAt !== info.startedAt || !current.canStop)
        return { refused: '后台进程已变化或无法验证停止权限' };
      log(describeTaskCounts(current));
      const response = await current.stop();
      if (response.ok) return { ok: true };
      const data = await response.json().catch(() => ({}));
      return { refused: 'HTTP ' + response.status + (data.message ? '，' + redact(String(data.message)) : '') };
    } catch (error) {
      return { lost: error?.name === 'TimeoutError' ? '15秒内没有回复' : '连接或核验中断（' + (error?.cause?.code || error?.code || error?.name || '未知原因') + '）' };
    }
  };
  let result = await send();
  if (!result.refused) log(result.ok ? '已请求' + name + '正常停止，正在等待当前页面操作结束……'
    : '停止请求未能确认：' + result.lost + '，正在核对运行锁与端口……');
  for (let i = 1; i <= waitSeconds && !result.refused; i++) {
    await sleep(1000);
    if (await released()) return true;
    if (result.ok || (i !== 5 && i !== 30)) continue;
    result = await send();
    if (result.ok) log('已重新发送停止请求并收到确认，继续等待……');
  }
  if (result.refused) warn(name + '停止请求未完成（' + result.refused + '）');
  else warn('等待 ' + waitSeconds + ' 秒后仍未确认' + name + '已退出，请检查原启动窗口');
  return false;
}
// 后端代码指纹（文件大小与修改时间），用于提示“磁盘代码已更新但后台仍在运行旧版本”。
export function codeFingerprint(root = ROOT) {
  const files = [];
  for (const dir of ['src', 'src/adapters', 'public']) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, dir)); } catch { continue; }
    for (const name of names) {
      if (!/\.(?:mjs|js|html|css)$/.test(name)) continue;
      try { const info = fs.statSync(path.join(root, dir, name)); files.push(dir + '/' + name + ':' + info.size + ':' + Math.round(info.mtimeMs)); } catch {}
    }
  }
  return createHash('sha256').update(files.sort().join('\n')).digest('hex').slice(0, 16);
}
function reserveRuntimeDir(runtimeDir, lock = true) {
  fs.mkdirSync(runtimeDir, {recursive:true,mode:0o700});
  const lockPath = path.join(runtimeDir,'server.lock');
  if (lock) acquireRunLock(lockPath);
  return () => {
    if (lock) { try { if (readLockPid(lockPath) === process.pid) fs.unlinkSync(lockPath); } catch {} }
  };
}
export function createApplication({ runtimeDir = resolveRuntimeDir(), lock = true, ...options } = {}) {
  const releaseLock = reserveRuntimeDir(runtimeDir, lock);
  try { return initializeApplication({ ...options, runtimeDir, releaseLock }); }
  catch (error) { releaseLock(); throw error; }
}
function initializeApplication({ runtimeDir, adapters: suppliedAdapters, startEngine = true, aiOptions = {}, walletOptions = {}, notifierOptions = {},
  secretProtector, onStop = null, fingerprint = codeFingerprint, imageBusyWaitMs = 20000, releaseLock, server = http.createServer() }) {
  const startedAt = Date.now(), startCode = fingerprint(), runtimeId = runtimeIdentity(runtimeDir);
  const store = new Store(runtimeDir,{secretProtector});
  const adapters = suppliedAdapters || {autodl:new AutoDLBrowserAdapter(runtimeDir)};
  const wallet = new Wallet({...walletOptions,store});
  const notifier = new Notifier(store, notifierOptions), engine = new Engine(store,adapters,notifier,{wallet});
  let workersStopped;
  const stopWorkers = () => workersStopped ??= Promise.all([engine.stop(), notifier.stop()]);
  let pricePreview = null;
  let gpuUnitPrices = normalizeGpuUnitPrices(store.data.gpuUnitPrices), gpuPriceSync = null;
  let instanceSync = { instances: [], checkedAt: null, error: null };
  // 本会话最近一次只读读取的“我的镜像”目录与社区镜像版本（仅内存），记下读取时的登录会话。建任务时据此核对所选镜像；
  // 重新检查登录、退出或会话变化后作废，避免换账号后沿用旧目录。
  const emptyCustomImages = () => ({ private: null, community: new Map() });
  let customImageSync = emptyCustomImages();
  const sessionMark = () => adapters.autodl.sessionStatus?.()?.readySince ?? null;
  function rememberCustomImages(result, session) {
    if (session !== sessionMark()) return;
    if (customImageSync.session !== session) customImageSync = { ...emptyCustomImages(), session };
    if (result?.source === 'private' && Array.isArray(result.images)) customImageSync.private = result;
    if (result?.source === 'community' && typeof result.name === 'string' && Array.isArray(result.versions)) {
      customImageSync.community.delete(result.name); customImageSync.community.set(result.name, result);
      while (customImageSync.community.size > 20) customImageSync.community.delete(customImageSync.community.keys().next().value);
    }
  }
  // 只接受从本会话读到的目录或搜索结果中选出的镜像；提交前适配器还会在页面上重新核对。
  function checkCustomImageChoice(config) {
    const source = config.mode === 'create' ? createImageSource(config) : 'official', ref = config.imageRef;
    if (source !== 'official' && customImageSync.session !== sessionMark()) customImageSync = emptyCustomImages();
    if (source === 'private') {
      if (!customImageSync.private) fail('IMAGE_SYNC', '请先在表单中点“同步我的镜像”，再从列表中选择镜像', { status: 409 });
      const image = customImageSync.private.images.find(item => item.id === ref.id);
      if (!image || image.name !== ref.name || image.selectable !== true || image.cuda !== config.cuda)
        fail('IMAGE_SYNC', '所选镜像与本次同步的“我的镜像”不一致或当前不可用，请重新同步后选择', { status: 409 });
    }
    if (source === 'community') {
      const version = customImageSync.community.get(ref.name)?.versions.find(item => item.version === ref.version);
      if (!version || version.selectable !== true || version.cuda !== config.cuda)
        fail('IMAGE_SYNC', '请先按完整名称搜索社区镜像，再从结果中选择版本', { status: 409 });
    }
  }
  function requireSession() {
    const session = adapters.autodl.sessionStatus?.();
    if (session?.state === 'instance_list_unavailable' && session.browserOpen)
      fail('INSTANCE_LIST_UNAVAILABLE', session.message || '请在专用浏览器确认可以打开普通「容器实例」，然后重新检查登录状态', { status: 409 });
    if (session?.state !== 'ready' || !session.browserOpen)
      fail('LOGIN_CHECK_REQUIRED', '请先在“连接 AutoDL”中打开专用浏览器、完成登录并检查状态，显示“会话可用”后再操作', { status: 409 });
  }
  async function browserWork(work, { waitMs = 0 } = {}) {
    // waitMs：允许等待引擎完成当前一轮检查（镜像菜单在单独标签页读取，可与监测任务交替进行）。
    for (const deadline = Date.now() + waitMs; engine.busy && !engine.stopping && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 50));
    if(engine.busy || engine.stopping) fail('BUSY','正在执行页面操作，请稍后重试；如持续忙碌，请先暂停真实任务',{status:409});
    engine.busy=true;
    try { return await work(); } finally { engine.busy=false; }
  }
  async function syncGpuUnitPrices(preferredRegions) {
    if (gpuPriceSync) fail('BUSY', 'GPU 单价正在同步，请稍候', { status: 409 });
    requireSession();
    if (typeof adapters.autodl.gpuUnitPrices !== 'function') fail('GPU_PRICES', '当前后台还不支持同步 GPU 单价');
    const regions = [...new Set([...preferredRegions, ...REGIONS])];
    const session = sessionMark(), startedAt = Date.now(), updated = [], failed = [];
    function requireSameSession() {
      requireSession();
      if (session !== sessionMark()) fail('SESSION_CHANGED', 'AutoDL 会话已切换，请重新同步单价', { status: 409 });
    }
    const runStep = async work => {
      // 有监测任务时留出一个引擎调度周期，再去争用浏览器锁。
      if (taskCounts(store.tasks()).active) await new Promise(resolve => setTimeout(resolve, 500));
      return browserWork(async () => {
        requireSameSession();
        const result = await work();
        requireSameSession();
        return result;
      }, { waitMs: imageBusyWaitMs });
    };
    const onRegion = row => {
      requireSameSession();
      if (engine.stopping) fail('BUSY', '后台正在停止，已结束单价同步', { status: 409 });
      const entry = normalizeGpuUnitPrices({ regions: [row] })?.regions[0];
      if (entry) {
        const cache = normalizeGpuUnitPrices({ regions: [entry, ...(gpuUnitPrices?.regions || [])] });
        store.patchData({ gpuUnitPrices: cache });
        gpuUnitPrices = cache;
        updated.push(entry.region);
      } else failed.push({ region: row.region, reason: redact(row.error || '未读到单价') });
      gpuPriceSync.done++;
      gpuPriceSync.region = regions[gpuPriceSync.done] || null;
    };
    gpuPriceSync = { done: 0, total: regions.length, region: regions[0] };
    let interrupted = null;
    try {
      try { await adapters.autodl.gpuUnitPrices(regions, { runStep, onRegion }); }
      catch (error) {
        if (!updated.length || !(error instanceof AppError)) throw error;
        interrupted = redact(error.message);
      }
      if (!updated.length) {
        const detail = failed[0];
        fail('GPU_PRICES', '未能更新单卡价' + (detail ? '。' + detail.region + '读取结果：' + detail.reason : '，请检查 AutoDL 页面后重试'), { status: 502 });
      }
      return { cache: gpuUnitPrices, updated, failed, interrupted, elapsedMs: Date.now() - startedAt };
    } finally {
      gpuPriceSync = null;
    }
  }
  function checkTaskSlot(config, replaceTaskId = null) {
    const replaces = replaceTaskId ? store.get(replaceTaskId) : null;
    if (replaces && (!sameTaskResource(replaces, config) || !canReplaceTask(replaces))) {
      if (blocksTask(replaces, config)) throw conflictError(replaces);
      fail('TASK_CHANGED', '旧任务状态已变化或与当前资源不匹配，请重新检查后再重建', { status: 409 });
    }
    const duplicate = store.tasks().find(t => t !== replaces && blocksTask(t, config));
    if (duplicate) throw conflictError(duplicate);
    return replaces;
  }
  async function readInstances(expectedModel = '') {
    requireSession();
    try {
      if (typeof adapters.autodl.instances !== 'function') fail('INSTANCES','当前适配器不支持实例同步');
      const rows = await adapters.autodl.instances(expectedModel);
      instanceSync = { instances: rows.map(publicInstance), checkedAt: Date.now(), error: null };
      return rows;
    } catch (error) {
      instanceSync = { ...instanceSync, error: redact(messageOf(error)) };
      throw error;
    }
  }
  const ai = new AiAssistant(store, aiOptions);
  const token = randomBytes(32).toString('hex');
  let codeCheck = { at: 0, changed: false };
  function serverState() {
    // 每5秒最多重新计算一次，避免网页轮询频繁读取文件信息。
    if (Date.now() - codeCheck.at > 5000) codeCheck = { at: Date.now(), changed: fingerprint() !== startCode };
    return { pid: process.pid, runtimeId, startedAt, codeChanged: codeCheck.changed, canStop: typeof onStop === 'function' };
  }
  function json(res,status,body) { res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'}); res.end(JSON.stringify(body)); }
  async function body(req, limit = BODY_LIMIT) {
    if (Number(req.headers['content-length']) > limit) fail('SIZE','请求过大',{status:413});
    let size=0, chunks=[];
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      size += part.length;
      if (size > limit) {
        req.resume();
        fail('SIZE','请求过大',{status:413});
      }
      chunks.push(part);
    }
    let data;
    try { data=JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { fail('JSON','请求不是有效 JSON'); }
    if(!data || typeof data!=='object' || Array.isArray(data)) fail('JSON','请求正文必须是 JSON 对象');
    return data;
  }
  server.on('request', async(req,res)=>{
    res.setHeader('X-Content-Type-Options','nosniff'); res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Frame-Options','DENY');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    // 别的网站打开控制台后不能保留对这个标签页的引用（例如之后把它跳转到仿冒页面）。
    res.setHeader('Cross-Origin-Opener-Policy','same-origin');
    res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const host = assertLocalRequest(req);
      const url = new URL(req.url,`http://${host}`);
      if (url.pathname === '/api/health' && req.method === 'GET') return json(res,200,{ok:true,version:'1.0.0'});
      if(url.pathname.startsWith('/api/')) {
        if(req.headers['x-local-token'] !== token) fail('TOKEN','本地访问令牌无效，请重新加载页面',{status:403});
        if (req.method === 'GET' && url.pathname === '/api/server/status')
          return json(res, 200, { ...serverState(), ...taskCounts(store.tasks()) });
        if(req.method === 'GET' && url.pathname === '/api/state') return json(res,200,{...store.publicState(),
          browser:{status:adapters.autodl.lastStatus || '会话不可用',busy:engine.busy,
            session:adapters.autodl.sessionStatus?.() || {state:'unavailable',label:'会话不可用',message:'请打开专用浏览器并核验登录',checkedAt:null,browserOpen:false}},
          autodlInstances: adapters.autodl.sessionStatus?.()?.state === 'ready' ? instanceSync : {instances:[],checkedAt:null,error:null},
          wallet:wallet.publicState(),credentialStorage:store.secretStorage.publicState(),regions:REGIONS,maxGpuModels:MAX_TASK_GPU_MODELS,gpuCatalog:normalizeGpuCatalog(store.data.gpuCatalog),
          gpuUnitPrices, gpuPriceSync, ai:ai.publicState(),aiProviders:AI_PROVIDERS,server:serverState(),now:Date.now()});
        if(req.method !== 'POST') fail('METHOD','不支持的请求方法',{status:405});
        if(!(req.headers['content-type'] || '').startsWith('application/json')) fail('CONTENT_TYPE','控制请求需使用 JSON',{status:415});
        const limit = url.pathname === '/api/support/chat' ? SUPPORT_BODY_LIMIT : BODY_LIMIT;
        const data = await body(req, limit);
        // 正常停止本地后台：等待当前页面操作结束、保存状态、关闭专用浏览器。不关闭云端实例。
        if(url.pathname === '/api/server/stop') {
          if(data.confirm !== true) fail('CONFIRM','请明确确认停止本地后台',{status:400});
          if(typeof onStop !== 'function') fail('UNSUPPORTED','当前运行方式不支持从页面停止后台',{status:409});
          // 回复发完、连接关闭后再停止：停止时会断开空闲连接，过早停止可能让调用方收不到这条回复。
          if (!engine.stopping) {
            stopWorkers();
            res.once('close',()=>setImmediate(onStop));
          }
          res.setHeader('Connection','close');
          json(res,202,{ok:true,message:'后台正在停止：等待当前页面操作结束后关闭专用浏览器；云端实例不受影响'});
          return;
        }
        if (engine.stopping) fail('BUSY','后台正在停止，未开始新的操作',{status:409});
        if(url.pathname === '/api/ai/settings') return json(res,200,{ok:true,ai:ai.saveSettings(data)});
        if(url.pathname === '/api/ai/clear-key') return json(res,200,{ok:true,ai:ai.clearKey()});
        if(url.pathname === '/api/ai/cancel') { ai.cancel(); return json(res,200,{ok:true}); }
        if (url.pathname === '/api/support/chat') {
          if (res.destroyed) return;
          const controller = new AbortController();
          const onClose = () => controller.abort();
          res.once('close', onClose);
          try {
            const answer = await ai.support(data, { signal: controller.signal });
            if (!res.destroyed) json(res, 200, answer);
          } catch (error) {
            if (!res.destroyed) throw error;
          } finally {
            res.off('close', onClose);
          }
          return;
        }
        // AI 选卡：模型按项目资料、GPU 知识库与已同步的型号目录给出结论或追问，程序按知识库核验。不创建或修改任务。
        if(url.pathname === '/api/plan/advise') return json(res,200,{ ...await ai.advise(data, normalizeGpuCatalog(store.data.gpuCatalog)), advisoryOnly:true, automaticExecution:false });
        // 规则估算：没有 API Key 时的参考结果，只用本机规则、不调用模型。不创建或修改任务。
        if(url.pathname === '/api/plan') {
          const input = normalizePlanInput(data), text = input.request + '\n' + input.projectText;
          return json(res,200,{ ...buildPlan(extractConstraints(text, { request: input.request }), normalizeGpuCatalog(store.data.gpuCatalog), { gpuCount: input.gpuCount }),
            advisoryOnly: true, automaticExecution: false });
        }
        // 按规划结果在 AutoDL 官方镜像菜单中逐级选择（只读菜单），返回每级选项供页面填入；不提交任何任务。
        if(url.pathname === '/api/plan/image') {
          const hint = normalizeImageHint(data.hint);
          return json(res,200,await browserWork(async()=>{
            requireSession();
            if(typeof adapters.autodl.imageOptions !== 'function')fail('IMAGES','当前适配器不支持官方基础镜像同步，请更新后台');
            return findOfficialImagePath(prefix => adapters.autodl.imageOptions(prefix), hint);
          },{waitMs:imageBusyWaitMs}));
        }
        if(url.pathname === '/api/wallet/token') {
          wallet.setToken(data.token,{rememberToken:data.rememberToken ?? false}); await wallet.refresh({force:true});
          return json(res,200,{ok:true,wallet:wallet.publicState()});
        }
        if(url.pathname === '/api/wallet/clear-token') { wallet.clearToken(); return json(res,200,{ok:true,wallet:wallet.publicState()}); }
        if(url.pathname === '/api/wallet/refresh') { await wallet.refresh({force:true}); return json(res,200,{wallet:wallet.publicState()}); }
        if(url.pathname === '/api/wallet/preflight') {
          const config=normalizeConfig({...data,action:'observe',paidConsent:false});
          if(officialPricing(config) && (!pricePreview?.quote || pricePreview.configKey!==pricingKey(config) || Date.now()-pricePreview.checkedAt>QUOTE_MAX_AGE))
            fail('PRICE_REQUIRED','请先读取当前配置的官方报价，再预检余额；过期或无库存时不会用固定价格估算',{status:409});
          return json(res,200,{check:await wallet.check(config,officialPricing(config)?pricePreview.quote:null,{force:true}),wallet:wallet.publicState()});
        }
        if(url.pathname === '/api/autodl/images') {
          if (data.region !== undefined && data.region !== MUSA_REGION) fail('IMAGE_REGION', '镜像同步地区无效');
          if (data.region === MUSA_REGION && data.source !== undefined && data.source !== 'official')
            fail('IMAGE_SOURCE', '摩尔线程专区请同步官方 MUSA 镜像');
          // 我的镜像目录、社区镜像搜索：在单独标签页只读读取，不选择、不提交。
          if (data.source !== undefined && data.source !== 'official') {
            const request = normalizeCustomImageRequest(data);
            let session = null;
            const result = await browserWork(async()=>{
              requireSession(); session = sessionMark();
              if(typeof adapters.autodl.customImages !== 'function')fail('IMAGES','当前后台不支持读取我的镜像或社区镜像，请重启后台加载新版代码');
              const value = await adapters.autodl.customImages(request);
              requireSession();
              return value;
            },{waitMs:imageBusyWaitMs});
            rememberCustomImages(result, session);
            return json(res,200,result);
          }
          const prefix = normalizeImagePrefix(data.prefix);
          const musa = data.region === MUSA_REGION ? { gpuModels: normalizeGpuModels(data), gpuCount: parseGpuCount(data.gpuCount) } : null;
          if (musa && musa.gpuCount === null) fail('CONFIG', 'GPU 数量必须是 AutoDL 支持的 1–8、10 或 12 张');
          return json(res,200,await browserWork(async()=>{
            requireSession();
            if(typeof adapters.autodl.imageOptions !== 'function')fail('IMAGES','当前适配器不支持官方基础镜像同步，请更新后台');
            return musa ? adapters.autodl.imageOptions(prefix, musa) : adapters.autodl.imageOptions(prefix);
          },{waitMs:imageBusyWaitMs}));
        }
        // 从 AutoDL 创建页按地区同步官方 GPU 型号；保存到本机状态，重启后仍可选择，需要时再同步。
        if(url.pathname === '/api/autodl/gpus') {
          const catalog = await browserWork(async()=>{
            requireSession();
            if(typeof adapters.autodl.gpuCatalog !== 'function')fail('GPU_CATALOG','当前后台不支持同步 AutoDL 型号，请重启后台加载新版代码');
            return normalizeGpuCatalog(await adapters.autodl.gpuCatalog(REGIONS));
          },{waitMs:imageBusyWaitMs});
          // 一个型号都没读到时不覆盖上次保存的目录。
          if(!catalogModelCount(catalog)) fail('GPU_CATALOG','没有从 AutoDL 创建页读到任何 GPU 型号：'+((catalog?.regions||[]).map(row=>row.region+(row.error?'（'+row.error+'）':row.missing?'（页面没有此地区）':row.disabled?'（地区不可选）':'（无型号）')).join('、')||'页面没有可读取的地区')+'。上次同步的型号已保留，请检查专用浏览器页面后重试',{status:502});
          store.patchData({ gpuCatalog: catalog });
          return json(res,200,catalog);
        }
        if(url.pathname === '/api/autodl/clone-model') {
          if (!Array.isArray(data.regions) || data.regions.length !== 1)
            fail('CONFIG', '请选择源实例所在的单个地区');
          const config = normalizeConfig({ mode: 'clone', pricePolicy: 'official', sourceId: data.sourceId,
            regions: data.regions, gpuModel: data.gpuModel, gpuModels: data.gpuModels, copyDataDisk: data.copyDataDisk });
          return json(res, 200, await browserWork(async () => {
            requireSession();
            if (typeof adapters.autodl.checkCloneModel !== 'function')
              fail('GPU_CATALOG', '当前后台不支持从克隆表单核对型号');
            return adapters.autodl.checkCloneModel(config);
          }, { waitMs: imageBusyWaitMs }));
        }
        // 快速扫描试读：用 AutoDL 网站自己的主机列表接口和页面各读一遍并对比。只读，不提交，最多 2 个地区 × 2 个型号。
        if (url.pathname === '/api/autodl/api-trial') {
          const regions = Array.isArray(data.regions) ? [...new Set(data.regions)] : [];
          if (!regions.length || regions.some(region => !REGIONS.includes(region))) fail('CONFIG', '请选择支持的监测地区');
          const gpuModels = normalizeGpuModels({ gpuModel: data.gpuModel, gpuModels: data.gpuModels });
          const gpuCount = parseGpuCount(data.gpuCount);
          if (gpuCount === null) fail('CONFIG', 'GPU 数量不在 AutoDL 可选范围内');
          return json(res, 200, await browserWork(async () => {
            requireSession();
            if (typeof adapters.autodl.apiTrial !== 'function') fail('API_TRIAL', '当前后台不支持快速扫描试读，请重启后台加载新版代码');
            return adapters.autodl.apiTrial({ regions: regions.slice(0, 2), gpuModels: gpuModels.slice(0, 2), gpuCount });
          }, { waitMs: imageBusyWaitMs }));
        }
        if(url.pathname === '/api/pricing/unit-prices') {
          const preferred = data.preferredRegions ?? [];
          if (!Array.isArray(preferred) || preferred.length > REGIONS.length || preferred.some(region => !REGIONS.includes(region)))
            fail('CONFIG', '同步单价时请使用支持的地区');
          return json(res, 200, await syncGpuUnitPrices(preferred));
        }
        if(url.pathname === '/api/pricing/preview') {
          const config=normalizeConfig({...data,action:'observe',paidConsent:false});
          const work=async()=>{pricePreview=null;requireSession();pricePreview=await previewPricing(adapters.autodl,config);return pricePreview;};
          return json(res,200,await browserWork(work));
        }
        if(url.pathname === '/api/browser/logout') {
          if(data.clearCredentials!==undefined && typeof data.clearCredentials!=='boolean')fail('CONFIG','清除凭据选项必须为布尔值');
          const result=await browserWork(async()=>{
            if(typeof adapters.autodl.logout!=='function')fail('BROWSER','当前适配器不支持清除专用浏览器登录');
            let paused=0;
            for(const task of store.tasks())if(task.config.provider==='autodl' && ['queued','watching','preparing','submitting','verifying'].includes(task.state)) {engine.control(task,'pause');paused++;}
            instanceSync={instances:[],checkedAt:null,error:null};pricePreview=null;customImageSync=emptyCustomImages();
            const result=await adapters.autodl.logout();
            if(data.clearCredentials===true) {
              ai.clearKey();wallet.clearToken();
              store.patchData({ settings: { webhookEnabled: false, wechatEnabled: false, rememberCredentials: false } });
            }
            return {...result,paused,credentialsCleared:data.clearCredentials===true};
          });
          return json(res,200,result);
        }
        if(url.pathname === '/api/autodl/instances') {
          await browserWork(()=>readInstances());
          return json(res,200,instanceSync);
        }
        if(url.pathname === '/api/tasks') {
          const config = normalizeConfig(data), replaceTaskId = data.replaceTaskId ?? null;
          if (replaceTaskId !== null && (typeof replaceTaskId !== 'string' || !/^[\w-]{1,80}$/.test(replaceTaskId)))
            fail('CONFIG', '替换任务 ID 无效');
          const create = async () => {
            requireSession();
            if(store.tasks().length>=500) fail('LIMIT','任务数量已达500，请备份状态并更换运行目录');
            checkTaskSlot(config, replaceTaskId);
            checkCustomImageChoice(config);
            if (config.provider === 'autodl' && config.mode === 'clone') {
              const rows=await readInstances(gpuModelsOf(config));
              validateCloneSource(config,rows.find(i=>i.id===config.sourceId));
            }
            let balanceCheck = null;
            if (config.provider === 'autodl' && config.action === 'execute' && config.balanceGuard) {
              if(officialPricing(config)) {
                const fresh=pricePreview && pricePreview.configKey===pricingKey(config) && Date.now()-pricePreview.checkedAt<=QUOTE_MAX_AGE ? pricePreview : null;
                if(fresh?.quote)balanceCheck=await wallet.check(config,fresh.quote,{force:true});
                else {
                  const snapshot=await wallet.refresh({force:true});balanceCheck={pendingQuote:true,checkedAt:Date.now()};
                  // 暂无完整报价时，按刚读到的页面单卡价估算下限：余额确定不够就先请用户充值，不开始监测。
                  const prices=(fresh?.listed||[]).map(host=>host.price).filter(price=>Number.isFinite(price)&&price>0);
                  const need=prices.length?minimumBudget(config,Math.min(...prices)):null;
                  if(need&&availableMilli(snapshot,config)<need.requiredMilli)
                    fail('BALANCE_INSUFFICIENT','可用余额 ¥'+(availableMilli(snapshot,config)/1000).toFixed(2)+'，不足页面单卡价 ¥'+Math.min(...prices)+'/时 × '+config.gpuCount+' 卡 × '+need.hours+' 小时'+(config.balanceReserve?' + 保留余额':'')+' ≈ ¥'+need.required.toFixed(2)+'。找到空闲 GPU 也无法提交，请先充值后再开始监测',{status:409});
                }
              }
              else balanceCheck = await wallet.check(config,null,{force:true});
            }
            // 源实例/余额查询期间可能有暂停或恢复请求；落盘前再次校验旧任务状态。
            if (engine.stopping) fail('BUSY','后台正在停止，未建立任务',{status:409});
            const replaces = checkTaskSlot(config, replaceTaskId);
            return store.create(config, { balanceCheck, replaces });
          };
          const task=await browserWork(create);
          return json(res,201,{task});
        }
        if(url.pathname === '/api/notifications/settings') {
          const input = data.rememberCredentials === undefined && !store.secretStorage.publicState().available
            ? { ...data, rememberCredentials: false } : data;
          store.patchData({ settings: normalizeNotifications(input, store.data.settings) });
          return json(res,200,{ok:true,message:'已保存。外部渠道仅在任务发现资源、完成、失败或需处理时发送通知'});
        }
        if(url.pathname === '/api/notifications/read') {
          store.markNotificationsRead();
          return json(res,200,{ok:true});
        }
        if(['/api/browser/open','/api/browser/check'].includes(url.pathname)) {
          if(engine.busy || engine.stopping) fail('BUSY','正在执行页面操作，请稍后重试；如持续忙碌，请先暂停真实任务，不会打断正在进行的提交',{status:409});
          engine.busy=true;
          try {
            const method = url.pathname.endsWith('/check') ? 'checkLogin' : 'login';
            if (typeof adapters.autodl[method] !== 'function') fail('BROWSER','当前适配器未连接真实浏览器');
            instanceSync = { instances: [], checkedAt: null, error: null };pricePreview=null;
            if (method === 'checkLogin') customImageSync = emptyCustomImages();
            return json(res,200,await adapters.autodl[method]());
          } finally {engine.busy=false;}
        }
        const matched = url.pathname.match(/^\/api\/tasks\/([\w-]+)\/(pause|resume|cancel|attach|verify-data|recheck|release-submission|confirm-clone-release|confirm-target-check)$/);
        if(matched) {
          const task=store.get(matched[1]);
          if(matched[2] === 'attach') await engine.attach(task,data.instanceId);
          else if(matched[2] === 'recheck') {
            if(data.confirmed !== true) fail('CONFIRM','请确认重新读取实例列表。暂未看到新增实例时会保留提交记录',{status:400});
            requireSession();
            return json(res,200,{task,result:await engine.recheck(task)});
          }
          else if(matched[2] === 'release-submission') {
            // 用户到 AutoDL 核对后明确确认未创建；解除前仍会只读读取一次实例列表。
            if(data.confirmed !== true) fail('CONFIRM','请先到 AutoDL 核对，并明确确认这次点击没有创建实例',{status:400});
            requireSession();
            return json(res,200,{task,result:await engine.releaseSubmission(task,data)});
          }
          else {
            if (matched[2] === 'resume' && !task.operation) {
              const duplicate = store.tasks().find(t => t !== task && blocksTask(t, task.config));
              if (duplicate) throw conflictError(duplicate);
            }
            engine.control(task,matched[2],data);
          }
          return json(res,200,{task});
        }
        fail('NOT_FOUND','接口不存在',{status:404});
      }
      if(req.method!=='GET') fail('METHOD','不支持的请求方法',{status:405});
      const backgroundFile = backgroundFiles.get(url.pathname);
      if (backgroundFile) {
        const content = fs.readFileSync(path.join(ROOT, 'public', backgroundFile));
        res.writeHead(200, { 'Content-Type': 'image/webp', 'Cache-Control': 'no-cache' });
        return res.end(content);
      }
      const assets = {'/':'index.html','/index.html':'index.html','/app.js':'app.js','/account.js':'account.js','/images.js':'images.js','/ai.js':'ai.js','/support.js':'support.js','/support-image.js':'support-image.js','/plan.js':'plan.js','/project-files.js':'project-files.js','/background.js':'background.js','/style.css':'style.css','/favicon.svg':'favicon.svg'};
      const asset=assets[url.pathname];
      if(!asset) fail('NOT_FOUND','页面不存在',{status:404});
      const contentType=asset.endsWith('.css')?'text/css':asset.endsWith('.js')?'text/javascript':asset.endsWith('.svg')?'image/svg+xml':'text/html';
      let content=fs.readFileSync(path.join(ROOT,'public',asset),'utf8');
      if(asset==='index.html') content=content.replace('__LOCAL_TOKEN__',token);
      res.writeHead(200,{'Content-Type':`${contentType}; charset=utf-8`,'Cache-Control':'no-store'});res.end(content);
    } catch(error) {
      const conflict = error.code === 'DUPLICATE' && error.conflict ? {
        ...error.conflict, name: redact(error.conflict.name), lastError: error.conflict.lastError ? redact(error.conflict.lastError) : null,
      } : null;
      json(res,error.status || 500,{error:error.code || 'INTERNAL',message:redact(messageOf(error)),...(conflict ? { conflict } : {})});
    }
  });
  if(startEngine) engine.start();
  let closing;
  return {server,store,engine,adapters,ai,wallet,token,close(){
    if (!closing) closing = (async () => {
      ai.close(); wallet.close();
      const closed = new Promise(resolve => server.close(resolve));
      try {
        await stopWorkers();
        await Promise.allSettled(Object.values(adapters).map(a=>a.close?.()));
        await closed;
      } finally { releaseLock(); }
    })();
    return closing;
  }};
}
function launchedDirectly() {
  if (!process.argv[1]) return false;
  try { return fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url); }
  catch { return false; }
}
if (launchedDirectly()) {
  let app, port, starting, closing = false;
  const runtimeDir = resolveRuntimeDir();
  const lockPath = path.join(runtimeDir, 'server.lock');
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try {
      await starting?.catch(() => {});
      await app?.close();
    } catch (error) { console.error(redact(messageOf(error))); process.exitCode = 1; }
    process.exit(process.exitCode ?? 0);
  };
  const start = () => starting = (async () => {
    const releaseLock = reserveRuntimeDir(runtimeDir);
    const server = http.createServer();
    try {
      // 监听成功后再读取状态和恢复任务。端口占用时只释放本次取得的运行锁。
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => { server.off('error', reject); resolve(); });
      });
      if (closing) {
        await new Promise(resolve => server.close(resolve));
        releaseLock();
        return;
      }
      app = initializeApplication({ runtimeDir, releaseLock, server, onStop: () => void shutdown() });
      console.log(`AutoDL GPU 监测台已启动：http://127.0.0.1:${port}\n仅连接真实 AutoDL；是否自动创建并开机，以每个任务的配置和费用授权为准。关闭此进程或电脑休眠将停止检查，关闭网页不会停止。\n正常停止：在此窗口按 Ctrl+C，或在项目目录运行 ${npmCommand} run stop。`);
    } catch (error) {
      await new Promise(resolve => server.close(resolve));
      releaseLock();
      if (error.code === 'EADDRINUSE') fail('PORT_BUSY', '端口 ' + port + ' 已被占用，请指定其他 PORT 后启动');
      throw error;
    }
  })();
  // 已有后台在运行时说明是哪一个；代码已更新的后台可在确认后正常停止并用当前代码重启。
  const explainRunning=async error=>{
    const pid = readLockPid(lockPath);
    if(!Number.isInteger(pid)||pid<=0){console.error(redact(messageOf(error)));return 1;}
    const info=await inspectRunningBackend(port);
    console.log(describeRunningBackend(info,{pid,port,lockPath}));
    const owned = ownsRunningBackend(info, pid, lockPath);
    if (!owned || info.kind !== 'outdated' || !info.canStop || !process.stdin.isTTY)
      return owned && info.kind === 'current' ? 0 : 1;
    const rl=readline.createInterface({input:process.stdin,output:process.stdout});
    const answer=await rl.question('输入 Y 并回车：正常停止旧后台并用当前代码重新启动；直接回车：不处理。');rl.close();
    if(!/^y(?:es)?$/i.test(answer.trim()))return 1;
    if(!await stopRunningBackend(info,{pid,port,lockPath}))return 1;
    await start();console.log('重启后请在网页中重新打开专用浏览器并检查登录状态，再恢复需要处理的任务。');return null;
  };
  for(const signal of ['SIGINT','SIGTERM','SIGHUP'])process.on(signal, () => { if (starting || app) void shutdown(); else process.exit(130); });
  try { port = serverPort(); await start(); }
  catch(error){
    if(error.code==='LOCK'){const code=await explainRunning(error).catch(e=>{console.error(redact(messageOf(e)));return 1;});if(code!==null)process.exitCode=code;}
    else{console.error(redact(messageOf(error)));process.exitCode=1;}
  }
}
