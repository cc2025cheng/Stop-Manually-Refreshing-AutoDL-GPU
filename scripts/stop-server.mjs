// 正常停止本机监测台后台：请求后台自行停止（等待当前页面操作结束、保存状态、关闭专用浏览器），
// 再等待端口与运行锁释放。不强制结束进程，保留运行目录中的任务与浏览器资料，不影响云端实例。
import fs from 'node:fs';
import path from 'node:path';
import { resolveRuntimeDir, serverPort, npmCommand, inspectRunningBackend, stopRunningBackend, lockReleased, readLockPid, ownsRunningBackend } from '../src/server.mjs';
let port;
try { port = serverPort(); }
catch (error) { console.error(error.message); process.exit(1); }
const base = 'http://127.0.0.1:' + port;
const lock = path.join(resolveRuntimeDir(), 'server.lock');
const alive = async () => { try { return (await fetch(base + '/api/health', { signal: AbortSignal.timeout(3000), redirect: 'error' })).ok; } catch { return false; } };
if (!(await alive())) {
  if (fs.existsSync(lock)) {
    console.error('无法确认后台是否停止：端口 ' + port + ' 未返回健康检查，当前运行目录的锁仍在。请在原启动窗口核对。');
    process.exit(1);
  }
  console.log('端口 ' + port + ' 未发现正在运行的监测台，当前运行目录没有运行锁。');
  process.exit(0);
}
const pid = readLockPid(lock);
const info = await inspectRunningBackend(port);
if (!ownsRunningBackend(info, pid, lock)) {
  console.error('无法确认端口 ' + port + ' 的服务属于当前运行目录。请在原启动窗口核对任务状态后按 Ctrl+C 正常停止。');
  process.exit(1);
}
const stopped = await stopRunningBackend(info, { pid, port, lockPath: lock, name: '后台',
  released: async () => !(await alive()) && lockReleased(lock, pid) });
if (stopped) console.log('后台已停止。可运行 ' + npmCommand + ' start 重新启动。');
process.exit(stopped ? 0 : 1);
