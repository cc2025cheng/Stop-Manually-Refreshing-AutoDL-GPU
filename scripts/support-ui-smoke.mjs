import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright';
import { createApplication } from '../src/server.mjs';
import { SUPPORT_IMAGE_URL_LIMIT } from '../public/support-image.js';
import { SyntheticAdapter } from '../tests/fixtures/synthetic-adapter.mjs';

const runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'autodl-support-ui-isolated-'));
const syntheticKey = 'sk-support-ui-synthetic-only-1234';
const workflowQuestion = '抢卡的操作流程是什么';
const cloneStartQuestion = '迁移克隆启动按钮在哪里';
const unknownSubmitQuestion = '本地任务已提交，没看到新实例，还能重试吗';
const multiModelQuestion = 'A100 80GB 和 H100 80GB 能同时监测吗？';
const musaQuestion = '摩尔线程专区怎么选社区镜像？';
const specialtyReplies = new Map([
  [multiModelQuestion, { answer: '在第一个 GPU 型号下方点「添加候选型号」。', references: ['scan-regions'] }],
  [musaQuestion, { answer: '摩尔线程专区不支持社区镜像，只使用官方 MUSA 镜像。', references: ['image-specialty-regions'] }],
]);
const workflowReply = '先完成 AutoDL 登录核验，再到「资源监测」选「新建实例」或「迁移克隆」配置任务。';
const firstQuestion = '创建并开机后结果不明，怎么处理？';
const imageChatQuestion = '重新看一下提交结果不明。';
const historyKey = 'autodl-support-history-v1';
const feedbackUrl = 'https://github.com/cc2025cheng/Stop-Manually-Refreshing-AutoDL-GPU/issues/new/choose';
const calls = [];
const errors = [];
let app, browser, slow, modelAborted, failNextImages;
const rejectExternal = () => { throw Error('页面回归禁止请求外部服务'); };
const fetchModel = async (_url, options) => {
  const payload = JSON.parse(options.body);
  const user = payload.messages.at(-1).content;
  const images = Array.isArray(user) ? user.slice(1).map(part => {
    assert.equal(part.type, 'image_url');
    return part.image_url.url;
  }) : [];
  const input = JSON.parse(Array.isArray(user) ? user[0].text : user);
  assert.equal(options.headers.Authorization, `Bearer ${syntheticKey}`);
  const marker = '本次检索资料：';
  const evidenceLine = payload.messages[0].content.split('\n').at(-1);
  assert.ok(evidenceLine.startsWith(marker));
  const evidence = JSON.parse(evidenceLine.slice(marker.length));
  calls.push({ evidence, images, ...input });
  if (slow) {
    await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }));
    modelAborted = true;
    throw options.signal.reason;
  }
  if (images.length && failNextImages) {
    failNextImages = false;
    return new Response('', { status: 503 });
  }
  const isWorkflow = input.question === workflowQuestion;
  const answer = images.length ? '截图提示 INSTANCE_LIST_UNAVAILABLE。请核对子账号的实例列表权限。'
    : isWorkflow ? workflowReply : '先到「任务队列」查看原任务。<img src=x onerror=alert(1)>';
  const content = JSON.stringify(specialtyReplies.get(input.question) ?? {
    answer, references: [images.length ? 'subaccount' : isWorkflow ? 'modes' : 'submission', 'unknown'],
  });
  return Response.json({ choices: [{ message: { content }, finish_reason: 'stop' }] });
};

try {
  app = createApplication({ runtimeDir, startEngine: false, adapters: { autodl: new SyntheticAdapter() },
    aiOptions: { fetchImpl: fetchModel }, walletOptions: { fetchImpl: rejectExternal } });
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const executablePath = [process.env.AI_TEST_BROWSER, chromium.executablePath(),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe']
    .filter(Boolean).find(candidate => existsSync(candidate));
  if (!executablePath) throw Error('未找到浏览器，请安装 Playwright Chromium 或设置 AI_TEST_BROWSER');
  browser = await chromium.launch({ executablePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
  page.on('pageerror', error => errors.push(error.message));
  const externalRequests = [];
  // 拦截新标签页的第一条请求，不实际访问 GitHub。
  await page.context().route('**/*', route => {
    const request = route.request();
    if (new URL(request.url()).origin === base) return route.continue();
    externalRequests.push(request);
    if (request.url() !== feedbackUrl) return route.abort();
    return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<h1>模拟 GitHub 反馈页</h1>' });
  });
  await page.goto(base);
  await page.waitForFunction(() => document.querySelector('#connection').textContent === '已连接');

  const nav = page.locator('[data-view=support]');
  const form = page.locator('#ai-settings-form');
  const question = page.locator('#support-question');
  const send = page.locator('#support-send');
  const cancel = page.locator('#support-cancel');
  const replies = page.locator('#support-messages [data-role=assistant]');
  const userMessages = page.locator('#support-messages [data-role=user]');
  const historyOpen = page.getByRole('button', { name: '历史记录', exact: true });
  const historyDialog = page.getByRole('dialog', { name: '客服历史记录' });
  const historyEntry = text => historyDialog.locator('[data-support-open]').filter({ hasText: text });
  const storedHistory = () => page.evaluate(key => JSON.parse(localStorage.getItem(key)), historyKey);
  const reloadSupport = async () => { await page.reload(); await nav.click(); };
  const feedbackOpen = page.getByRole('button', { name: '反馈问题', exact: true });
  const feedbackDialog = page.getByRole('dialog', { name: '反馈问题', exact: true });
  const followFeedback = async () => {
    const originalUrl = page.url();
    const before = externalRequests.length;
    await feedbackOpen.click();
    await feedbackDialog.getByText(/GitHub Issues 是公开的.*不会自动附带对话、日志或截图/u).waitFor();
    assert.equal(externalRequests.length, before);
    const link = feedbackDialog.getByRole('link', { name: '前往 GitHub 反馈', exact: true });
    assert.equal(await link.getAttribute('href'), feedbackUrl);
    const [tab] = await Promise.all([page.waitForEvent('popup'), link.click()]);
    await tab.getByRole('heading', { name: '模拟 GitHub 反馈页' }).waitFor();
    assert.equal(tab.url(), feedbackUrl);
    assert.equal(await tab.evaluate(() => window.opener === null && document.referrer === ''), true);
    const requests = externalRequests.slice(before);
    assert.equal(requests.length, 1);
    const [request] = requests;
    assert.equal(request.method(), 'GET');
    assert.equal(request.postData(), null);
    const headers = await request.allHeaders();
    for (const name of ['referer', 'x-local-token', 'authorization', 'cookie']) assert.equal(headers[name], undefined, name);
    await tab.close();
    await feedbackDialog.getByRole('button', { name: '关闭反馈提示' }).click();
    await feedbackDialog.waitFor({ state: 'hidden' });
    assert.equal(page.url(), originalUrl);
  };
  const chatUrl = base + '/api/support/chat';
  let chatRequests = 0;
  page.on('request', request => { if (request.url() === chatUrl) chatRequests++; });

  assert.equal(await nav.count(), 1);
  await nav.click();
  await historyOpen.click();
  await historyDialog.getByText('还没有保存的对话。').waitFor();
  await page.keyboard.press('Escape');
  await historyDialog.waitFor({ state: 'hidden' });
  assert.equal(await storedHistory(), null);
  assert.equal(chatRequests, 0);
  await page.getByRole('button', { name: firstQuestion, exact: true }).click();
  assert.equal(await question.inputValue(), firstQuestion);
  assert.equal(await send.isDisabled(), true);
  assert.equal(calls.length, 0);
  assert.equal(externalRequests.length, 0);
  await followFeedback();
  assert.equal(await question.inputValue(), firstQuestion);
  assert.equal(await storedHistory(), null);
  assert.equal(chatRequests, 0);
  assert.equal(calls.length, 0);

  await page.locator('#support [data-ai-settings]').click();
  assert.equal(await form.locator('[name=enabled]').isChecked(), false);
  await form.locator('[name=apiKey]').fill(syntheticKey);
  await form.locator('button[type=submit]').click();
  await send.click();
  await replies.first().waitFor();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].history, []);
  assert.equal(calls[0].evidence[0]?.id, 'submission');
  assert.equal(await replies.first().locator('img').count(), 0);
  assert.match(await replies.first().textContent(), /<img src=x onerror=alert\(1\)>/);
  const source = replies.first().getByRole('link', { name: calls[0].evidence[0].title, exact: true });
  assert.equal(await replies.first().getByRole('link').count(), 1);
  const sourceUrl = new URL(await source.getAttribute('href'));
  assert.equal(sourceUrl.origin + sourceUrl.pathname,
    'https://github.com/cc2025cheng/Stop-Manually-Refreshing-AutoDL-GPU/blob/main/docs/USER_GUIDE.md');
  assert.equal(decodeURIComponent(sourceUrl.hash), '#提交结果不明重启和数据保留');

  const nextQuestions = ['第一条追问', '第二条追问', '第三条追问', '第四条追问'];
  for (const [index, text] of nextQuestions.entries()) {
    await question.fill(text);
    await send.click();
    await replies.nth(index + 1).waitFor();
  }
  assert.deepEqual(calls.at(-1).history.map(turn => turn.question), nextQuestions.slice(0, 3));

  await page.locator('[data-view=ai]').click();
  await page.locator('#ai [data-ai-settings]').click();
  assert.equal(await page.locator('#ai-settings-dialog').count(), 1);
  assert.equal(await form.locator('[name=apiKey]').inputValue(), '');
  assert.equal(await form.locator('[name=enabled]').isChecked(), false);
  assert.match(await page.locator('#ai-key-status').textContent(), /已配置 Key/);
  await page.keyboard.press('Escape');
  await nav.click();
  assert.equal(await replies.count(), 5);

  const initialArchive = await storedHistory();
  const firstChatId = initialArchive.activeId;
  assert.equal(initialArchive.conversations.length, 1);
  assert.equal(initialArchive.conversations[0].turns.length, 5);
  slow = true;
  const chatRequest = page.waitForRequest(request => new URL(request.url()).pathname === '/api/support/chat');
  await question.fill('等待取消的消息');
  await send.click();
  await chatRequest;
  for (let attempt = 0; attempt < 100 && calls.length < 6; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(calls.length, 6);
  await cancel.click();
  await page.locator('#support-error').waitFor({ state: 'visible' });
  assert.match(await page.locator('#support-error').textContent(), /已停止等待/);
  assert.equal(await question.inputValue(), '等待取消的消息');
  assert.equal(await replies.count(), 5);
  for (let attempt = 0; attempt < 100 && !modelAborted; attempt++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(modelAborted, true);
  assert.deepEqual(await storedHistory(), initialArchive);
  slow = false;

  await page.locator('#support-new').click();
  assert.equal(await replies.count(), 0);
  assert.equal(await question.inputValue(), '');
  assert.equal(await page.locator('#support-empty').isVisible(), true);
  await page.setViewportSize({ width: 360, height: 800 });
  assert.deepEqual(await storedHistory(), { ...initialArchive, activeId: null });
  await question.fill(imageChatQuestion);
  await send.click();
  await replies.first().waitFor();
  assert.deepEqual(calls.at(-1).history, []);

  // 两张含随机像素的合成截图合计超过旧的单图请求上限。
  const screenshots = await page.evaluate(() => Array.from({ length: 5 }, (_, index) => {
    const canvas = document.createElement('canvas');
    canvas.width = (index < 2 ? 960 : 320) + index;
    canvas.height = index < 2 ? 550 : 100;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    if (index < 2) {
      const pixels = context.createImageData(canvas.width, canvas.height - 80);
      let state = 11 + index;
      for (let i = 0; i < pixels.data.length; i++) {
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        pixels.data[i] = i % 4 === 3 ? 255 : state >>> 24;
      }
      context.putImageData(pixels, 0, 80);
    }
    context.fillStyle = '#111';
    context.font = '20px sans-serif';
    context.fillText(`IMAGE ${index + 1} INSTANCE_LIST_UNAVAILABLE`, 24, 46);
    return canvas.toDataURL('image/png').split(',')[1];
  }));
  const imageFiles = screenshots.map((base64, index) => ({
    name: `synthetic-support-${index + 1}.png`, mimeType: 'image/png', buffer: Buffer.from(base64, 'base64'),
  }));
  const preview = page.locator('#support-image-list img');
  const attach = page.locator('#support-attach');
  const fileInput = page.locator('#support-file');
  const error = page.locator('#support-error');
  const beforeImages = calls.length;
  const waitForPreviews = async count => page.waitForFunction(expected => {
    const images = Array.from(document.querySelectorAll('#support-image-list img'));
    return images.length === expected && images.every(image => image.complete && image.naturalWidth > 0);
  }, count);
  const displayedWidths = () => preview.evaluateAll(images => images.map(image => image.naturalWidth));
  const hashes = urls => urls.map(url => createHash('sha256').update(url).digest('hex'));
  const paste = indexes => question.evaluate((box, files) => {
    const clipboardData = new DataTransfer();
    for (const [index, base64] of files) {
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
      clipboardData.items.add(new File([bytes], `synthetic-clipboard-${index}.png`, { type: 'image/png' }));
    }
    box.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, indexes.map(index => [index, screenshots[index]]));

  const choosing = page.waitForEvent('filechooser');
  await attach.click();
  const chooser = await choosing;
  assert.equal(chooser.isMultiple(), true);
  await chooser.setFiles(imageFiles.slice(0, 2));
  await waitForPreviews(2);
  assert.deepEqual(await displayedWidths(), [960, 961]);
  assert.equal(await page.locator('#support-image-count').textContent(), '2 / 4 张截图');
  assert.equal(await send.isEnabled(), true);

  await paste([2]);
  await waitForPreviews(3);
  await fileInput.setInputFiles(imageFiles.slice(3));
  await error.waitFor();
  assert.match(await error.textContent(), /还可添加 1 张/);
  assert.deepEqual(await displayedWidths(), [960, 961, 322]);

  await paste([3]);
  await waitForPreviews(4);
  assert.equal(await attach.isDisabled(), true);
  await paste([4]);
  await error.waitFor();
  assert.match(await error.textContent(), /最多添加 4 张/);
  assert.deepEqual(await displayedWidths(), [960, 961, 322, 323]);
  await page.getByRole('button', { name: '移除截图 3' }).click();
  await waitForPreviews(3);
  assert.equal(await attach.isEnabled(), true);
  assert.deepEqual(await displayedWidths(), [960, 961, 323]);

  await page.getByRole('button', { name: '移除截图 3' }).click();
  await waitForPreviews(2);
  await fileInput.setInputFiles([{ ...imageFiles[3], buffer: Buffer.from('synthetic corrupt PNG') }, imageFiles[4]]);
  await error.waitFor();
  await waitForPreviews(3);
  assert.match(await error.textContent(), /第 1 张截图未添加。无法读取/);
  assert.deepEqual(await displayedWidths(), [960, 961, 324]);
  await paste([3]);
  await waitForPreviews(4);
  assert.deepEqual(await displayedWidths(), [960, 961, 324, 323]);
  assert.equal(await question.inputValue(), '');
  assert.equal(calls.length, beforeImages);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);

  const expected = hashes(await preview.evaluateAll(images => images.map(image => image.src)));
  const beforeImageFailure = await storedHistory();
  const beforeFeedbackChat = chatRequests;
  await question.fill('仅用于回归的未发送草稿');
  await followFeedback();
  assert.equal(await question.inputValue(), '仅用于回归的未发送草稿');
  assert.deepEqual(hashes(await preview.evaluateAll(images => images.map(image => image.src))), expected);
  assert.deepEqual(await storedHistory(), beforeImageFailure);
  assert.equal(chatRequests, beforeFeedbackChat);
  assert.equal(calls.length, beforeImages);
  await question.fill('');
  failNextImages = true;
  await send.click();
  await error.waitFor();
  await waitForPreviews(4);
  assert.deepEqual(hashes(await preview.evaluateAll(images => images.map(image => image.src))), expected);
  assert.equal(calls.length, beforeImages + 1);
  assert.deepEqual(await storedHistory(), beforeImageFailure);
  assert.deepEqual(hashes(calls.at(-1).images), expected);
  await send.click();
  await replies.nth(1).waitFor();
  assert.equal(calls.length, beforeImages + 2);
  assert.equal(calls.at(-1).question, '请帮我看这几张截图。');
  assert.deepEqual(hashes(calls.at(-1).images), expected);
  assert.ok(calls.at(-1).images.reduce((sum, image) => sum + image.length, 0) > 98_304 + SUPPORT_IMAGE_URL_LIMIT);
  assert.ok(calls.at(-1).evidence.some(entry => entry.id === 'subaccount'
    && entry.codes?.includes('INSTANCE_LIST_UNAVAILABLE')));
  assert.equal(await replies.nth(1).getByRole('link', { name: '子账号登录与实例列表权限' }).count(), 1);
  assert.match(await userMessages.nth(1).textContent(), /附有 4 张截图/);
  const afterImageReply = await storedHistory();
  const imageTurn = afterImageReply.conversations.find(chat => chat.id === afterImageReply.activeId).turns.at(-1);
  assert.equal(imageTurn.imageCount, 4);
  assert.deepEqual(Object.keys(imageTurn).sort(), ['answer', 'citations', 'imageCount', 'question']);
  assert.doesNotMatch(JSON.stringify(afterImageReply), /data:image|base64,/u);
  await waitForPreviews(0);
  assert.equal(await page.locator('#support-attachment').isVisible(), false);

  await question.fill('那怎么处理？');
  await send.click();
  await replies.nth(2).waitFor();
  assert.deepEqual(calls.at(-1).images, []);
  assert.equal(calls.at(-1).history.at(-1).hadImage, true);
  assert.equal(calls.at(-1).evidence[0]?.id, 'subaccount');

  // 模拟仍在运行的单图版后台，确认新版页面用原接口发送截图。
  const stateUrl = base + '/api/state';
  const singleImageState = async route => {
    const response = await route.fetch({ maxRedirects: 0 });
    const snapshot = await response.json();
    delete snapshot.ai.supportMaxImages;
    await route.fulfill({ response, json: snapshot });
  };
  await page.route(stateUrl, singleImageState);
  await paste([2]);
  await waitForPreviews(1);
  await page.waitForFunction(() => document.querySelector('#support-image-count').textContent === '1 / 1 张截图');
  await paste([3]);
  await error.waitFor();
  assert.match(await error.textContent(), /最多添加 1 张/);
  const singleImageRequest = page.waitForRequest(base + '/api/support/chat');
  await send.click();
  const singleImageBody = (await singleImageRequest).postDataJSON();
  assert.match(singleImageBody.image, /^data:image\/png;base64,/);
  assert.equal(singleImageBody.images, undefined);
  await replies.nth(3).waitFor();
  await waitForPreviews(0);
  await page.unroute(stateUrl, singleImageState);

  await page.locator('#support [data-ai-settings]').click();
  await form.locator('[name=model]').fill('deepseek-v4-pro');
  await form.locator('button[type=submit]').click();
  await page.locator('#support-image-model').waitFor();
  assert.equal(await attach.isDisabled(), true);
  await question.fill('这里仍可发送文字');
  assert.equal(await send.isEnabled(), true);

  // 用户反馈：口语没有命中资料时，模型无从给出实际入口。
  await page.locator('#support-new').click();
  const beforeWorkflow = calls.length;
  await question.fill(workflowQuestion);
  await send.click();
  await replies.first().waitFor();
  assert.equal(calls.length, beforeWorkflow + 1);
  const workflow = calls.at(-1);
  assert.equal(workflow.question, workflowQuestion);
  assert.deepEqual(workflow.history, []);
  assert.deepEqual(workflow.images, []);
  assert.deepEqual(workflow.evidence.map(entry => entry.id), ['modes']);
  const [workflowEvidence] = workflow.evidence;
  for (const label of ['检查登录状态', '资源监测', '同步 AutoDL 型号', '选择源实例', '启动自动创建并开机', '启动自动克隆并开机',
    '开始真实库存监测', '任务队列', '消息中心', '目标运行不代表复制完成', '使用与收尾']) {
    assert.ok(workflowEvidence.steps.some(step => step.includes(label)), label);
  }
  assert.ok(workflowEvidence.navigation.some(route => route.path.endsWith('「启动自动克隆并开机」') && route.note.includes('不会立刻开机')));
  assert.ok((await replies.first().textContent()).includes(workflowReply));
  const flowLink = replies.first().getByRole('link');
  assert.equal(await flowLink.count(), 1);
  const flowUrl = new URL(await flowLink.getAttribute('href'));
  assert.equal(flowUrl.origin + flowUrl.pathname, sourceUrl.origin + sourceUrl.pathname);
  assert.equal(decodeURIComponent(flowUrl.hash), '#首次使用的完整流程');

  await question.fill(cloneStartQuestion);
  await send.click();
  await replies.nth(1).waitFor();
  const cloneStart = calls.at(-1);
  assert.equal(cloneStart.question, cloneStartQuestion);
  assert.equal(cloneStart.evidence[0].id, 'clone-start');
  assert.ok(cloneStart.evidence.every(entry => !entry.steps));
  assert.ok(cloneStart.evidence[0].navigation.some(route => /资源监测.*建立监测任务.*迁移克隆.*启动自动克隆并开机/u.test(route.path)
    && /发现空卡后.*表单底部.*开始监测.*不会立刻开机/u.test(route.note)));

  await question.fill(unknownSubmitQuestion);
  await send.click();
  await replies.nth(2).waitFor();
  const unknownSubmit = calls.at(-1);
  assert.equal(unknownSubmit.question, unknownSubmitQuestion);
  assert.equal(unknownSubmit.evidence[0].id, 'submission');
  assert.match(unknownSubmit.evidence[0].text, /本地入队不等于已经点过官网.*不能视为未创建.*不要.*再次点击/u);
  assert.ok(unknownSubmit.evidence[0].navigation.some(route => /详情与日志.*重新核对实例列表/u.test(route.path)
    && /仅已点击或平台已受理.*两分钟.*不再次提交/u.test(route.note)));

  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  assert.equal(await page.locator('#support-thread').evaluate(element => element.scrollWidth <= element.clientWidth), true);
  // 各开一段新对话，核对客服接口实际交给模拟模型的资料。
  for (const [text, { references: [expectedId] }] of specialtyReplies) {
    await page.locator('#support-new').click();
    const before = calls.length;
    await question.fill(text);
    await send.click();
    await replies.first().waitFor();
    assert.equal(calls.length, before + 1);
    const request = calls.at(-1);
    assert.equal(request.question, text);
    assert.deepEqual(request.history, []);
    assert.deepEqual(request.images, []);
    const [entry] = request.evidence;
    assert.equal(entry?.id, expectedId);
    if (expectedId === 'scan-regions') {
      assert.match(entry.text, /最多 20 个不同的精确型号.*新建可多选.*同一任务只完成一次/u);
      assert.ok(entry.navigation.some(route => /资源监测.*建立监测任务.*「添加候选型号」$/u.test(route.path)
        && route.note.includes('在第一个 GPU 型号下方')));
    } else {
      assert.deepEqual(request.evidence.map(item => item.id), ['image-specialty-regions']);
      assert.match(entry.text, /摩尔线程专区须单独选.*不支持克隆、我的镜像或社区镜像/u);
      assert.ok(entry.navigation.some(route => route.path.endsWith('「摩尔线程专区」')));
      assert.ok(entry.navigation.some(route => /官方基础镜像.*「MUSA 版本」$/u.test(route.path)));
      assert.ok(entry.navigation.every(route => !/社区镜像|我的镜像|迁移克隆|CUDA 版本/u.test(route.path)));
    }
    const guideLink = replies.first().getByRole('link', { name: entry.title, exact: true });
    assert.equal(await guideLink.count(), 1);
    const guideUrl = new URL(await guideLink.getAttribute('href'));
    assert.equal(guideUrl.origin + guideUrl.pathname, sourceUrl.origin + sourceUrl.pathname);
    assert.equal(decodeURIComponent(guideUrl.hash), '#多型号与专区');
  }

  // 刷新、打开列表、切换对话都不发客服请求，图片只还原张数和引用。
  const beforeBrowsing = { requests: chatRequests, model: calls.length };
  const beforeReload = await storedHistory();
  await reloadSupport();
  await userMessages.first().waitFor();
  assert.match(await userMessages.first().textContent(), /摩尔线程专区怎么选社区镜像/u);
  assert.deepEqual(await storedHistory(), beforeReload);
  await historyOpen.click();
  await historyEntry(imageChatQuestion).click();
  assert.match(await userMessages.nth(1).textContent(), /附有 4 张截图/u);
  assert.equal(await replies.nth(1).getByRole('link', { name: '子账号登录与实例列表权限' }).count(), 1);
  assert.equal(await page.locator('#support-messages img').count(), 0);
  assert.equal(await page.locator('#support-attachment').isVisible(), false);
  await historyOpen.click();
  const firstEntry = historyEntry(firstQuestion);
  await firstEntry.click();
  assert.equal(await replies.count(), 5);
  assert.equal((await storedHistory()).activeId, firstChatId);
  assert.equal(chatRequests, beforeBrowsing.requests);
  assert.equal(calls.length, beforeBrowsing.model);

  const syntheticAddress = 'support-history-person@example.test';
  await question.fill('恢复之后的新问题。\n邮箱：' + syntheticAddress + '\n' + syntheticKey);
  await send.click();
  await replies.nth(5).waitFor();
  assert.deepEqual(calls.at(-1).history.map(turn => turn.question), nextQuestions.slice(-3));
  assert.deepEqual(calls.at(-1).images, []);
  const beforeDelete = await storedHistory();
  const resumed = beforeDelete.conversations.find(chat => chat.id === firstChatId);
  assert.equal(resumed.turns.length, 6);
  assert.equal(resumed.turns.at(-1).question, calls.at(-1).question);
  assert.match(resumed.turns.at(-1).question, /已隐藏/u);
  for (const secret of [syntheticAddress, syntheticKey]) assert.ok(!JSON.stringify(beforeDelete).includes(secret));
  await historyOpen.click();
  const deleteFirst = historyDialog.getByRole('button', { name: '删除对话：' + firstQuestion, exact: true });
  const confirmDeletion = async accept => {
    const handled = page.waitForEvent('dialog').then(async prompt => {
      const message = prompt.message();
      if (accept) await prompt.accept();
      else await prompt.dismiss();
      return message;
    });
    const [message] = await Promise.all([handled, deleteFirst.click()]);
    assert.match(message, /不会删除 DeepSeek 侧的数据/u);
  };
  await confirmDeletion(false);
  assert.deepEqual(await storedHistory(), beforeDelete);
  await confirmDeletion(true);
  await firstEntry.waitFor({ state: 'detached' });
  assert.equal((await storedHistory()).conversations.length, beforeDelete.conversations.length - 1);
  assert.equal((await storedHistory()).activeId, null);
  await reloadSupport();
  assert.equal(await replies.count(), 0);
  await historyOpen.click();
  assert.equal(await firstEntry.count(), 0);
  assert.equal(await historyEntry(imageChatQuestion).count(), 1);
  await page.keyboard.press('Escape');
  await historyDialog.waitFor({ state: 'hidden' });
  assert.equal(chatRequests, beforeBrowsing.requests + 1);
  assert.equal(calls.length, beforeBrowsing.model + 1);

  // 旧后台能回答但不提供经过脱敏的问题。不能用原始文字填充历史。
  const oldSupportResponse = async route => {
    const response = await route.fetch({ maxRedirects: 0 });
    const json = await response.json();
    delete json.question;
    await route.fulfill({ response, json });
  };
  const beforeOldReply = await storedHistory();
  await page.route(chatUrl, oldSupportResponse);
  await question.fill('旧后台的问题：' + syntheticAddress);
  await send.click();
  await replies.first().waitFor();
  await page.getByText('后台未提供脱敏后的问题，本轮未写入历史。', { exact: true }).filter({ visible: true }).waitFor();
  assert.deepEqual(await storedHistory(), beforeOldReply);
  await page.unroute(chatUrl, oldSupportResponse);

  assert.deepEqual(errors, []);
  assert.equal(app.store.data.tasks.length, 0);
  console.log('AI 客服页面回归通过（模拟 DeepSeek、口语流程与来源、按钮路径与生效条件、多型号与专区、结果不明只读对账、多选与追加截图、按序发送、超限、移除、失败重试、文字追问、本地历史恢复与脱敏保存、逐段删除、旧后台兼容、无 Key 公开反馈与隐私边界、窄屏）');
} finally {
  await browser?.close();
  await app?.close();
}
