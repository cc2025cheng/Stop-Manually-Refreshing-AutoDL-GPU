// 规则估算（没有 API Key 时的参考结果）：从项目资料读出常见写法的约束，与已同步的 AutoDL 型号目录求交集。
// 不联网、不调用模型、不操作页面。有 Key 时由 gpu-advisor.mjs 让模型判断；本文件的版本比较、镜像选择与检查命令两边共用。
// GPU 规格按公开规格整理；名称识别不出或同名有多种显存版本时标为“需核对”，不猜。
import { fail } from './errors.mjs';
import { parseGpuCount } from './config.mjs';
import { gpuSpec, ARCH_NEEDS, FEATURE_NEEDS, FINETUNE_TABLE } from './gpu-knowledge.mjs';
export const PLAN_TEXT_LIMIT = 24000;
export function normalizePlanInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('PLAN_INPUT', '规划输入必须是对象');
  const field = (value, limit, label) => { if (value !== undefined && (typeof value !== 'string' || value.length > limit)) fail('PLAN_INPUT', label + '格式无效或超过 ' + limit + ' 字符'); return (value || '').trim(); };
  const request = field(input.request, 1200, '需求说明'), projectText = field(input.projectText, PLAN_TEXT_LIMIT, '项目资料');
  if (!request && !projectText) fail('PLAN_INPUT', '请粘贴项目资料（README、requirements.txt、environment.yml 或报错）');
  const gpuCount = parseGpuCount(input.gpuCount);
  if (gpuCount === null) fail('PLAN_INPUT', 'GPU 数量必须是 AutoDL 支持的 1–8、10 或 12 张');
  return { request, projectText, gpuCount };
}

// ---- 版本条件，如 ">=1.12,<2.2"、"==2.1.0"、"~=3.10"；"==2.1" 视为 2.1.x ----
const nums = v => String(v).split('.').map(n => Number.parseInt(n, 10) || 0);
export function compareVersions(a, b) {
  const x = nums(a), y = nums(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1;
  return 0;
}
const COMPARATOR = /^(==|>=|<=|~=|!=|>|<)(\d+(?:\.\d+){0,3})$/;
export function normalizeSpecText(raw) {
  return String(raw ?? '').replace(/≥/g, '>=').replace(/≤/g, '<=').replace(/\s+/g, '').replace(/\+[\w.]+/g, '').replace(/\.\*/g, '').replace(/,+$/, '').replace(/(^|,)=(?!=)/g, '$1==');
}
export function parseSpec(text) {
  const spec = [];
  for (const part of String(text || '').split(',').filter(Boolean)) { const m = part.match(COMPARATOR); if (!m) return null; spec.push([m[1], m[2]]); }
  return spec.length ? spec : null;
}
export const formatSpec = spec => (spec || []).map(([op, v]) => op + v).join(', ');
const prefixMatch = (version, pin) => { const v = nums(version); return nums(pin).every((n, i) => (v[i] || 0) === n); };
// ==2.1.0 的上界是 2.1.1（不含）；==2.1 的上界是 2.2（不含）
const nextPin = v => { const t = nums(v); t[t.length - 1]++; return t.join('.'); };
// ~=X.Y 允许 >=X.Y 且 <X+1；~=X.Y.Z 允许 >=X.Y.Z 且 <X.(Y+1)
const compatibleUpper = v => { const t = nums(v); if (t.length < 2) return String(t[0] + 1); const head = t.slice(0, -1); head[head.length - 1]++; return head.join('.'); };
function holds(version, [op, target]) {
  const c = compareVersions(version, target);
  if (op === '==') return prefixMatch(version, target);
  if (op === '!=') return !prefixMatch(version, target);
  if (op === '>=') return c >= 0;
  if (op === '>') return c > 0;
  if (op === '<=') return c <= 0;
  if (op === '<') return c < 0;
  return c >= 0 && compareVersions(version, compatibleUpper(target)) < 0;
}
export const satisfies = (version, spec) => !spec || spec.every(item => holds(version, item));
// 条件允许的版本上界 [版本, 是否包含]；没有上界时为 null。
function upperBound(spec) {
  let best = null;
  const take = (v, inclusive) => { const c = best ? compareVersions(v, best[0]) : -1; if (c < 0 || (c === 0 && !inclusive)) best = [v, inclusive]; };
  for (const [op, v] of spec || []) {
    if (op === '<') take(v, false); else if (op === '<=') take(v, true);
    else if (op === '==') take(nextPin(v), false); else if (op === '~=') take(compatibleUpper(v), false);
  }
  return best;
}
const lowerBound = spec => (spec || []).filter(([op]) => ['>=', '>', '==', '~='].includes(op)).map(([, v]) => v).sort(compareVersions).pop() || null;
// 条件是否排除了所有不低于 version 的版本（例如 torch==2.1.0 排除了 2.7 及以上）。
export function excludesFrom(spec, version) {
  const up = upperBound(spec);
  return !!up && (compareVersions(up[0], version) < 0 || (compareVersions(up[0], version) === 0 && !up[1]));
}
export const requiresAtLeast = (spec, version) => { const low = lowerBound(spec); return !!low && compareVersions(low, version) >= 0; };
export function unsatisfiable(spec) {
  const low = lowerBound(spec), up = upperBound(spec), pins = (spec || []).filter(([op]) => op === '==').map(([, v]) => v);
  if (low && up && (compareVersions(low, up[0]) > 0 || (compareVersions(low, up[0]) === 0 && !up[1]))) return true;
  return pins.some(a => pins.some(b => !prefixMatch(a, b) && !prefixMatch(b, a)));
}
// ---- GPU 规格与各架构要求：来自 GPU 知识库（gpu-knowledge.mjs），AI 选卡与本文件的规则共用一份，每条有出处 ----
export { gpuSpec };
// ---- 规则提取：只认明确写法；读不准的留给模型或人工 ----
const lineAt = (text, index) => {
  const start = text.lastIndexOf('\n', index - 1) + 1, end = text.indexOf('\n', index);
  return text.slice(start, end < 0 ? text.length : end).trim().slice(0, 240);
};
function hits(text, rules) {
  const out = [];
  for (const [pattern, map] of rules) for (const m of text.matchAll(pattern)) {
    const value = map(m);
    if (value !== null && value !== undefined) out.push({ value, evidence: lineAt(text, m.index) });
  }
  return out;
}
const cudaTag = d => d.length === 3 ? d.slice(0, 2) + '.' + d[2] : d[0] + '.' + d[1];
const OP = '[<>=!~≥≤]=?\\s*\\d+(?:\\.\\d+){0,3}(?:\\.\\*)?';
const SPEC = '(' + OP + '(?:\\s*,\\s*' + OP + ')*)';
const QUAL = '\\s{0,8}(?:及以上|以上|或更高|或以上|\\+(?!cu)|\\s{1,8}(?:or|and)\\s{1,8}(?:higher|later|above|newer))';
const LEAD = '(?:^|[\\s"\'\\[(,`])';
const TORCH_RULES = [
  [new RegExp(LEAD + '(?:torch|pytorch)\\s*' + SPEC, 'gim'), m => m[1]],
  [/\btorch\s+(\d+\.\d+(?:\.\d+)?)\+cu\d{2,3}/gi, m => '==' + m[1]],
  [/^[ \t]*torch[ \t]+(\d+\.\d+(?:\.\d+)?)[ \t]*$/gim, m => '==' + m[1]],
  [new RegExp('\\b(?:PyTorch|torch)\\s{0,8}(?:版本)?\\s{0,8}(\\d+\\.\\d+(?:\\.\\d+)?)' + QUAL, 'gi'), m => '>=' + m[1]],
];
const PY_RULES = [
  [new RegExp(LEAD + 'python\\s*' + SPEC, 'gim'), m => m[1]],
  [new RegExp('(?:python_requires|requires-python)\\s*=\\s*["\']\\s*' + SPEC, 'gi'), m => m[1]],
  [new RegExp('\\bPython\\s{0,8}(?:版本)?\\s{0,8}(3\\.\\d{1,2})' + QUAL, 'gi'), m => '>=' + m[1]],
  [/\bPython\s*(3\.\d{1,2})\s*[-–~至到]\s*(3\.\d{1,2})\b/gi, m => '>=' + m[1] + ',<' + nextPin(m[2])],
];
const CUDA_RULES = [
  [/\+cu(\d{2,3})\b/gi, m => '==' + cudaTag(m[1])],
  [/download\.pytorch\.org\/whl\/cu(\d{2,3})\b/gi, m => '==' + cudaTag(m[1])],
  [new RegExp('(?:pytorch-cuda|cudatoolkit|cuda-toolkit|cuda-version)\\s*' + SPEC, 'gi'), m => m[1]],
  [/nvidia\/cuda:(\d{1,2}\.\d)(?:\.\d+)?/gi, m => '==' + m[1]],
  [new RegExp('\\bCUDA\\s{0,8}(?:版本)?\\s{0,8}(1\\d\\.\\d)' + QUAL, 'gi'), m => '>=' + m[1]],
  [new RegExp('\\bCUDA\\s*' + SPEC, 'gi'), m => m[1]],
];
const GB = '(\\d{1,3}(?:\\.\\d{1,2})?)\\s*(?:GB|GiB|G\\b)';
const VRAM_RULES = [
  [new RegExp('(?:显存|GPU\\s*内存|显卡内存)[^\\n]{0,12}?(?:至少|不低于|不少于|大于|需要|需|约|大约|大概|>=|≥)\\s*' + GB, 'gi'), m => m[1]],
  [new RegExp('(?:至少|不低于|不少于|需要|需|约|大约|大概)[^\\n]{0,6}?' + GB + '[^\\n]{0,4}?(?:以上的)?\\s*(?:显存|GPU\\s*内存)', 'gi'), m => m[1]],
  [new RegExp('(?:at\\s+least|minimum(?:\\s+of)?|requires?(?:\\s+(?:about|around|approximately|roughly))?|needs?(?:\\s+(?:about|around))?)\\s{0,8}~?\\s{0,8}' + GB + '\\s{0,8}(?:of\\s+)?(?:GPU\\s+memory|VRAM|video\\s+memory)', 'gi'), m => m[1]],
  [new RegExp('(?:VRAM|显存)\\s{0,8}[:：]\\s{0,8}(?:>=|≥)?\\s{0,8}' + GB, 'gi'), m => m[1]],
];
const COUNT_RULES = [
  [/--nproc[_-]per[_-]node[=\s]+(\d{1,2})\b/gi, m => m[1]],
  [/--num[_-]gpus[=\s]+(\d{1,2})\b/gi, m => m[1]],
  [/CUDA_VISIBLE_DEVICES=(\d+(?:,\d+)*)/g, m => String(m[1].split(',').length)],
];
const FEATURE_RULES = [
  ['flash-attn', /pip\s+install[^\n]*\bflash[-_]attn\b|^[ \t]*flash[-_]attn\b|\bimport\s+flash_attn\b|\bfrom\s+flash_attn\b|attn_implementation\s*=\s*["']flash_attention_2/im],
  ['bf16', /--bf16(?![\w-])|\bbf16\s*[:=]\s*(?:true|1)\b|torch_dtype\s*=\s*(?:torch\.)?bfloat16/i],
  ['fp8', /\btransformer[-_]engine\b|--fp8(?![\w-])|\bfp8\s*[:=]\s*(?:true|1)\b/i],
];
function versionField(text, rules) {
  const seen = new Map(), evidence = [];
  for (const hit of hits(text, rules)) {
    const spec = parseSpec(normalizeSpecText(hit.value));
    if (!spec) continue;
    for (const item of spec) seen.set(item.join(''), item);
    if (!evidence.includes(hit.evidence)) evidence.push(hit.evidence);
  }
  if (!seen.size) return null;
  const spec = [...seen.values()];
  return { spec, evidence: evidence.slice(0, 4), source: 'rule', ...(unsatisfiable(spec) ? { ambiguous: true, note: '资料中的版本要求互相冲突' } : {}) };
}
// AI 引用只核对能从明确语法读出的版本限制，保留比较方向和精确版本。
export function quotedVersionSpec(field, quote) {
  const rules = { torch: TORCH_RULES, python: PY_RULES, cuda: CUDA_RULES }[field];
  const result = versionField(quote, rules);
  return result && !result.ambiguous ? result.spec : null;
}
function numberField(text, rules, { max, integer = false }) {
  const values = [], evidence = [];
  for (const hit of hits(text, rules)) {
    const n = Number(hit.value);
    if (!Number.isFinite(n) || n <= 0 || n > max || (integer && !Number.isInteger(n))) continue;
    if (!values.includes(n)) values.push(n);
    if (!evidence.includes(hit.evidence)) evidence.push(hit.evidence);
  }
  if (!values.length) return null;
  return values.length === 1 ? { value: values[0], evidence: evidence.slice(0, 3), source: 'rule' }
    : { candidates: values, evidence: evidence.slice(0, 4), source: 'rule', ambiguous: true, note: '资料中有多个不同数值（可能对应不同模型或用途）' };
}
function framework(text) {
  for (const [name, pattern] of [['PyTorch', /\b(?:py)?torch\b/i], ['TensorFlow', /\btensorflow\b/i], ['PaddlePaddle', /\bpaddle(?:paddle)?\b/i], ['JAX', /\bjax\b/i]]) {
    const m = text.match(pattern);
    if (m) return { value: name, evidence: [lineAt(text, m.index)], source: 'rule' };
  }
  return null;
}
// ---- 资料没写显存时，按参数量估算（确定性公式，不用模型）----
// 推理：权重显存 = 参数量 × 每参数字节（FP16/BF16 为 2，INT8 为 1，INT4 为 0.5），总显存 ≈ 1.2 × 权重显存（EleutherAI《Transformer Math 101》）。
// 微调：按 LLaMA-Factory README“硬件依赖”估算表（GPU 知识库），参数量不在表中时按最近一列等比换算。
const FT_TABLE = FINETUNE_TABLE;
const TASK_RULES = [
  ['qlora', /q[-\s]?lora/i],
  ['full', /全参|全量(?:微调|训练)|full[\s-]?(?:fine-?tun|ft|parameter)|预训练|\bpre[\s-]?train(?:ing)?\b/i],
  ['lora', /lora|微调|fine[\s-]?tun|\bsft\b|p-?tuning|\bfreeze\b/i],
  ['full', /训练|\btrain(?:ing)?\b/i],
  ['infer', /推理|部署|运行|对话|生成|服务|\binfer(?:ence)?\b|serve|serving|deploy|\brun\b|chat/i],
];
function taskFromText(text) {
  const actions = text.replace(/\bpre[\s-]?trained\b|预训练(?:好)?(?:的|模型)|(?:已|已经)训练好的/gi, ' ');
  return TASK_RULES.find(([, pattern]) => pattern.test(actions))?.[0];
}
const PRECISION = [[0.5, 'INT4', /int4|4[\s-]?bit|4\s*比特|\bq4|awq|gptq|nf4/i], [1, 'FP8', /\bfp8\b/i],
  [1, 'INT8', /int8|8[\s-]?bit|8\s*比特|\bq8/i], [4, 'FP32', /fp32|float32|全精度/i]];
const PARAM_RE = /(?<![\w.])(\d{1,4}(?:\.\d{1,2})?)\s*[Bb](?![a-zA-Z0-9]|\s*(?:tokens?|tok)\b)|(\d{1,5}(?:\.\d)?)\s*亿(?:参数|个参数)?/g;
const MOE_RE = /(?<![\w.])(\d{1,2})\s*[x×]\s*(\d{1,3}(?:\.\d)?)\s*[Bb](?![a-zA-Z0-9])/g;
function paramSizes(text) {
  const out = [], seen = new Set();
  const add = (v, index) => { const n = Math.round(v * 100) / 100; if (n >= 0.3 && n <= 2000 && !seen.has(n)) { seen.add(n); out.push({ value: n, evidence: lineAt(text, index) }); } };
  for (const m of text.matchAll(MOE_RE)) add(Number(m[1]) * Number(m[2]), m.index);
  const rest = text.replace(MOE_RE, s => ' '.repeat(s.length));
  for (const m of rest.matchAll(PARAM_RE)) add(m[1] ? Number(m[1]) : Number(m[2]) / 10, m.index);
  return out;
}
export function sizeEstimate(text, request = '') {
  const req = String(request || '').trim(), brief = text.trim().length <= 300 ? text : '';
  const own = paramSizes(req), all = paramSizes(text);
  let size;
  if (own.length) size = own.reduce((a, b) => (b.value > a.value ? b : a));
  else if (all.length === 1) size = all[0];
  else if (all.length > 1) return { ambiguous: true, candidates: all.map(s => s.value + 'B'), evidence: all.slice(0, 3).map(s => s.evidence), source: 'estimate',
    note: '资料中有多个参数量，没有估算显存；请在“你要做什么”里写明要用的模型大小' };
  if (!size) return null;
  const hint = req + '\n' + brief;
  let task = taskFromText(req) || taskFromText(brief) || 'infer';
  // 量化底座上的参数高效微调（如“INT4 量化下做 P-Tuning”）按 QLoRA 估算
  const quantBits = /int4|4[\s-]?bit|4\s*比特|nf4/i.test(hint) ? '4' : /int8|8[\s-]?bit|8\s*比特/i.test(hint) ? '8' : '';
  if (task === 'lora' && quantBits) task = 'qlora';
  const p = size.value, base = { paramsB: p, evidence: [size.evidence], source: 'estimate', task, ...(own.length ? { fromRequest: true } : {}) };
  if (task === 'infer') {
    const [bytes, prec] = (PRECISION.find(([, , re]) => re.test(hint)) || [2, 'FP16/BF16']).slice(0, 2);
    const gb = v => Math.ceil(p * v * 1.2);
    return { ...base, totalGB: gb(bytes), label: '推理 · ' + prec, formula: p + 'B × ' + bytes + ' 字节 × 1.2 ≈ ' + gb(bytes) + 'GB（EleutherAI 推理估算）',
      note: bytes === 2 ? '若用量化部署：INT8 约 ' + gb(1) + 'GB，INT4 约 ' + gb(0.5) + 'GB（在“你要做什么”里写明 int8 / int4 可按此判断）' : '' };
  }
  const bits = task === 'qlora' ? (hint.match(/([248])\s*(?:-?bit|比特)/i)?.[1] || quantBits || '4') : '';
  const table = FT_TABLE[task === 'qlora' ? 'qlora' + bits : task], col = [7, 14, 30, 70].reduce((a, b) => (Math.abs(b - p) < Math.abs(a - p) ? b : a));
  const total = Math.ceil(table[col] * p / col);
  return { ...base, totalGB: total, label: '微调 · ' + table.label, note: task === 'lora' && !/lora|freeze/i.test(hint) ? '未写明微调方式，按 LoRA 估算；全参数微调需要的显存多得多' : '',
    formula: 'LLaMA-Factory 估算表：' + col + 'B ' + table.label + ' ' + table[col] + 'GB' + (col === p ? '' : '，按 ' + p + 'B 等比换算 ≈ ' + total + 'GB') };
}
// 资料写明的显存数字是否说的是用户要跑的那个模型：applies（同一大小）、other（只写了别的大小）、mixed（同一句里有几种大小）、
// nosize（没写模型大小）、uncovered（资料里有多个模型大小，写明的数字没提到最大的那个）。
const sameSize = (a, b) => Math.abs(a - b) <= Math.max(a, b) * 0.05;
function vramFit(c) {
  const s = c.size, lines = c.vramGB?.evidence || [];
  const near = [...new Set(lines.flatMap(l => paramSizes(String(l)).map(x => x.value)))];
  if (s && !s.ambiguous && s.fromRequest) {
    const hit = near.some(x => sameSize(x, s.paramsB));
    return !near.length ? 'nosize' : !hit ? 'other' : near.every(x => sameSize(x, s.paramsB)) ? 'applies' : 'mixed';
  }
  if (s?.ambiguous) {
    const top = Math.max(...s.candidates.map(parseFloat));
    if (!near.some(x => sameSize(x, top))) return 'uncovered';
  }
  return 'applies';
}
// 按资料里写明的单卡显存判断。只有估算时，按卡数平分给出下限，并保留不分片时的显存需求。
// 写明的数字说的是别的模型大小时改用估算；说不清是哪个模型且估算更大时，介于两者之间的卡标为有风险（warnUntil）。
export function vramNeed(c, gpuCount = 1) {
  const total = c.size?.totalGB;
  const est = total ? Math.ceil(total / Math.max(1, gpuCount)) : null;
  const estimated = est ? { gb: est, basis: 'estimate', ...(est < total ? { parallelGB: total } : {}) } : null;
  const stated = !c.vramGB ? null : !c.vramGB.ambiguous ? { gb: c.vramGB.value, basis: 'stated' }
    : c.vramGB.candidates?.length ? { gb: Math.max(...c.vramGB.candidates), basis: 'max' } : null;
  if (!stated) return estimated;
  const fit = vramFit(c);
  if (fit === 'other' && estimated) return { ...estimated, ignoredGB: stated.gb };
  if ((fit === 'nosize' || fit === 'mixed') && est > stated.gb) return { ...stated, warnUntil: est };
  if (fit === 'uncovered') return { ...stated, uncovered: Math.max(...c.size.candidates.map(parseFloat)) };
  return stated;
}
export function extractConstraints(input, { request = '' } = {}) {
  const text = String(input ?? '').slice(0, PLAN_TEXT_LIMIT);
  const features = [];
  for (const [key, pattern] of FEATURE_RULES) {
    const m = text.match(pattern);
    if (m) features.push({ value: key, evidence: [lineAt(text, m.index)], source: 'rule' });
  }
  const arch = [...new Set([...text.matchAll(/'((?:sm|compute)_\d{2,3}a?)'/g)].map(m => m[1].replace(/a$/, '')))];
  const archHit = arch.length ? text.search(/'(?:sm|compute)_\d{2,3}a?'/) : -1;
  return {
    framework: framework(text), torch: versionField(text, TORCH_RULES), python: versionField(text, PY_RULES), cuda: versionField(text, CUDA_RULES),
    vramGB: numberField(text, VRAM_RULES, { max: 2000 }), gpuCount: numberField(text, COUNT_RULES, { max: 64, integer: true }),
    features, archList: arch.length ? { value: arch, evidence: [lineAt(text, archHit)], source: 'rule' } : null,
    size: sizeEstimate(text, request),
  };
}
// ---- 求解：每个型号给出 可用(ok) / 有风险(warn) / 需核对(check) / 不满足(excluded) 及原因 ----
const RANK = { ok: 0, warn: 1, check: 2, excluded: 3 };
// 源环境 torch.cuda.get_arch_list() 能否在目标卡上运行：同主版本的低版本 sm 内核二进制兼容；compute_XX 只能即时编译。
export function archFit(sm, list) {
  const parsed = (list || []).map(s => String(s).match(/^(sm|compute)_(\d+)$/)).filter(Boolean).map(m => ({ ptx: m[1] === 'compute', cc: Number(m[2]) }));
  const major = cc => Math.floor(cc / 10);
  if (parsed.some(a => !a.ptx && a.cc === sm)) return 'native';
  if (parsed.some(a => !a.ptx && major(a.cc) === major(sm) && a.cc < sm)) return 'compatible';
  return parsed.some(a => a.ptx && a.cc <= sm) ? 'ptx' : 'none';
}
export function assessGpu(spec, c, gpuCount = 1) {
  if (spec.cpu) return { status: 'excluded', reasons: ['无 GPU 的 CPU 实例'] };
  const reasons = [];
  let status = 'ok';
  const flag = (level, text) => { if (RANK[level] > RANK[status]) status = level; reasons.push(text); };
  // 显存要求未知时不能判“可用”：只能说明架构与版本上没有冲突，放不放得下要用户确认。
  const mem = vramNeed(c, gpuCount), basis = { stated: '所需', max: '资料中最大的', estimate: '估算所需' }[mem?.basis];
  if (!mem) flag('check', '显存要求未知（资料没写，也没有模型大小可估算），无法判断模型放不放得下');
  else if (spec.vramGB === null) flag('check', '单卡显存未知（同名有多种版本），需在 AutoDL 页面核对是否 ≥ ' + (mem.warnUntil || mem.gb) + 'GB');
  else if (spec.vramGB < mem.gb) flag('excluded', '单卡显存 ' + spec.vramGB + 'GB，低于' + basis + ' ' + mem.gb + 'GB');
  else {
    reasons.push('单卡 ' + spec.vramGB + 'GB ≥ ' + basis + ' ' + mem.gb + 'GB');
    // 写明的数字说不清是哪个模型、而按要跑的模型大小估算需要更多时，介于两者之间的卡标为有风险。
    if (mem.warnUntil && spec.vramGB < mem.warnUntil) flag('warn', '按要跑的模型大小估算约需 ' + mem.warnUntil + 'GB；资料写的 ' + mem.gb + 'GB 可能对应别的模型或量化方式，需核对');
    if (mem.parallelGB && spec.vramGB < mem.parallelGB) flag('warn', '估算依赖多卡分片。' +
      (c.size.task === 'infer' ? '请确认推理框架支持张量或流水线并行。' : '请确认训练配置使用 ZeRO-3、FSDP 等分片。') +
      '未分片时估计每卡需约 ' + mem.parallelGB + 'GB');
    if (mem.uncovered) flag('warn', '资料中最大的模型是 ' + mem.uncovered + 'B，写明的显存要求没有提到它；若要跑它，需核对');
  }
  if (spec.sm === null) { flag('check', '未能从型号名识别 GPU 架构，需自行核对与 CUDA / PyTorch 的兼容性'); return { status, reasons }; }
  const name = spec.arch + '（sm_' + spec.sm + '）', need = ARCH_NEEDS[spec.sm];
  const torch = c.torch && !c.torch.ambiguous ? c.torch.spec : null, cuda = c.cuda && !c.cuda.ambiguous ? c.cuda.spec : null;
  if (need && cuda && excludesFrom(cuda, need.cuda)) flag(need.soft ? 'warn' : 'excluded', need.soft
    ? name + '在 CUDA ' + need.cuda + ' 以下没有原生内核，只能靠 PTX 即时编译，需实测；资料要求 CUDA ' + formatSpec(cuda)
    : name + '需要 CUDA ≥ ' + need.cuda + '，资料要求 CUDA ' + formatSpec(cuda));
  if (need && torch && excludesFrom(torch, need.torch)) flag(need.soft ? 'warn' : 'excluded', need.soft
    ? name + '在 PyTorch ' + need.torch + ' 以下没有原生内核，需实测；资料要求 torch ' + formatSpec(torch)
    : name + '需要 PyTorch ≥ ' + need.torch + '，资料要求 torch ' + formatSpec(torch));
  if (need?.verifyRuntime && (!requiresAtLeast(cuda, need.cuda) ||
    (c.framework?.value || 'PyTorch') === 'PyTorch' && !requiresAtLeast(torch, need.torch))) {
    flag('warn', '需要核对运行环境是否满足该型号的 CUDA 与框架版本要求');
  }
  if (spec.sm < 75 && cuda && requiresAtLeast(cuda, '13.0')) flag('excluded', 'CUDA 13 已不支持 ' + name);
  else if (spec.sm < 75 && cuda && requiresAtLeast(cuda, '12.8') && (c.framework?.value || 'PyTorch') === 'PyTorch')
    flag('warn', 'PyTorch 的 CUDA 12.8 及以上构建已不含 ' + name + ' 的内核，需使用 cu126 及以下构建，需核对');
  for (const f of c.features || []) {
    const n = FEATURE_NEEDS[f.value];
    if (!n) continue;
    if (spec.sm < n.sm) flag('warn', n.label + '，本卡为 ' + name + '；资料中提到，若你的用法需要则不可用');
    else if (f.value === 'flash-attn' && spec.sm >= 100) flag('warn', 'FlashAttention 对 Blackwell 的支持取决于其版本，需核对');
  }
  const list = c.archList?.value;
  if (list?.length) {
    const fit = archFit(spec.sm, list);
    if (fit === 'none') flag('excluded', '源环境 PyTorch 不含可在 sm_' + spec.sm + ' 上运行的内核（' + list.join(' ') + '），会报 no kernel image');
    else if (fit === 'ptx') flag('warn', '源环境只能靠 PTX 即时编译在 sm_' + spec.sm + ' 上运行，首次运行较慢，需实测');
  }
  return { status, reasons };
}
export function planGpus(catalog, constraints, { gpuCount = 1 } = {}) {
  const byModel = new Map();
  for (const row of catalog?.regions || []) for (const item of row.models || []) {
    const entry = byModel.get(item.model) || { model: item.model, regions: [] };
    entry.regions.push({ region: row.region, available: item.available, total: item.total, disabled: item.disabled === true || row.disabled === true || row.missing === true || !!row.error });
    byModel.set(item.model, entry);
  }
  return [...byModel.values()].map(entry => {
    const spec = gpuSpec(entry.model), verdict = assessGpu(spec, constraints, gpuCount);
    if (entry.regions.every(region => region.disabled)) {
      if (verdict.status !== 'excluded') verdict.status = 'check';
      verdict.reasons.push('已同步地区都不可选，请刷新型号目录后再核对');
    }
    const idle = entry.regions.reduce((sum, r) => sum + (r.disabled ? 0 : r.available || 0), 0);
    return { ...entry, ...verdict, vramGB: spec.vramGB, arch: spec.arch, sm: spec.sm, idle, enough: entry.regions.some(r => !r.disabled && (r.available || 0) >= gpuCount) };
  }).sort((a, b) => RANK[a.status] - RANK[b.status] || Number(b.enough) - Number(a.enough) || b.idle - a.idle || (a.vramGB ?? 999) - (b.vramGB ?? 999) || a.model.localeCompare(b.model));
}
// ---- 官方镜像建议：按选中型号的架构下限与资料中的版本，在 AutoDL 四级菜单里逐级挑选 ----
const MENU = { PyTorch: 'PyTorch', TensorFlow: 'TensorFlow', PaddlePaddle: 'PaddlePaddle', JAX: 'JAX' };
export function imageHint(c, model) {
  const spec = gpuSpec(model), need = spec.sm ? ARCH_NEEDS[spec.sm] : null, firm = f => f && !f.ambiguous ? formatSpec(f.spec) : '';
  return { framework: MENU[c.framework?.value] || 'PyTorch', frameworkGuessed: !c.framework, torch: firm(c.torch), python: firm(c.python), cuda: firm(c.cuda),
    minTorch: need?.torch || '', minCuda: need?.cuda || '', maxCuda: spec.sm && spec.sm < 75 ? '12.8' : '' };
}
export function normalizeImageHint(input) {
  const hint = input && typeof input === 'object' ? input : {};
  const spec = value => { if (!value) return ''; const s = parseSpec(normalizeSpecText(value)); if (!s) fail('PLAN_INPUT', '镜像建议条件格式无效'); return formatSpec(s); };
  const version = value => /^\d+(?:\.\d+){0,3}$/.test(String(value || '')) ? String(value) : '';
  return { framework: Object.values(MENU).includes(hint.framework) ? hint.framework : 'PyTorch', frameworkGuessed: hint.frameworkGuessed === true,
    torch: spec(hint.torch), python: spec(hint.python), cuda: spec(hint.cuda), minTorch: version(hint.minTorch), minCuda: version(hint.minCuda), maxCuda: version(hint.maxCuda) };
}
const labelVersion = label => String(label).match(/^\s*(?:CUDA\s*)?(\d+\.\d+(?:\.\d+)?)/i)?.[1] || null;
const because = parts => parts.filter(Boolean).join('；');
// 只返回满足本级版本要求的标签，按优先级排序。
function imageOptionChoices(level, options, hint) {
  const usable = (options || []).filter(o => o && !o.disabled && typeof o.label === 'string');
  const versioned = (cond, min, max) => usable.map(o => ({ o, v: labelVersion(o.label) })).filter(x => x.v && satisfies(x.v, parseSpec(normalizeSpecText(cond)))
    && (!min || compareVersions(x.v, min) >= 0) && (!max || compareVersions(x.v, max) < 0));
  if (level === 0) {
    const want = hint.framework.toLowerCase(), hit = usable.find(o => o.label.toLowerCase().replace(/\s/g, '') === want);
    return hit ? { labels: [hit.label], reason: hint.frameworkGuessed ? '资料未写明框架，按 PyTorch 选择' : '资料使用 ' + hint.framework }
      : { labels: [], reason: '官方菜单中没有 ' + hint.framework };
  }
  if (hint.framework !== 'PyTorch') return { labels: [], reason: '非 PyTorch 框架的版本请自行选择' };
  if (level === 1) {
    const list = versioned(hint.torch, hint.minTorch).sort((a, b) => compareVersions(b.v, a.v));
    const why = because([hint.torch && 'torch ' + hint.torch, hint.minTorch && '所选型号需要 ≥ ' + hint.minTorch]);
    return list.length ? { labels: list.map(({ o }) => o.label), reason: why ? '在满足条件（' + why + '）的版本中优先尝试较新版本' : '资料未限定版本，优先尝试较新版本' }
      : { labels: [], reason: '官方镜像没有满足条件（' + (why || '无') + '）的 PyTorch 版本，可改用 Miniconda 自行安装' };
  }
  if (level === 2) {
    const list = versioned(hint.python).sort((a, b) => compareVersions(b.v, a.v));
    return list.length ? { labels: list.map(({ o }) => o.label), reason: hint.python ? '满足 Python ' + hint.python : '该版本可选的 Python' }
      : { labels: [], reason: '没有满足 Python ' + hint.python + ' 的选项' };
  }
  const list = versioned(hint.cuda, hint.minCuda, hint.maxCuda).sort((a, b) => compareVersions(a.v, b.v));
  const why = because([hint.cuda && 'CUDA ' + hint.cuda, hint.minCuda && '所选型号需要 ≥ ' + hint.minCuda, hint.maxCuda && '所选型号需要 < ' + hint.maxCuda]);
  return list.length ? { labels: list.map(({ o }) => o.label), reason: (why ? '在满足条件（' + why + '）的选项中' : '') + '选最低 CUDA，宿主驱动更容易满足' }
    : { labels: [], reason: '没有满足条件（' + why + '）的 CUDA 选项，请改选其他 PyTorch 版本' };
}
export function pickImageOption(level, options, hint) {
  const { labels, reason } = imageOptionChoices(level, options, hint);
  return { label: labels[0] ?? null, reason };
}
// 逐个尝试满足要求的版本分支。整个路径都满足后，才作为可填入的镜像返回。
export async function findOfficialImagePath(readMenu, hint, { maxMenus = 24, maxDurationMs = 20000 } = {}) {
  const deadline = Date.now() + maxDurationMs;
  let reads = 0, limited = false, best = { path: [], levels: [] };
  function remember(path, levels) {
    if (levels.length > best.levels.length) best = { path, levels };
  }
  async function search(path, levels) {
    const level = path.length;
    if (level === 4) return { path, levels };
    if (reads >= maxMenus || Date.now() >= deadline) { limited = true; return null; }
    reads++;
    let menu;
    try { menu = await readMenu(path); }
    catch (error) {
      if (level === 0 || error.code !== 'IMAGE_EMPTY') throw error;
      remember(path, [...levels, { level, options: [], label: null, reason: '该分支暂未读到可用的官方选项' }]);
      return null;
    }
    const { options, checkedAt } = menu;
    const { labels, reason } = imageOptionChoices(level, options, hint);
    remember(path, [...levels, { level, options, checkedAt, label: null, reason: labels.length ? '此分支没有核实到完整镜像' : reason }]);
    for (const label of labels) {
      const result = await search([...path, label], [...levels, { level, options, checkedAt, label, reason }]);
      if (result) return result;
      if (limited) break;
    }
    return null;
  }
  const result = await search([], []);
  if (result) return { ...result, complete: true, checkedAt: Date.now() };
  if (limited) {
    const level = best.path.length;
    best.levels[level] = { ...best.levels[level], level, label: null, reason: '已达到自动查询上限，仍有分支可以手动核对' };
  }
  return { ...best, complete: false, checkedAt: Date.now() };
}
// 拿到实例后在实例终端里手动运行的只读检查；本工具不执行。
export function setupCommands(c) {
  const lines = ['nvidia-smi --query-gpu=name,memory.total,driver_version --format=csv'];
  const fw = c.framework?.value || 'PyTorch';
  if (fw === 'PyTorch') lines.push('python -c "import torch; print(torch.__version__, torch.version.cuda, torch.cuda.is_available(), torch.cuda.get_device_name(0), torch.cuda.get_arch_list())"');
  if (fw === 'TensorFlow') lines.push('python -c "import tensorflow as tf; print(tf.__version__, tf.config.list_physical_devices(\'GPU\'))"');
  if (fw === 'PaddlePaddle') lines.push('python -c "import paddle; paddle.utils.run_check()"');
  if ((c.features || []).some(f => f.value === 'flash-attn')) lines.push('python -c "import flash_attn; print(flash_attn.__version__)"');
  return lines;
}
const LABELS = { framework: '框架', torch: 'PyTorch', python: 'Python', cuda: 'CUDA（镜像 / PyTorch 构建）', vramGB: '单卡显存', gpuCount: '资料中的卡数（仅供参考）', archList: '源环境支持的 GPU 架构' };
export function constraintRows(c, gpuCount = 1) {
  const rows = [], mem = vramNeed(c, gpuCount);
  for (const key of Object.keys(LABELS)) {
    const f = c[key];
    if (!f) continue;
    const value = f.spec ? formatSpec(f.spec) : Array.isArray(f.value) ? f.value.join(' ') : f.value !== undefined ? (key === 'vramGB' ? '≥ ' + f.value + 'GB' : String(f.value))
      : '多个候选：' + (f.candidates || []).join('、');
    const note = key === 'vramGB' && f.ambiguous ? [f.note, '选卡按其中最大的 ' + Math.max(...(f.candidates || [0])) + 'GB 判断；写明要跑哪个模型可更准'].filter(Boolean).join('；')
      : key === 'vramGB' && mem?.ignoredGB ? [f.note, '这句说的是别的模型大小，选卡没有采用，改按要跑的模型估算'].filter(Boolean).join('；') : f.note || '';
    rows.push({ key, label: LABELS[key], value, source: f.source, evidence: f.evidence || [], ambiguous: !!f.ambiguous, note });
  }
  const s = c.size;
  if (s?.ambiguous) rows.push({ key: 'size', label: '模型大小', value: '多个候选：' + s.candidates.join('、'), source: 'estimate', evidence: s.evidence, ambiguous: true, note: s.note });
  else if (s) {
    const used = mem?.basis === 'estimate', per = Math.ceil(s.totalGB / Math.max(1, gpuCount));
    rows.push({ key: 'size', label: '显存估算（按模型大小）', value: s.paramsB + 'B · ' + s.label + ' · 约 ' + s.totalGB + 'GB' + (gpuCount > 1 ? '，' + gpuCount + ' 卡分片时每卡约 ' + per + 'GB' : ''),
      source: 'estimate', evidence: s.evidence, ambiguous: false,
      note: [s.formula, s.note, used ? (gpuCount > 1 ? '多卡需框架支持张量或流水线并行' : '')
        : mem?.warnUntil ? '资料写的 ' + mem.gb + 'GB 与估算不一致，介于两者之间的卡标为有风险' : '资料写明了显存要求，以资料为准'].filter(Boolean).join('；') });
  }
  for (const f of c.features || []) rows.push({ key: 'feature', label: '特性', value: f.value, source: f.source, evidence: f.evidence || [], ambiguous: false, note: '' });
  return rows;
}
export function buildPlan(constraints, catalog, { gpuCount = 1 } = {}) {
  const gpus = planGpus(catalog, constraints, { gpuCount }).map(g => g.status === 'excluded' ? g : { ...g, imageHint: imageHint(constraints, g.model) });
  const top = gpus.find(g => g.status === 'ok' && g.enough) || gpus.find(g => g.status === 'ok') || gpus.find(g => g.status === 'warn') || null;
  const mem = vramNeed(constraints, gpuCount), notices = [];
  if (!mem) notices.push('没有读出显存要求，也没有模型大小可以估算，所以没有型号能判为“可用”。请在“你要做什么”里写明模型和大小（例如“推理 Qwen2.5-27B”“LoRA 微调 7B”，量化部署可写 int4），或粘贴写有显存要求的 README 段落。');
  else if (mem.ignoredGB) notices.push('资料写的 ' + mem.ignoredGB + 'GB 说的是别的模型大小，与你要跑的 ' + constraints.size.paramsB + 'B 不符；改按模型大小估算为每卡约 ' + mem.gb + 'GB（' + constraints.size.label + '）。');
  else if (mem.basis === 'estimate') notices.push('资料没有写显存要求，按模型大小估算为每卡约 ' + mem.gb + 'GB（' + constraints.size.label + '）。估算不含长上下文与大批量，实际以实测为准。');
  else if (mem.basis === 'max') notices.push('资料中有多个显存数字，选卡按其中最大的 ' + mem.gb + 'GB 判断；写明要跑哪个模型，或用 AI 选卡按需求判断，可以更准。');
  if (mem?.warnUntil) notices.push('资料写的 ' + mem.gb + 'GB 没说清对应哪个模型；按你要跑的模型大小估算约需 ' + mem.warnUntil + 'GB，显存介于两者之间的卡标为“有风险”。');
  if (mem?.parallelGB) notices.push('多卡估算假定模型能切分到各卡。请核对项目的并行配置和实际每卡显存。');
  if (mem?.uncovered) notices.push('资料中最大的模型是 ' + mem.uncovered + 'B，写明的显存要求没有提到它；要跑它请在“你要做什么”里写明，可按模型大小估算。');
  return { constraints: constraintRows(constraints, gpuCount), gpus, notices, vramNeed: mem, catalogCheckedAt: catalog?.checkedAt || null, setupCommands: setupCommands(constraints),
    draft: top ? { gpuModel: top.model, gpuCount, status: top.status, regions: top.regions.filter(r => !r.disabled).map(r => r.region), imageHint: imageHint(constraints, top.model) } : null };
}
