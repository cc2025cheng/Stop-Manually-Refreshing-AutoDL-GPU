import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOT } from '../src/server.mjs';
import { Store } from '../src/store.mjs';
import { testConfig } from './fixtures/config.mjs';

const entry = path.join(ROOT, 'src', 'server.mjs');
const stop = path.join(ROOT, 'scripts', 'stop-server.mjs');
function temporaryRuntime(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-startup-isolated-'));
  t.after(() => {
    const resolved = fs.realpathSync.native(dir);
    assert.equal(path.dirname(resolved), fs.realpathSync.native(os.tmpdir()));
    assert.match(path.basename(resolved), /^autodl-startup-isolated-/);
    fs.rmSync(resolved, { recursive: true, force: true });
  });
  return dir;
}
const options = (dir, port) => ({
  cwd: ROOT, env: { ...process.env, AUTODL_RUNTIME_DIR: dir, PORT: String(port) },
  encoding: 'utf8', timeout: 12000, windowsHide: true,
});
async function localListener() {
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return { port: server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}

test('后台和停止脚本拒绝无效 PORT，且不接触任务状态和运行锁', t => {
  const dir = temporaryRuntime(t);
  const invalid = options(dir, '-1');
  for (const script of [entry, stop]) {
    const result = spawnSync(process.execPath, [script], invalid);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /PORT 必须是 1 到 65535/);
  }
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('端口被占用时退出并释放自己的锁，已落盘的合成任务逐字节保留', async t => {
  const dir = temporaryRuntime(t);
  const store = new Store(dir);
  const task = store.create(testConfig());
  store.patch(task, { state: 'submitting', operation: { stage: 'click_started', at: Date.now() } });
  const before = fs.readFileSync(store.file);
  const listener = await localListener();
  t.after(listener.close);
  const result = spawnSync(process.execPath, [entry], options(dir, listener.port));
  assert.ifError(result.error);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /端口 \d+ 已被占用/);
  assert.deepEqual(fs.readFileSync(store.file), before);
  assert.equal(fs.existsSync(path.join(dir, 'server.lock')), false);
});

test('停止脚本找不到指定端口的后台但运行锁仍在时报告无法确认', async t => {
  const dir = temporaryRuntime(t);
  const lock = path.join(dir, 'server.lock');
  fs.writeFileSync(lock, String(process.pid));
  const listener = await localListener();
  t.after(listener.close);
  const child = spawn(process.execPath, [stop], { ...options(dir, listener.port), stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  assert.deepEqual(await once(child, 'close'), [1, null]);
  assert.match(stderr, /无法确认后台是否停止/);
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid));
});
test('临时目录的后台只监听环回地址，正常停止后退出并释放本次运行锁', { timeout: 20000 }, async t => {
  const dir = temporaryRuntime(t);
  const listener = await localListener();
  const { port } = listener;
  await listener.close();
  const launchOptions = options(dir, port);
  const child = spawn(process.execPath, [entry], { ...launchOptions, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'close');
  const lock = path.join(dir, 'server.lock');
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  try {
    for (let attempt = 0; attempt < 200 && child.exitCode === null && !stdout.includes('已启动'); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.match(stdout, new RegExp('已启动：http://127.0.0.1:' + port), stderr);
    assert.equal(fs.readFileSync(lock, 'utf8'), String(child.pid));
    const result = spawnSync(process.execPath, [stop], launchOptions);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /后台已停止/);
    assert.deepEqual(await exited, [0, null]);
    assert.equal(fs.existsSync(lock), false);
  } finally {
    if (child.exitCode === null && fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === String(child.pid)) {
      spawnSync(process.execPath, [stop], launchOptions);
    }
  }
});
