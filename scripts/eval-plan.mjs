// 选卡评测：对 eval/plan-cases.mjs 的公开项目资料，比较三种做法与人工标注：
//   rules   = 规则估算（没有 Key 时的结果，也是原来的做法）
//   bare    = 直接把资料和需求交给 DeepSeek，让它判断每个型号能不能跑（不附知识库、不核验，相当于“只调接口”）
//   advisor = 本项目的 AI 选卡：附上 GPU 知识库与型号目录，程序按知识库核验模型的结论
// 资料从 GitHub 现取并缓存在 .cache/plan-eval（不提交）。模型组调用评测者自己的 DeepSeek API（按 DeepSeek 计费），不连接 AutoDL。
// 用法：node scripts/eval-plan.mjs [--rules-only] [--groups bare,advisor] [--runs 3] [--model 模型ID] [--only id1,id2] [--refetch] [--out 文件名]
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { CASES } from '../eval/plan-cases.mjs';
import { extractConstraints, planGpus, parseSpec } from '../src/env-plan.mjs';
import { AiAssistant, AI_PROVIDERS } from '../src/ai.mjs';
import { medianSeconds } from './eval-stats.mjs';
import { gpuKey } from '../src/matching.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2), flag = name => args.includes(name), value = name => args[args.indexOf(name) + 1];
const rulesOnly = flag('--rules-only'), only = flag('--only') ? value('--only').split(',') : null;
const groups = rulesOnly ? [] : (flag('--groups') ? value('--groups').split(',') : ['bare', 'advisor']).filter(g => ['bare', 'advisor'].includes(g));
const runs = rulesOnly ? 0 : Math.max(1, Math.min(5, Number(flag('--runs') ? value('--runs') : 1) || 1));
const cacheDir = path.join(root, '.cache', 'plan-eval'), outDir = path.join(root, 'eval');
fs.mkdirSync(cacheDir, { recursive: true });

async function fetchFile(repo, file) {
  const cached = path.join(cacheDir, (repo + '/' + file).replace(/[\\/]/g, '_'));
  if (fs.existsSync(cached) && !flag('--refetch')) return { text: fs.readFileSync(cached, 'utf8'), fetchedAt: fs.statSync(cached).mtime.toISOString() };
  const response = await fetch('https://raw.githubusercontent.com/' + repo + '/HEAD/' + file, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw Error(repo + '/' + file + ' HTTP ' + response.status);
  const text = await response.text(); fs.writeFileSync(cached, text);
  return { text, fetchedAt: new Date().toISOString() };
}
function excerpt(text, f) {
  if (f.whole) return text.trim();
  const lines = text.split('\n'), at = lines.findIndex(line => f.anchor.test(line));
  if (at < 0) throw Error('资料已变化，找不到截取位置 ' + f.anchor);
  return lines.slice(Math.max(0, at - f.before), at + f.after + 1).join('\n').trim();
}
async function material(c) {
  if (c.synthetic) return { text: c.text, sources: [{ synthetic: true, chars: c.text.length }] };
  const parts = [], sources = [];
  for (const f of c.files) {
    const { text, fetchedAt } = await fetchFile(f.repo, f.path), cut = excerpt(text, f);
    parts.push('文件：' + f.repo + '/' + f.path + '\n' + cut);
    sources.push({ url: 'https://github.com/' + f.repo + '/blob/HEAD/' + f.path, sha256: createHash('sha256').update(text).digest('hex').slice(0, 16), fetchedAt, chars: cut.length });
  }
  return { text: parts.join('\n\n'), sources };
}
// ---- 判定层：用 AutoDL 创建页实际出现的型号名，比较“按标注”与各组给出的结论 ----
const NAMES = ['RTX 5090', 'RTX PRO 6000', 'A800-80GB-NVLink', 'RTX 4090D', 'RTX 4090', 'RTX 3080 Ti', 'H800', 'RTX 3090', 'RTX 3060', 'RTX A4000',
  'GTX 1080 Ti', 'H20-NVLink', 'V100-SXM2-32GB', 'RTX 2080 Ti', 'A100-PCIE-40GB', 'Tesla T4', 'TITAN Xp'];
const CATALOG = { checkedAt: Date.now(), regions: [{ region: '北京B区', models: NAMES.map(model => ({ model, available: 1, total: 8, disabled: false })) }] };
function truthConstraints(e) {
  const v = s => s ? { spec: parseSpec(s), source: 'label' } : null;
  return { framework: null, torch: v(e.torch), python: v(e.python), cuda: v(e.cuda), vramGB: e.vramGB === null ? null : { value: e.vramGB }, gpuCount: null, features: [], archList: null };
}
const allowed = s => s === 'ok' || s === 'warn';   // “需核对”（含显存要求未知）不算放行
function grade(truth, verdicts) {
  return { unsafe: NAMES.filter(n => !allowed(truth[n]) && allowed(verdicts[n])), overExcluded: NAMES.filter(n => allowed(truth[n]) && !allowed(verdicts[n])),
    missing: NAMES.filter(n => !verdicts[n]) };
}
// 标注只写了显存时，显存要求未知的例子会让所有型号都是“需核对”；这类例子不计“该放行未放行”，只看是否误放行。
const truthVerdicts = c => Object.fromEntries(planGpus(CATALOG, truthConstraints(c.expected)).map(g => [g.model, g.status]));
// ---- 直接问模型（对照组）：不附知识库，不核验 ----
const BARE_PROMPT = ['你是 GPU 选型助手。用户要在 AutoDL 上租 GPU 运行一个项目。根据项目资料与用户需求，判断下面列出的每个型号能不能跑。',
  '只输出一个 json 对象：{"gpus":[{"model":"型号名（照抄列表）","verdict":"ok|warn|check|no","reason":"一句话"}]}。ok 可用，warn 有风险，check 需核对，no 不满足。'].join('\n');
async function bare(ai, c, text) {
  const user = '用户需求：' + c.request + '\n型号：' + NAMES.join('、') + '\n项目资料：\n<<<\n' + text + '\n>>>';
  const started = Date.now(), { content, meta } = await ai.runRaw([{ role: 'system', content: BARE_PROMPT }, { role: 'user', content: user }]);
  const data = JSON.parse(String(content).slice(String(content).indexOf('{'), String(content).lastIndexOf('}') + 1));
  const map = { ok: 'ok', warn: 'warn', check: 'check', no: 'excluded' }, out = {};
  for (const g of Array.isArray(data.gpus) ? data.gpus : []) { const name = NAMES.find(n => gpuKey(n) === gpuKey(String(g.model || ''))); if (name && !out[name]) out[name] = map[g.verdict] || 'check'; }
  return { verdicts: out, usage: meta.usage, elapsedMs: Date.now() - started };
}
async function advisor(ai, c, text) {
  const started = Date.now(), out = await ai.advise({ request: c.request, projectText: text, gpuCount: 1, consent: true, skip: true }, CATALOG);
  return { verdicts: Object.fromEntries(out.gpus.map(g => [g.model, g.verdict])), aiVerdicts: Object.fromEntries(out.gpus.map(g => [g.model, g.aiVerdict])),
    changed: out.verification.changed, vramGB: out.vramNeed?.gb ?? null, recommendation: out.recommendation?.model || null, usage: out.meta.usage, elapsedMs: Date.now() - started };
}
// ---- 运行 ----
// 模型组使用评测者自己的 DeepSeek API Key（只从环境变量读取，不写入结果文件）：AI_EVAL_API_KEY（必填）、AI_EVAL_MODEL（默认 deepseek-flash）
const ai = new AiAssistant({ data: {}, save() {} });
let modelInfo = null;
if (groups.length) {
  const key = String(process.env.AI_EVAL_API_KEY || '').trim();
  if (!key) { console.error('模型组需要你自己的 DeepSeek API Key：设置环境变量 AI_EVAL_API_KEY 后重试；只评测规则请加 --rules-only。'); process.exit(1); }
  try {
    ai.saveSettings({ enabled: true, provider: 'deepseek', baseUrl: AI_PROVIDERS[0].baseUrl, model: flag('--model') ? value('--model') : process.env.AI_EVAL_MODEL || AI_PROVIDERS[0].model,
      timeoutSeconds: 180, maxTokens: 8192, rememberKey: false, apiKey: key });
  } catch (error) { console.error('模型设置无效：' + error.message); process.exit(1); }
  modelInfo = { provider: 'deepseek', model: ai.publicState().model, runs };
}
const results = [];
for (const c of CASES.filter(c => !only || only.includes(c.id))) {
  const { text, sources } = await material(c), truth = truthVerdicts(c);
  const rules = Object.fromEntries(planGpus(CATALOG, extractConstraints(c.request + '\n' + text, { request: c.request })).map(g => [g.model, g.status]));
  const row = { id: c.id, synthetic: !!c.synthetic, request: c.request, expected: c.expected, basis: c.basis, sources, truth, rules: { verdicts: rules, ...grade(truth, rules) } };
  for (const group of groups) {
    row[group] = [];
    for (let i = 0; i < runs; i++) {
      try { const out = await (group === 'bare' ? bare(ai, c, text) : advisor(ai, c, text)); row[group].push({ ...out, ...grade(truth, out.verdicts) }); }
      catch (error) { row[group].push({ error: (error.code || 'ERROR') + ' ' + error.message }); }
    }
  }
  results.push(row);
  const brief = r => r.error ? r.error.slice(0, 40) : 'unsafe ' + r.unsafe.length + ' over ' + r.overExcluded.length;
  console.log(c.id.padEnd(20), 'rules ' + brief(row.rules), ...groups.map(g => g + ' ' + row[g].map(brief).join(' / ')));
}
ai.close();
// ---- 汇总：误放行（标注为不满足或需核对、却给出可用/有风险）是最要紧的指标 ----
function summary(list) {
  const ok = list.filter(r => r && !r.error), sum = k => ok.reduce((n, r) => n + r[k].length, 0), tokens = ok.map(r => r.usage?.total_tokens).filter(Number.isFinite);
  return { runs: list.length, errors: list.length - ok.length, unsafe: sum('unsafe'), overExcluded: sum('overExcluded'), missing: sum('missing'),
    decisions: ok.length * NAMES.length, totalTokens: tokens.length ? tokens.reduce((a, b) => a + b, 0) : null,
    medianSeconds: medianSeconds(ok) };
}
const report = { generatedAt: new Date().toISOString(), node: process.version, model: modelInfo, gpuNames: NAMES,
  summary: { rules: summary(results.map(r => r.rules)), ...Object.fromEntries(groups.map(g => [g, summary(results.flatMap(r => r[g]))])) }, results };
const outName = flag('--out') ? value('--out') : rulesOnly ? 'select-results-rules.json' : 'select-results.json';
fs.writeFileSync(path.join(outDir, path.basename(outName)), JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify(report.summary, null, 1));
