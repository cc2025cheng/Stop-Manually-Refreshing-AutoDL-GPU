import { syntheticImageOptions, selectSyntheticImage } from '../tests/fixtures/images.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createApplication } from '../src/server.mjs';
import { SyntheticAdapter } from '../tests/fixtures/synthetic-adapter.mjs';
import { seedGpuCatalog } from '../tests/fixtures/gpu-catalog.mjs';

// AI 页面回归：无 Key 时核心任务照常、DeepSeek 设置、Key 不回显不落盘、失败隔离、取消等待、窄屏布局。模型为内存替身，无外部调用。
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-ai-ui-isolated-'));
const secret = 'sk-ui-synthetic-not-real-123456789';
let calls = 0, behavior = 'success', app, browser;
const errors = [];
const ADVICE = { status: 'ok', configuration: { gpuCount: 1, why: '单卡可运行' }, summary: '合成测试：7B 推理，24GB 的卡即可。',
  understanding: { model: 'Qwen2.5-7B', paramsB: 7, task: 'infer', precision: 'BF16', torch: '==2.1.0', vramBasis: 'estimated', evidence: [{ field: 'torch', quote: 'torch==2.1.0' }] },
  gpus: [{ model: 'RTX 4090', verdict: 'ok', reason: '<img src=x onerror=alert(1)>' }], recommendation: { model: 'RTX 4090', why: '有空闲' } };
try {
  app = createApplication({ runtimeDir: dir, startEngine: false,
    adapters: { autodl: Object.assign(new SyntheticAdapter(), {
      imageOptions: syntheticImageOptions,
      sessionStatus: () => ({ state: 'ready', browserOpen: true, label: '会话可用', message: '仅内存合成会话', checkedAt: 1 }),
      instances: async () => [{ id: 'syntheticai-source', gpuModel: 'RTX 4090', gpuCount: 1, region: '北京B区', stopped: true, running: false }],
    }) },
    aiOptions: { fetchImpl: async (_url, options) => {
      calls++;
      if (behavior === 'pending') return new Promise((_resolve, reject) => options.signal.addEventListener('abort', () => reject(Error('aborted')), { once: true }));
      if (behavior === 'failure') return new Response('synthetic auth failure ' + secret, { status: 401 });
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(ADVICE) }, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 100, total_tokens: 200 } }));
    } } });
  // 模拟上次“同步 AutoDL 型号”保存在本机的合成目录。
  seedGpuCatalog(app.store);
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const candidates = [process.env.AI_TEST_BROWSER, chromium.executablePath(),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].filter(Boolean);
  const executablePath = candidates.find(candidate => fs.existsSync(candidate));
  if (!executablePath) throw Error('未找到浏览器，请安装Playwright Chromium或用AI_TEST_BROWSER指定测试用浏览器路径');
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1080 } });
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => new URL(route.request().url()).origin === base ? route.continue() : route.abort());
  await page.goto(base); await page.waitForFunction(() => document.querySelector('#connection').textContent === '已连接');
  await selectSyntheticImage(page);
  await page.locator('#task-form [name=gpuModel]').selectOption('RTX 4090');
  await page.locator('#task-form [name=action]').selectOption('observe');
  await page.locator('#task-form input[name=name]').fill('无Key仍可建立的任务'); await page.locator('#submit-task').click();
  await page.waitForFunction(() => document.querySelector('#task-count').textContent === '1');
  assert.equal(calls, 0);
  // 没有 Key：AI 选卡按钮不可用，显示设置提示；规则估算仍可用
  await page.locator('[data-view=ai]').click();
  assert.equal(await page.locator('#plan-submit').isDisabled(), true); assert.equal(await page.locator('#plan-setup').isVisible(), true);
  assert.equal(await page.locator('#ai-analysis-form').count(), 0);
  const openSettings = () => page.locator('#ai [data-ai-settings]').click();
  const settings = page.locator('#ai-settings-form');
  await openSettings();
  assert.equal(await settings.locator('[name=baseUrl]').inputValue(), 'https://api.deepseek.com'); assert.equal(await settings.locator('[name=model]').inputValue(), 'deepseek-flash');
  await settings.locator('[name=enabled]').check(); await settings.locator('[name=apiKey]').fill(secret);
  await settings.locator('button[type=submit]').click();
  await page.waitForFunction(() => document.querySelector('#ai-status').textContent.includes('已配置'));
  assert.equal(await settings.locator('[name=apiKey]').inputValue(), ''); assert.equal(calls, 0);
  assert.equal(await page.locator('#plan-submit').isDisabled(), false); assert.equal(await page.locator('#plan-setup').isVisible(), false);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes(secret), false);
  // AI 选卡：模型输出经转义显示，不创建任务
  const plan = page.locator('#plan-form');
  await plan.locator('[name=request]').fill('推理 Qwen2.5-7B'); await plan.locator('[name=projectText]').fill('torch==2.1.0'); await plan.locator('[name=consent]').check();
  await page.locator('#plan-submit').click(); await page.locator('#plan-results').waitFor({ state: 'visible' });
  assert.equal(calls, 1); assert.equal(app.store.tasks().length, 1);
  assert.equal(await page.locator('#plan-results img').count(), 0); assert.match(await page.locator('#plan-results').innerText(), /<img src=x/);
  assert.match(await page.locator('#plan-results').textContent(), /原文已核对/);
  await page.screenshot({ path: path.join(root, 'docs', 'ai-assistant.png'), fullPage: true });
  // 鉴权失败只影响 AI，不泄露 Key
  behavior = 'failure'; await plan.locator('[name=consent]').check(); await page.locator('#plan-submit').click();
  await page.waitForFunction(() => document.querySelector('#plan-status').textContent.includes('鉴权失败'));
  assert.equal(await page.locator('body').innerText().then(value => value.includes(secret)), false);
  await page.locator('[data-view=dashboard]').click();
  await page.locator('#open-account').click();
  await page.locator('#sync-instances').click();
  await page.waitForFunction(() => document.querySelectorAll('#account-instances .instance-row').length === 1);
  await page.locator('#close-account').click();
  await page.locator('[data-mode=clone]').click();
  await page.locator('#task-form [name=sourceId]').selectOption('syntheticai-source');
  await page.locator('#task-form input[name=name]').fill('AI失败后仍可建立的克隆任务'); await page.locator('#submit-task').click();
  await page.waitForFunction(() => document.querySelector('#task-count').textContent === '2');
  // 等待中可以取消
  await page.locator('[data-view=ai]').click(); behavior = 'pending'; await plan.locator('[name=consent]').check(); await page.locator('#plan-submit').click();
  await page.waitForFunction(() => !document.querySelector('#plan-cancel').disabled);
  await page.locator('#plan-cancel').click(); await page.waitForFunction(() => document.querySelector('#plan-status').textContent.includes('取消'));
  await page.waitForFunction(() => !document.querySelector('#plan-submit').disabled);
  // 记住与清除 Key
  await openSettings();
  await settings.locator('[name=apiKey]').fill(secret); await settings.locator('[name=rememberKey]').check();
  await settings.locator('button[type=submit]').click();
  await page.locator('#ai-settings-dialog').waitFor({ state: 'hidden' });
  await openSettings();
  assert.match(await page.locator('#ai-key-status').textContent(), /已记住/);
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes(secret), false);
  await page.locator('#ai-clear-key').click(); await page.waitForFunction(() => document.querySelector('#ai-status').textContent.includes('未启用'));
  await page.locator('#ai-settings-dialog button[aria-label="关闭 DeepSeek 设置"]').click();
  assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes(secret), false); assert.equal(calls, 3);
  assert.equal(await page.locator('#plan-submit').isDisabled(), true);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
  assert.deepEqual(errors, []);
  console.log('AI页面回归通过：无Key核心任务、DeepSeek 设置、选卡结果转义、失败隔离、取消、记住/清除Key及窄屏布局。所有模型请求为内存替身，无外部调用。');
} finally {
  await browser?.close(); await app?.close();
  const resolved = path.resolve(dir), parent = path.resolve(os.tmpdir()) + path.sep;
  if (!resolved.startsWith(parent) || !path.basename(resolved).startsWith('autodl-ai-ui-isolated-')) throw Error('invalid isolated cleanup target');
  fs.rmSync(resolved, { recursive: true, force: true });
}
