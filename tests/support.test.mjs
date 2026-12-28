import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { SUPPORT_KNOWLEDGE } from '../src/support-knowledge.mjs';
import { retrieveSupportKnowledge, reviewSupportReply, supportMessages } from '../src/support.mjs';
import { SUPPORT_QUESTIONS } from './fixtures/support-questions.mjs';

const ids = matches => matches.map(entry => entry.id);
const evidenceFor = question => {
  const [system] = supportMessages({ question, history: [], images: [] }, retrieveSupportKnowledge(question));
  return JSON.parse(system.content.split('\n').at(-1).slice('本次检索资料：'.length));
};

test('客服检索先识别错误码，再按问法检索相关项目资料', () => {
  const cases = [
    ['子账号登录后为什么看不到实例？', 'subaccount'],
    ['提示 INSTANCE_LIST_UNAVAILABLE，怎么恢复登录？', 'subaccount'],
    ['GPU 库存发生变更，请刷新后重新选择', 'stock'],
    ['SUBMIT_DISABLED 是库存不足吗？', 'submit-disabled'],
    ['提交结果不明，没有新实例，能再次创建吗？', 'submission'],
    ['创建并开机后结果不明，怎么处理？', 'submission'],
    ['旧任务已有提交记录，同一个源实例还想再克隆一次', 'clone-conflict'],
    ['平台提示已租满，任务一直待核对，怎么解除提交记录？', 'release-submission'],
    ['卡在核验，数据盘复制完成怎么看？', 'clone-disk'],
    ['DISK_UNKNOWN', 'clone-size'],
    ['怎么同步我的镜像？', 'images'],
    ['GPU 单价缓存里没价格', 'pricing-coverage'],
    ['连接并查询余额，代金券算吗？', 'balance-voucher'],
    ['ＩＮＳＴＡＮＣＥ＿ＬＩＳＴ＿ＵＮＡＶＡＩＬＡＢＬＥ', 'subaccount'],
  ];
  for (const [question, expected] of cases) {
    const matches = retrieveSupportKnowledge(question);
    assert.equal(matches[0]?.id, expected, question);
    assert.ok(matches.length <= 3, question);
  }
  const informational = retrieveSupportKnowledge('SUBMIT_DISABLED');
  assert.deepEqual(ids(informational), ['submit-disabled']);
  assert.match(informational[0].text, /余额、镜像和配置/);
  assert.match(retrieveSupportKnowledge('DISK_UNKNOWN')[0].text, /核对源数据盘扩容容量/);
  assert.match(retrieveSupportKnowledge('SUBMIT_REJECTED')[0].text, /平台明确拒绝、表单恢复且两次完整列表核对/);
  assert.match(retrieveSupportKnowledge('SUBMIT_UNCLEAR')[0].text, /继续只读核对/);
  assert.match(retrieveSupportKnowledge('RESOURCE_GONE')[0].text, /点击前确认候选已被占用就跳过并继续监测/);
  assert.match(retrieveSupportKnowledge('RESOURCE_GONE')[0].text, /平台明确拒绝、表单恢复且两次完整列表核对都无新增/);
});

for (const [section, cases] of Object.entries(SUPPORT_QUESTIONS)) {
  test('客服检索口语问法：' + section, () => {
    for (const [question, expected] of cases) {
      assert.equal(retrieveSupportKnowledge(question)[0]?.id, expected, question);
    }
  });
}

test('不对未指明用途的流程或其他产品的问题套用候机室流程', () => {
  for (const question of ['操作流程是什么？', 'CS2 操作流程是什么？', 'CS2 从零开始的完整流程是什么？',
    '第一次用 Excel 怎么设置自动保存？', 'Excel 新建工作表步骤', 'Git 克隆的操作流程是什么？', '电脑怎样设置通电自动开机？']) {
    assert.deepEqual(retrieveSupportKnowledge(question, ['怎么自动等卡？']), [], question);
  }
});

test('入门流程的模型资料按阶段完整给出入口、授权时机、结果与收尾', () => {
  const hits = evidenceFor('抢卡的操作流程是什么');
  assert.deepEqual(ids(hits), ['modes']);
  const [evidence] = hits;
  const stages = [
    /首次准备.*Windows.*macOS/u, /AutoDL 账户.*打开登录.*检查登录状态.*会话可用/u,
    /资源监测.*新建实例.*同步 AutoDL 型号.*同步官方镜像.*同步我的镜像.*搜索版本/u,
    /迁移克隆.*同步实例列表.*选择源实例.*地区随源锁定/u, /监测时长.*费用预估.*预计运行时长.*连接并查询余额/u,
    /启动自动创建并开机.*启动自动克隆并开机.*先等卡.*核验通过.*才在官网提交.*只提交一次/u,
    /只通知，停在提交之前.*开始真实库存监测.*不会创建、克隆或开机/u,
    /任务队列.*详情与日志.*消息中心.*结果不明只核对原任务.*不能再次提交/u,
    /目标 GPU 实例运行后任务就完成，不等数据盘复制结束，也不用人工核验/u, /容器实例.*保存数据.*关机.*释放/u,
  ];
  assert.equal(evidence.steps.length, stages.length);
  for (const [i, pattern] of stages.entries()) assert.match(evidence.steps[i], pattern);
  assert.doesNotMatch(JSON.stringify(evidence), /抢卡/u);
  assert.match(evidenceFor('怎么克隆实例？')[0].steps.join(' '), /目标 GPU 实例运行后任务就完成，不等数据盘复制结束，也不用人工核验/u);
  assert.match(evidenceFor('自动等卡怎么设置成只通知？')[0].text, /不提交、租卡或开机/u);
});

test('问按钮时，模型收到页面、区块、控件原名以及何时可用和作用', () => {
  const cases = [
    ['克隆源实例从哪选', /资源监测.*建立监测任务.*迁移克隆.*选择源实例/u, /同步实例列表.*已关机.*地区锁定/u],
    ['自动新建找不到开机按钮', /资源监测.*建立监测任务.*新建实例.*启动自动创建并开机/u, /发现空卡后.*自动创建并开机.*表单底部.*启动监测/u],
    ['迁移克隆启动按钮在哪里', /资源监测.*建立监测任务.*迁移克隆.*启动自动克隆并开机/u, /发现空卡后.*自动克隆并开机.*表单底部.*不会立刻开机/u],
    ['在 AutoDL 官网已经登录，回来怎么检查登录状态？', /顶部工具栏.*AutoDL 账户.*连接 AutoDL.*检查登录状态/u, /完成官网登录.*按钮不可用.*会话可用/u],
    ['截图发不出去在哪里换模型', /AI 客服.*配置 DeepSeek.*模型 ID/u, /保存设置.*共用.*截图/u],
    ['我要怎么删截图', /AI 客服.*客服对话.*待发送截图.*移除/u, /等待回复.*只移除这张待发送图.*不撤回/u],
    ['暂停任务会关机吗', /任务队列.*原任务卡片.*暂停/u, /活动任务.*只暂停候机室的检查.*不是云端关机/u],
    ['哪里查看任务日志', /任务队列.*详情与日志.*运行日志/u, /点击「详情与日志」.*最新记录在上/u],
    ['本地任务已提交，没看到新实例，还能重试吗', /任务队列.*详情与日志.*重新核对实例列表/u, /仅已点击或平台已受理.*至少等两分钟.*不再次提交/u],
  ];
  for (const [question, path, note] of cases) {
    const routes = evidenceFor(question).flatMap(entry => entry.navigation ?? []);
    assert.ok(routes.some(route => path.test(route.path) && note.test(route.note)), question);
  }
  const cloneEvidence = evidenceFor('迁移克隆启动按钮在哪里');
  assert.equal(cloneEvidence[0].id, 'clone-start');
  assert.ok(cloneEvidence.every(entry => !entry.steps && !entry.navigation?.some(route => /启动自动创建并开机/u.test(route.path))));
  assert.ok(evidenceFor('新建实例和迁移克隆的启动按钮分别在哪里？').some(entry => entry.id === 'create'));
  assert.ok(evidenceFor('新建实例和迁移克隆的启动按钮分别在哪里？').some(entry => entry.id === 'clone-start'));
  assert.deepEqual(evidenceFor('GitHub 检查登录状态在哪'), []);
});

test('页面总览和故障资料区分账户区块、事件、提交状态与镜像身份', () => {
  const [account] = evidenceFor('账户窗口有哪些按钮');
  assert.ok(account.navigation.some(route => /连接 AutoDL.*检查登录状态/u.test(route.path)));
  assert.ok(account.navigation.some(route => /AutoDL 实例.*同步实例/u.test(route.path)));
  assert.ok(account.navigation.some(route => /账户余额.*连接并查询余额/u.test(route.path)));
  const [message] = evidenceFor('消息中心为啥没重试按钮');
  assert.match(message.text, /只看事件通知和投递情况.*没有重试或恢复任务的按钮.*原任务核对/u);
  assert.ok(message.navigation.some(route => /任务队列.*详情与日志/u.test(route.path)));
  assert.match(evidenceFor('本地任务已提交，没看到新实例，还能重试吗')[0].text, /本地入队不等于已经点过官网.*只读核对.*不能视为未创建.*不要.*再次点击/u);
  assert.match(evidenceFor('社区镜像有两个同名的怎么选？')[0].text, /完整名称只匹配一个结果.*同一版本及 CUDA.*不要任选一条/u);
});

test('多型号的模型资料给出入口、合用条件和单次完成规则', () => {
  const [creation] = evidenceFor('A100 80GB 和 H100 80GB 能同时监测吗？');
  assert.equal(creation.id, 'scan-regions');
  assert.match(creation.text, /含第一个最多 20 个不同的精确型号/u);
  assert.match(creation.text, /新建可多选「监测地区」.*一个所选地区的一个所选型号满足同一套卡数、镜像或源环境、费用条件/u);
  assert.match(creation.text, /同一任务只完成一次，不会为每个组合各开一台，也不会去找未选的型号或地区/u);
  assert.match(creation.steps.join(' '), /明确没有某个型号时，只跳过该地区与型号的组合.*读不到菜单不等于没有该型号/u);
  assert.ok(creation.navigation.some(({ path, note }) => /资源监测.*建立监测任务.*添加候选型号/u.test(path)
    && /在第一个 GPU 型号下方.*最多 20 个/u.test(note)));
  const [clone] = evidenceFor('迁移克隆可以同时选两个目标型号吗？');
  assert.match(clone.text, /克隆可选多个目标型号，但地区始终锁定源实例所在地区/u);
  assert.match(clone.text, /核验目标实例运行后完成，克隆选了复制数据盘也是目标 GPU 实例运行就完成，不等数据盘复制结束/u);
  const [notify] = evidenceFor('只通知时选了两个型号，每个型号都会各发一次吗？');
  assert.match(notify.text, /只通知在首次核验命中后结束，只产生一次找到资源的事件，不创建实例/u);
  assert.deepEqual(evidenceFor('RTX 4090 和 RTX 5090 哪个性能更好？'), []);
});

test('专区模型资料区分 V100、A800 的 CUDA 和摩尔线程的官方 MUSA', () => {
  for (const [zone, other] of [['V100', 'A800'], ['A800', 'V100']]) {
    const [evidence] = evidenceFor(zone + ' 专区在哪选？');
    const routes = evidence.navigation;
    assert.ok(routes.some(({ path, note }) => path.includes('新建实例」 → 「监测地区」 → 「' + zone + '专区」')
      && /同步 AutoDL 型号.*CUDA/u.test(note)), zone);
    assert.ok(routes.every(({ path }) => !path.includes(other + '专区') && !/MUSA|摩尔线程/u.test(path)), zone);
  }
  const [all] = evidenceFor('这三个 GPU 专区分别在哪选？');
  for (const label of ['V100专区', 'A800专区', '摩尔线程专区']) {
    assert.ok(all.navigation.some(({ path }) => path.endsWith('「' + label + '」')), label);
  }
  const [musa] = evidenceFor('MUSA 驱动版本怎么确认？');
  assert.match(musa.text, /摩尔线程专区须单独选，不能和其他地区混选，也不支持克隆、我的镜像或社区镜像/u);
  const steps = musa.steps.join(' ');
  assert.match(steps, /单选「摩尔线程专区」.*GPU 数量.*同步官方镜像.*「MUSA 版本」/u);
  assert.match(steps, /首次同步需要符合所选型号和卡数、驱动可核实的可选主机.*驱动来自 AutoDL 创建页的主机信息，不是本机驱动/u);
  assert.match(steps, /当前程序仅放行宿主驱动 2\.7\.0 配镜像 MUSA 3\.1\.0，或驱动 5\.2\.0-server 配 MUSA 5\.2\.0。这不是 AutoDL 的完整兼容表/u);
  assert.match(steps, /驱动未知、不匹配或镜像身份无法核实，不替换镜像，也不提交/u);
  assert.ok(musa.navigation.some(({ path, note }) => /官方基础镜像.*「MUSA 版本」$/u.test(path) && note.includes('补读MUSA 版本')));
});

test('只问摩尔线程时不附不可用的入口，同时保留普通 CUDA 与明确错误码的指路', () => {
  for (const question of ['摩尔线程专区怎么选社区镜像？', '摩尔线程怎么同步我的镜像？', '摩尔线程专区为什么不能克隆源实例？']) {
    assert.deepEqual(ids(evidenceFor(question)), ['image-specialty-regions'], question);
  }
  const allRoutes = hits => hits.flatMap(({ navigation }) => navigation ?? []);
  const musa = evidenceFor('摩尔线程专区的 CUDA 版本在哪？');
  assert.equal(musa[0].id, 'image-specialty-regions');
  assert.ok(allRoutes(musa).every(({ path }) => !path.endsWith('「CUDA 版本」')));
  const cuda = evidenceFor('CUDA 版本在哪？');
  assert.ok(allRoutes(cuda).some(({ path }) => path.endsWith('「CUDA 版本」')));
  assert.ok(!ids(cuda).includes('image-specialty-regions'));
  const mixed = evidenceFor('摩尔线程专区和 V100 专区分别能用社区镜像吗？');
  assert.equal(mixed[0].id, 'image-specialty-regions');
  assert.match(mixed.find(entry => entry.id === 'image-community').text, /用于 CUDA 地区新建，不适用于摩尔线程专区/u);
  const code = evidenceFor('IMAGE_PREFIX 在摩尔线程同步时出现');
  assert.equal(code[0].id, 'image-official');
  assert.ok(code[0].codes.includes('IMAGE_PREFIX'));
  assert.ok(allRoutes(code).some(({ path }) => path.endsWith('「MUSA 版本」')));
});

test('多候选的模型资料区分点击前缺货、点击后对账和克隆的数据盘核验', () => {
  const [stock] = evidenceFor('开机前没有库存了，会继续检查其他候选型号吗？');
  assert.equal(stock.id, 'stock');
  assert.match(stock.text, /点击前确认候选已被占用就跳过并继续监测，只在原任务选定的型号与地区范围内继续找/u);
  assert.match(stock.text, /平台明确拒绝、表单恢复且两次完整列表核对都无新增/u);
  const [afterClick] = evidenceFor('点开机后结果不明，可以换候选型号重试吗？');
  assert.equal(afterClick.id, 'submission');
  assert.match(afterClick.text, /保留提交记录并继续只读核对.*实际提交的型号、地区、主机和卡数对账，不能换候选重试/u);
  assert.match(afterClick.text, /实例列表暂空或没有匹配项，不能视为未创建/u);
  const [disk] = evidenceFor('克隆已开机，数据盘复制完成了吗？');
  assert.equal(disk.id, 'clone-disk');
  assert.match(disk.text, /目标 GPU 实例运行后任务就完成，不等数据盘复制结束，也不用人工核验.*「正在拷贝数据盘」消失表示复制已结束/u);
});

test('客服区分相同错误码的实例列表和私有镜像页面', () => {
  assert.deepEqual(ids(retrieveSupportKnowledge('LIST_LOADING')), ['instances-sync', 'image-personal-loading']);
  const postClick = retrieveSupportKnowledge('点击后核对实例列表，错误码 list_loading');
  assert.equal(postClick[0].id, 'instances-sync');
  assert.match(postClick[0].text, /点击后遇到仍保留记录，只读核对原任务/);
  const images = retrieveSupportKnowledge('同步我的镜像时 LIST_LOADING', [], { hasImage: true });
  assert.equal(images[0].id, 'image-personal-loading');
  assert.match(images[0].text, /不等于账号里没有镜像/);
  assert.ok(!ids(images).includes('stock'), '报码已识别，不注入通用截图兜底');
});

test('客服短追问参考近期相关问题，完全不同的话题不带入历史检索结果', () => {
  const recent = ['怎么刷新单价？', '创建并开机之后提交结果不明', '好'];
  assert.equal(retrieveSupportKnowledge('那能重试吗？', recent)[0]?.id, 'submission');
  assert.equal(retrieveSupportKnowledge('下一步呢？', recent)[0]?.id, 'submission');
  assert.equal(retrieveSupportKnowledge('这样还会扣费吗？', recent)[0]?.id, 'submission');
  assert.equal(retrieveSupportKnowledge('那去哪配置 DeepSeek Key？', recent)[0]?.id, 'deepseek');
  assert.deepEqual(ids(retrieveSupportKnowledge('瑞士的首都是哪里？', recent)), []);
  assert.deepEqual(ids(retrieveSupportKnowledge('我是新手，CS2 怎么安装？', recent)), []);
  assert.deepEqual(ids(retrieveSupportKnowledge('那能重试吗？', ['提交结果不明', '好', '好', '好'])), []);
});

test('截图缺少文字错误码时补查常见错误，有明确错误码时继续走定向检索', () => {
  const screenshot = { hasImage: true };
  const generic = retrieveSupportKnowledge('请帮我看这张截图。', [], screenshot);
  for (const id of ['subaccount', 'stock', 'submission', 'clone-conflict']) assert.ok(ids(generic).includes(id));
  assert.ok(generic.every(entry => entry.codes?.length));
  const hinted = retrieveSupportKnowledge('我的镜像怎么设置？', [], screenshot);
  assert.equal(hinted[0].id, 'images');
  assert.equal(new Set(ids(hinted)).size, hinted.length);
  assert.deepEqual(ids(retrieveSupportKnowledge('SUBMIT_DISABLED', [], screenshot)), ['submit-disabled']);
  assert.equal(reviewSupportReply({ answer: '合成回复', references: ids(generic) }, generic, value => value).citations.length, 3);
});

test('实际模型请求只附命中资料，文字与多图分别限制条数和资料长度', () => {
  const question = '我是新手，完整走一遍自动新建和克隆：同步单价、社区镜像同名、手动绑定及通知怎么看？';
  for (const images of [[], ['synthetic-image-1', 'synthetic-image-2']]) {
    const hits = retrieveSupportKnowledge(question, [], { hasImage: images.length > 0 });
    const [system, user] = supportMessages({ question, history: [], images }, hits);
    const json = system.content.split('\n').at(-1).slice('本次检索资料：'.length);
    const evidence = JSON.parse(json);
    assert.deepEqual(ids(evidence), ids(hits));
    assert.equal(evidence.length, images.length > 0 ? 7 : 3);
    assert.equal(new Set(ids(evidence)).size, evidence.length);
    assert.ok(json.length <= 3600);
    assert.ok(evidence.every(entry => !('terms' in entry) && !('cues' in entry) && !('file' in entry)));
    assert.ok(!ids(evidence).includes('install-macos'));
    assert.match(system.content, /点击后只有平台明确拒绝、表单恢复且两次完整列表核对无新增/);
    if (images.length) assert.deepEqual(user.content.slice(1).map(part => part.image_url.url), images);
  }
});

test('客服库条目 ID 唯一，每个已知错误码都能按原文查回', () => {
  const codes = new Set(SUPPORT_KNOWLEDGE.flatMap(entry => entry.codes ?? []));
  assert.equal(new Set(ids(SUPPORT_KNOWLEDGE)).size, SUPPORT_KNOWLEDGE.length);
  for (const code of codes) assert.ok(retrieveSupportKnowledge(code)[0]?.codes.includes(code), code);
});

test('源码中以字面量抛出的项目错误都有对应客服条目', () => {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const known = new Set(SUPPORT_KNOWLEDGE.flatMap(entry => entry.codes ?? []));
  const sourceCodes = new Set();
  const missing = [];
  for (const name of readdirSync(root, { recursive: true }).filter(name => name.endsWith('.mjs'))) {
    const source = readFileSync(path.join(root, name), 'utf8');
    // 只检查本项目显式写出的错误码；运行环境和外部服务错误另有条目。
    for (const [, , code] of source.matchAll(/\b(?:fail|new\s+AppError)\(\s*(['"`])([A-Z][A-Z0-9_]*)\1/g)) {
      sourceCodes.add(code);
      if (!known.has(code)) missing.push(`${name}: ${code}`);
    }
  }
  assert.ok(sourceCodes.size > 0, '必须读取到项目源码错误码');
  assert.deepEqual([...new Set(missing)].sort(), [], '请为新错误码补充客服知识条目');
});

test('客服历史知识说明保存范围、追问边界和实际删除入口', () => {
  const [history] = evidenceFor('AI 客服的历史记录在哪？');
  assert.equal(history.id, 'support-context');
  assert.match(history.text, /最多 20 段、每段最近 20 轮.*不存原图、草稿或 Key/u);
  assert.match(history.text, /打开历史不会调用模型.*当前对话最近三轮文字.*删除只影响本地/u);
  assert.ok(history.navigation.some(({ path }) => path === '导航「AI 客服」 → 对话上方 → 「历史记录」'));
  const [deletion] = evidenceFor('怎么删除客服历史记录？');
  assert.ok(deletion.navigation.some(({ path, note }) => path.endsWith('「历史记录」弹窗 → 「删除」') && note.includes('不撤回')));
});

test('客服能指路到反馈入口，说明公开提交和资料边界', () => {
  const [feedback] = evidenceFor('候机室的反馈问题按钮在哪？');
  assert.equal(feedback.id, 'support-report');
  assert.match(feedback.text, /无需配置 DeepSeek Key.*不用先问 AI/u);
  assert.match(feedback.text, /「报错反馈」或「功能建议」.*由用户自行填写和提交/u);
  assert.match(feedback.text, /公开可见，不是私密工单.*不自动附带聊天、日志、截图或账号信息/u);
  assert.ok(feedback.navigation.some(({ path }) => path === '导航「AI 客服」 → 对话上方 → 「反馈问题」'));
  const [external] = evidenceFor('「前往 GitHub 反馈」按钮在哪里？');
  assert.equal(external.id, 'support-report');
  assert.ok(external.navigation.some(({ path, note }) => path.endsWith('「反馈问题」弹窗 → 「前往 GitHub 反馈」')
    && note.includes('不代提交')));
  const [overview] = evidenceFor('AI 客服页面有哪些按钮？');
  assert.equal(overview.id, 'support-controls');
  assert.ok(overview.navigation.some(({ path }) => path.endsWith('「反馈问题」')));
});

test('客服引用只接受本次检索的条目，公开指南标题与锚点对应', () => {
  const headings = new Map();
  for (const entry of SUPPORT_KNOWLEDGE) {
    if (!headings.has(entry.file)) {
      const text = readFileSync(new URL('../' + entry.file, import.meta.url), 'utf8');
      headings.set(entry.file, new Set([...text.matchAll(/^#{1,6} +(.+?)\s*$/gm)].map(([, title]) => title.toLowerCase()
        .replace(/[^\p{L}\p{N}_\- ]/gu, '').replaceAll(' ', '-'))));
    }
    assert.ok(headings.get(entry.file).has(entry.anchor), entry.id + ' ' + entry.anchor);
  }
  const result = reviewSupportReply({ answer: '去任务队列查原任务。', references: ['queue', 'queue', 'login', 'https://arbitrary.example.test'] },
    retrieveSupportKnowledge('任务队列'), value => value);
  assert.equal(result.citations.length, 1);
  assert.match(result.citations[0].url, /^https:\/\/github\.com\/cc2025cheng\/Stop-Manually-Refreshing-AutoDL-GPU\/blob\/main\/docs\/USER_GUIDE\.md#/);
  assert.equal(decodeURIComponent(new URL(result.citations[0].url).hash), '#任务队列与运行日志');
  assert.deepEqual(reviewSupportReply({ answer: '回复', references: ['queue'] }, [], value => value).citations, []);
});
