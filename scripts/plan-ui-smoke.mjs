// AI 选卡页面回归：临时状态目录、合成会话与型号目录、合成镜像菜单、内存替身模型。不连接 AutoDL 或任何模型服务。
import { selectSyntheticImage, syntheticImageOptions } from '../tests/fixtures/images.mjs';
import { gate } from '../tests/helpers.mjs';
import { seedGpuCatalog, SYNTHETIC_GPU_CATALOG } from '../tests/fixtures/gpu-catalog.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createApplication } from '../src/server.mjs';
import { SyntheticAdapter } from '../tests/fixtures/synthetic-adapter.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'autodl-plan-ui-isolated-'));
const PROJECT = 'pip install torch==2.1.0+cu121\nVicuna-7B requires around 14GB of GPU memory. Vicuna-13B requires around 28GB of GPU memory.';
const KEY = 'sk-plan-ui-synthetic-not-real-123456';
const FILE_SECRET = 'synthetic-project-secret-never-send';
const projectDir = path.join(dir, 'synthetic-project');
const unsupportedDir = path.join(dir, 'unsupported-project');
fs.mkdirSync(unsupportedDir);
fs.writeFileSync(path.join(unsupportedDir, 'sample.dat'), '非项目资料');
for (const sub of ['src', '.runtime', 'data', 'models']) fs.mkdirSync(path.join(projectDir, sub), { recursive: true });
for (const [name, content] of Object.entries({ 'README.md': PROJECT, 'requirements.txt': 'torch==2.1.0',
  'src/infer.py': 'import torch\nmodel = AutoModel.from_pretrained("Vicuna-13B")\napi_key="' + FILE_SECRET + '"',
  '.env': 'DEEPSEEK_API_KEY=' + FILE_SECRET, '.runtime/state.json': JSON.stringify({ cookie: FILE_SECRET }),
  'data/private.json': FILE_SECRET, 'models/model.safetensors': 'synthetic-weight-body-never-send' })) fs.writeFileSync(path.join(projectDir, name), content);

// 第一次追问要跑哪个大小；回答后给出结论。模型把 24GB 的 RTX 4090 判为可用，程序按资料写明的 28GB 改为不满足。
const REPLIES = [
  { status: 'need_info', summary: '资料里有 7B 和 13B 两个模型', questions: [{ question: '你要跑哪个大小的模型？', options: ['Vicuna-7B', 'Vicuna-13B'] }] },
  { status: 'ok', configuration: { gpuCount: 1, why: '单卡 48GB 即可' }, summary: '13B 推理约需 28GB 显存',
    understanding: { model: 'Vicuna-13B', paramsB: 13, task: 'infer', precision: 'FP16', torch: '==2.1.0', cuda: '12.1', vramGB: 28, vramBasis: 'stated',
      evidence: [{ field: 'vramGB', quote: 'Vicuna-13B requires around 28GB of GPU memory.' }, { field: 'torch', quote: 'pip install torch==2.1.0+cu121' }, { field: 'cuda', quote: 'pip install torch==2.1.0+cu121' }] },
    gpus: [{ model: 'RTX 4090', verdict: 'ok', reason: '模型误判为够用' }, { model: 'L20', verdict: 'ok', reason: '48GB 放得下' }, { model: 'A100 80GB', verdict: 'ok', reason: '80GB' },
      { model: 'A100', verdict: 'check', reason: '同名有 40GB 与 80GB' }, { model: 'RTX 3090', verdict: 'no', reason: '24GB 不够' }, { model: 'RTX 4090D', verdict: 'no', reason: '24GB 不够' }],
    recommendation: { model: 'RTX 4090', why: '便宜' }, assumptions: ['按 FP16 推理'] },
  { status: 'ok', configuration: { gpuCount: 2, why: 'vLLM 张量并行，2 卡各约 17GB' }, summary: '14B BF16 推理采用两卡并行',
    understanding: { model: 'Qwen2.5-14B', paramsB: 14, task: 'infer', precision: 'BF16', torch: '==2.1.0', cuda: '12.1', vramGB: 17, vramBasis: 'estimated',
      evidence: [{ field: 'torch', quote: 'torch==2.1.0' }] },
    gpus: [{ model: 'RTX 4090', verdict: 'ok', reason: '每卡 24GB 可用' }, { model: 'L20', verdict: 'ok', reason: '48GB 可用' }],
    recommendation: { model: 'RTX 4090', why: '两卡并行且同步时有空闲' } },
];
let calls = 0, app, browser;
const errors = [], sent = [];
try {
  app = createApplication({ runtimeDir: dir, startEngine: false,
    adapters: { autodl: Object.assign(new SyntheticAdapter(), { imageOptions: syntheticImageOptions,
      sessionStatus: () => ({ state: 'ready', browserOpen: true, label: '会话可用', message: '仅内存合成会话', checkedAt: 1 }) }) },
    aiOptions: { fetchImpl: async (url, options) => { calls++; assert.equal(url, 'https://api.deepseek.com/chat/completions'); assert.equal(options.headers.Authorization, 'Bearer ' + KEY);
      sent.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(REPLIES[Math.min(calls, REPLIES.length) - 1]) }, finish_reason: 'stop' }], usage: { prompt_tokens: 2400, completion_tokens: 600, total_tokens: 3000 } })); } } });
  const catalog = structuredClone(SYNTHETIC_GPU_CATALOG);
  catalog.checkedAt = Date.now() - 20 * 60000;
  for (const row of catalog.regions) {
    for (const model of row.models) if (model.model === 'A100 80GB') model.disabled = true;
  }
  seedGpuCatalog(app.store, catalog);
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
  await page.locator('[data-view=ai]').click();
  // 1) 没有 Key：只能用规则估算，不调用模型
  assert.equal(await page.locator('#plan-submit').isDisabled(), true);
  const folderInput = page.locator('#plan-folder'), folderSelection = page.locator('#plan-folder-selection');
  assert.equal(await page.locator('#plan-folder-button .file-control-action').textContent(), '选择文件夹');
  assert.equal(await folderSelection.textContent(), '未选择文件夹');
  assert.equal(await folderInput.isHidden(), true);
  await folderInput.setInputFiles(unsupportedDir);
  await page.waitForFunction(() => document.querySelector('#plan-folder-selection').textContent === '文件夹未整理');
  assert.match(await page.locator('#plan-folder-status').textContent(), /没有找到可整理的运行资料/);
  // 大目录用内存中的合成文件清单触发同一个选择处理流程，不落地一万份测试文件。
  await folderInput.evaluate(input => {
    const files = Array.from({ length: 12000 }, (_, i) => ({
      name: 'main.js', webkitRelativePath: 'synthetic-large-project/node_modules/pkg-' + i + '/main.js', size: 0,
      text: async () => { throw Error('不应读取排除文件'); },
    }));
    const dependency = new File(['torch==2.1.0'], 'requirements.txt', { type: 'text/plain' });
    Object.defineProperty(dependency, 'webkitRelativePath', { value: 'synthetic-large-project/requirements.txt' });
    files.push(dependency);
    Object.defineProperty(input, 'files', { configurable: true, value: files });
    try { input.dispatchEvent(new Event('change', { bubbles: true })); }
    finally { delete input.files; }
  });
  await page.waitForFunction(() => document.querySelector('#plan-folder-status').textContent.includes('已从 12001 个文件整理 1 份文本'));
  assert.match(await page.locator('#plan-folder-status').textContent(), /跳过 12000 个文件、0 个过大文件、0 个读取失败文件/);
  assert.match(await page.locator('#plan-form [name=projectText]').inputValue(), /torch==2\.1\.0/);
  assert.equal(calls, 0); assert.equal(await page.locator('#plan-form [name=consent]').isChecked(), false);
  assert.equal(await folderSelection.textContent(), '已选择：synthetic-large-project');
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.locator('#plan-folder-button').press('Enter')]);
  await chooser.setFiles(projectDir);
  await page.waitForFunction(() => document.querySelector('#plan-folder-selection').textContent === '已选择：synthetic-project');
  assert.equal(await folderInput.inputValue(), ''); // 原生控件已重置，但页面上仍保留文件夹名称。
  const projectText = page.locator('#plan-form [name=projectText]');
  const preview = await projectText.inputValue();
  assert.match(preview, /【文件 "README.md"】/); assert.match(preview, /L1: pip install torch==2.1.0/);
  assert.match(preview, /src\/infer.py/); assert.match(preview, /权重元数据/);
  assert.equal(preview.includes(FILE_SECRET), false); assert.equal(preview.includes('synthetic-weight-body-never-send'), false);
  assert.equal(preview.includes('state.json'), false); assert.equal(preview.includes('data/private.json'), false);
  await projectText.fill('重选同一文件夹前的临时修改');
  await folderInput.setInputFiles(projectDir);
  await page.waitForFunction(expected => document.querySelector('#plan-form [name=projectText]').value === expected, preview);
  await folderInput.setInputFiles(unsupportedDir);
  await page.waitForFunction(() => document.querySelector('#plan-folder-status').textContent.includes('原有资料已保留'));
  assert.equal(await folderSelection.textContent(), '已选择：synthetic-project');
  assert.equal(await projectText.inputValue(), preview);
  assert.equal(await page.locator('#plan-form [name=consent]').isChecked(), false); assert.equal(calls, 0);
  assert.equal(await page.locator('#plan-form [name=gpuCount]').inputValue(), 'auto');
  await page.locator('#plan-rules').click(); await page.locator('#plan-results').waitFor({ state: 'visible' });
  const rules = await page.locator('#plan-results').textContent();
  assert.match(rules, /规则估算 · 只作参考/); assert.match(rules, /读出的条件/); assert.match(rules, /最大的 28GB/); assert.equal(calls, 0);
  // 2) 填写自己的 DeepSeek Key 后，AI 先追问，回答后给出结论
  await page.locator('#ai [data-ai-settings]').click();
  const settings = page.locator('#ai-settings-form');
  await settings.locator('[name=apiKey]').fill(KEY); await settings.locator('[name=enabled]').check(); await settings.locator('button[type=submit]').click();
  await page.waitForFunction(() => !document.querySelector('#plan-submit').disabled);
  await page.locator('#plan-form [name=consent]').check();
  await page.locator('#plan-submit').click(); await page.locator('#plan-questions').waitFor({ state: 'visible' });
  assert.match(await page.locator('#plan-questions').textContent(), /你要跑哪个大小的模型？/); assert.equal(calls, 1);
  assert.ok(sent[0].messages[1].content.includes(preview)); assert.equal(sent[0].messages[1].content.includes(FILE_SECRET), false);
  assert.match(sent[0].messages[1].content, /由你从 1–8、10、12 张中建议/);
  assert.match(sent[0].messages[1].content, /GPU 知识库/); assert.match(sent[0].messages[1].content, /RTX 4090｜Ada sm_89｜单卡 24GB/);
  await page.locator('#plan-questions input[type=radio][value="Vicuna-13B"]').check();
  const consent = page.locator('#plan-form [name=consent]');
  await consent.uncheck();
  await page.locator('#plan-answers button[type=submit]').click();
  assert.match(await page.locator('#toast').textContent(), /请先勾选同意/);
  await page.locator('[data-plan-skip]').click();
  assert.match(await page.locator('#toast').textContent(), /请先勾选同意/);
  assert.equal(calls, 1);
  assert.equal(await page.locator('#plan-questions').isVisible(), true);
  await consent.check();
  await page.locator('#plan-answers button[type=submit]').click();
  await page.waitForFunction(() => document.querySelector('#plan-status').textContent.includes('分析完成'));
  assert.equal(calls, 2); assert.match(sent[1].messages[1].content, /问：你要跑哪个大小的模型？\n答：Vicuna-13B/);
  assert.equal(await page.locator('#plan-questions').isHidden(), true);
  const text = await page.locator('#plan-results').textContent();
  assert.match(text, /AI 选卡结果/); assert.match(text, /推荐L20 · 1 张/); assert.match(text, /AI 原判：可用/); assert.match(text, /单卡 24GB，低于每卡所需 28GB/);
  assert.match(text, /改判了 1 个型号：RTX 4090（AI 判可用，核验后为不满足：单卡 24GB，低于每卡所需 28GB）/); assert.match(text, /原文已核对/);
  assert.equal(await page.locator('[data-plan-pick="RTX 4090"]').count(), 0);
  assert.equal(await page.locator('[data-plan-pick="A100 80GB"]').count(), 0);
  assert.equal(app.store.tasks().length, 0);
  // 可选：PLAN_UI_SHOT=<目录> 时保存选卡结果截图（合成数据），供文档使用
  if (process.env.PLAN_UI_SHOT) {
    fs.mkdirSync(process.env.PLAN_UI_SHOT, { recursive: true });
    await page.evaluate(() => document.querySelector('#toast').classList.add('hidden'));
    await page.locator('#plan-results').screenshot({ path: path.join(process.env.PLAN_UI_SHOT, 'plan-results.png') });
  }
  // 3) 填入新建任务：型号、地区与官方镜像（逐级读取合成菜单）
  await page.locator('.plan-recommend [data-plan-pick="L20"]').click();
  await page.waitForFunction(() => document.querySelector('#task-form [name=imagePath]').value.includes('12.1'));
  assert.equal(await page.locator('#task-form [name=gpuModel]').inputValue(), 'L20');
  assert.equal(await page.locator('#task-form [name=gpuCount]').inputValue(), '1');
  assert.equal(await page.locator('#task-form [name=imagePath]').inputValue(), 'PyTorch / 2.1.0 / 3.10(ubuntu22.04) / 12.1');
  assert.equal(await page.locator('#task-form [name=cuda]').inputValue(), '12.1');
  assert.equal(await page.locator('#dashboard').isHidden(), false); assert.equal(app.store.tasks().length, 0);
  // 4) 改了资料后重新开始，不沿用上一轮的回答
  await page.locator('[data-view=ai]').click();
  await page.locator('#plan-form [name=request]').fill('推理 Vicuna-13B');
  assert.equal(await page.locator('#plan-form [name=consent]').isChecked(), false);
  assert.equal(await page.locator('#plan-results').isHidden(), true);
  await page.locator('#plan-form [name=request]').fill('用 vLLM 推理 Qwen2.5-14B，支持两卡张量并行');
  await page.locator('#plan-form [name=consent]').check(); await page.locator('#plan-submit').click();
  await page.waitForFunction(() => document.querySelector('#plan-results').textContent.includes('2 张') && !document.querySelector('#plan-results').hidden);
  assert.equal(calls, 3); assert.match(await page.locator('#plan-results').textContent(), /每卡所需显存17GB/);
  const release = gate(), planImageUrl = base + '/api/plan/image';
  await page.route(planImageUrl, async route => {
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await page.evaluate(() => {
    const getRevision = window.getImagePlanRevision;
    window.planImageRevisionReads = 0;
    window.getImagePlanRevision = () => { window.planImageRevisionReads++; return getRevision(); };
  });
  const manual = ['Miniconda', 'conda3', '3.10(ubuntu22.04)', '12.1'];
  const readCache = () => page.evaluate(() => localStorage.getItem('autodl.official-images.v1'));
  let completed, manualCache;
  try {
    // RTX 4090 可用但依赖多卡分片，核验后的推荐是 L20。点列表中的 4090 来测试主动选择。
    const pick = page.locator('#plan-results table [data-plan-pick="RTX 4090"]');
    await Promise.all([page.waitForRequest(planImageUrl), pick.click()]);
    completed = page.waitForResponse(planImageUrl);
    await selectSyntheticImage(page, manual);
    manualCache = await readCache();
  } finally { release.resolve(); }
  const late = await (await completed).json();
  assert.equal(late.complete, true);
  assert.equal(late.path[0], 'PyTorch');
  await page.waitForFunction(() => window.planImageRevisionReads >= 2);
  assert.equal(await page.locator('#task-form [name=imagePath]').inputValue(), manual.join(' / '));
  assert.equal(await readCache(), manualCache);
  assert.equal(await page.locator('#task-form [name=gpuCount]').inputValue(), '2'); assert.equal(app.store.tasks().length, 0);
  await page.locator('[data-view=ai]').click();
  await page.locator('#plan-folder-clear').click();
  assert.equal(await folderSelection.textContent(), '未选择文件夹');
  assert.equal(await projectText.inputValue(), '');
  assert.equal(await page.locator('#plan-results').isHidden(), true); assert.equal(await page.locator('#plan-form [name=consent]').isChecked(), false);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), true);
  assert.deepEqual(errors, []);
  assert.equal((await page.content()).includes(KEY), false); assert.equal(fs.readFileSync(path.join(dir, 'state.json'), 'utf8').includes(KEY), false);
  console.log('规划页面回归通过：文件夹按钮与状态、同目录重选、整理失败保留原资料、超过一万文件仍筛选末尾资料、文件夹本地筛选与发送预览、凭据与权重正文不发送、无 Key 规则估算、AI 追问、核验改判、建议卡数填入任务草稿、资料变更与清除使旧结果失效、Key 不回显不落盘、窄屏布局。模型为内存替身，无外部调用。');
} finally {
  await browser?.close(); await app?.close();
  const resolved = path.resolve(dir), parent = path.resolve(os.tmpdir()) + path.sep;
  if (!resolved.startsWith(parent) || !path.basename(resolved).startsWith('autodl-plan-ui-isolated-')) throw Error('invalid isolated cleanup target');
  fs.rmSync(resolved, { recursive: true, force: true });
}
