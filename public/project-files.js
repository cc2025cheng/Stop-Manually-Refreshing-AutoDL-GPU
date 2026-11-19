// 在浏览器本地筛选项目资料。只调用所选文件的 text()，不执行代码、不联网；输出也是发送前可编辑的预览。
export const PROJECT_TEXT_LIMIT = 24000;
const FILTER_BATCH_SIZE = 2000, MAX_READ_FILES = 48, MAX_FILE_BYTES = 98304, MAX_READ_BYTES = 1572864;
const OMIT_DIR = /^(?:\.git|\.svn|\.hg|\.runtime(?:-macos)?|\.ssh|\.aws|\.azure|\.gnupg|\.config|\.venv|venv|env|envs|node_modules|site-packages|__pycache__|\.cache|\.pytest_cache|\.ipynb_checkpoints|\.mypy_cache|\.tox|\.nox|\.next|\.nuxt|\.idea|\.vscode|data|datasets?|outputs?|runs|logs?|checkpoints?|dist|build|target|vendor|coverage|browser[-_]?profiles?|user[-_]?data|chrome|chromium|edge)$/i;
const OMIT_NAME = /^(?:\.env(?:\..*)?|\.npmrc|\.netrc|\.pypirc|\.gitconfig|id_(?:rsa|ed25519|ecdsa)(?:\.pub)?|.*(?:credentials?|secrets?|cookies?|storage[-_]?state|service[-_]?account|api[-_]?keys?|access[-_]?tokens?).*|local state|login data)$/i;
const WEIGHT = /\.(?:safetensors|gguf|pt|pth|ckpt|onnx|bin|h5|tflite)$/i;
const KEY_LINE = /torch|cuda|cudnn|python|tensorflow|paddle|jax|transformers|accelerate|deepspeed|fsdp|flash[\s_-]?att|from_pretrained|model_name|model_path|model_type|architectures|hidden_size|num_hidden_layers|num_attention_heads|tensor_parallel|pipeline_parallel|nproc_per_node|num_processes|device_map|batch_size|seq(?:uence)?_len|max_(?:seq|model)_len|gradient_checkpoint|bf16|fp16|fp32|fp8|bfloat16|float16|float32|[48][-_ ]?bit|int[48]|quant|lora|qlora|VRAM|GPU|显存|显卡|参数|多卡|单卡|推理|训练|微调|inference|fine[-_]?tun|requirements|pip install|conda|installation|硬件|依赖|安装|环境|\d+(?:\.\d+)?\s*(?:GB|GiB|B)\b/i;
const CAPS = { dependency: 4000, config: 3200, readme: 4000, docs: 2400, code: 2200, notebook: 2400 };

function descriptor(file) {
  const raw = String(file.webkitRelativePath || file.name || '').replaceAll('\\', '/');
  const parts = raw.split('/');
  if (!raw || raw.length > 600 || /[\x00-\x1f\x7f【】]/.test(raw) || parts.some(p => !p || p === '.' || p === '..' || p.includes(':'))) return null;
  if (parts.slice(0, -1).some(p => OMIT_DIR.test(p)) || OMIT_NAME.test(parts.at(-1))) return null;
  const relative = parts.length > 1 ? parts.slice(1).join('/') : parts[0];
  const name = parts.at(-1), depth = parts.length - 1;
  if (WEIGHT.test(name)) return { file, path: relative, kind: 'weight', priority: 5, depth };
  let kind, priority;
  if (/^(?:requirements(?:[-_.].*)?\.txt|environment(?:[-_.].*)?\.ya?ml|pyproject\.toml|setup\.(?:py|cfg)|Pipfile|package\.json|Dockerfile(?:\..*)?)$/i.test(name)) { kind = 'dependency'; priority = 0; }
  else if (/^readme(?:(?:[._-].*)?\.(?:md|rst|txt))?$/i.test(name)) { kind = 'readme'; priority = 1; }
  else if (/^(?:docker-)?compose(?:[._-].+)?\.ya?ml$/i.test(name) || (/\.(?:json|ya?ml|toml|ini|cfg)$/i.test(name) && /config|train|infer|model|deepspeed|accelerate|settings|params|arguments/i.test(relative))) { kind = 'config'; priority = 2; }
  else if (/\.(?:md|rst|txt)$/i.test(name) && /install|require|hardware|deploy|inference|train|quickstart|getting[-_]?started|环境|安装/i.test(relative)) { kind = 'docs'; priority = 3; }
  else if (/\.ipynb$/i.test(name)) { kind = 'notebook'; priority = 3; }
  else if (/\.(?:py|sh|bash|bat|cmd|ps1|js|mjs|ts)$/i.test(name)) { kind = 'code'; priority = /(?:^|[/_.-])(?:train|infer|inference|finetune|launch|run|serve|main|app|predict|demo|model|pipeline)/i.test(relative) ? 3 : 4; }
  else return null;
  return { file, path: relative, kind, priority, depth };
}
const SECRET_NAME = String.raw`(?:[_a-z][\w]*[._-])?(?:api[-_]?key|(?:secret[-_]?)?access[-_]?key(?:[-_]?id)?|client[-_]?secret|secret(?:[-_]?key)?|password|passwd|authorization|cookie|private[-_]?key|token|pat)`;
const SECRET_ASSIGNMENT = new RegExp(String.raw`(["']?\b${SECRET_NAME}\b["']?[ \t]*[:=])[ \t]*(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|.*)`, 'gi');
const SECRET_BLOCK = new RegExp(String.raw`^([ \t]*)(?:-[ \t]+)?["']?${SECRET_NAME}["']?[ \t]*:[ \t]*(?:[|>][\d+-]{0,2})?[ \t]*(?:#.*)?$`, 'i');
const DOCKER_ASSIGNMENT = new RegExp(String.raw`^(\s*(?:ENV|ARG)[ \t]+${SECRET_NAME})[ \t]+\S.*$`, 'i');

// 预览和发送前都做基础脱敏，用户仍需检查资料再同意发送。
export function redactProjectText(raw) {
  const lines = raw.replace(/\r\n?/g, '\n')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      block => block.split('\n').map(() => '[私钥已隐藏]').join('\n'))
    .replace(/\b(?:sk[-_][a-zA-Z0-9_-]{8,}|hf_[a-zA-Z0-9]{16,}|gh[pousr]_[a-zA-Z0-9_]{16,}|AKIA[A-Z0-9]{16})\b/g, '[密钥已隐藏]')
    .replace(/\bBearer[ \t]+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [已隐藏]')
    .replace(/\b(https?|postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?|amqps?):\/\/[^\s/:@]+:[^\s/@]+@/gi, '$1://[已隐藏]@')
    .split('\n');
  let blockIndent = null;
  return lines.map(line => {
    if (blockIndent !== null) {
      if (!line.trim()) return line;
      if (/^[ \t]*/.exec(line)[0].length > blockIndent) return '[已隐藏]';
      blockIndent = null;
    }
    const block = SECRET_BLOCK.exec(line);
    if (block) blockIndent = block[1].length;
    return line.replace(/(\b(?:cookie|set-cookie|authorization)[ \t]*:)[^\r\n]*/gi, '$1 [已隐藏]')
      .replace(SECRET_ASSIGNMENT, '$1 [已隐藏]')
      .replace(DOCKER_ASSIGNMENT, '$1 [已隐藏]');
  }).join('\n');
}
function excerpt(raw, kind, cap) {
  const source = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n'), keep = new Set();
  const full = kind !== 'code' && raw.length <= cap - source.length * 7;
  if (full) source.forEach((_, i) => keep.add(i));
  else {
    source.forEach((line, i) => { if (KEY_LINE.test(line)) for (let j = Math.max(0, i - 2); j <= Math.min(source.length - 1, i + 2); j++) keep.add(j); });
    if (kind !== 'code' || keep.size) for (let i = 0; i < Math.min(kind === 'dependency' || kind === 'config' ? 12 : 3, source.length); i++) keep.add(i);
  }
  let text = '', previous = -1, shortened = false;
  const shown = [];
  for (const i of [...keep].sort((a, b) => a - b)) {
    let line = source[i];
    if (line.length > 700) {
      const hit = line.search(KEY_LINE), start = Math.max(0, hit - 120);
      line = (start ? '…' : '') + line.slice(start, start + 700) + '…（长行节选）'; shortened = true;
    }
    const next = (i > previous + 1 ? '…（中间省略）\n' : '') + 'L' + (i + 1) + ': ' + line + '\n';
    if (text.length + next.length > cap) { shortened = true; break; }
    text += next; shown.push(i + 1); previous = i;
  }
  return { text: text.trimEnd(), shown, partial: shortened || shown.length < source.length };
}
function ranges(numbers) {
  const groups = [];
  for (const n of numbers) { const last = groups.at(-1); if (last && last[1] + 1 === n) last[1] = n; else groups.push([n, n]); }
  return groups.map(([a, b]) => 'L' + a + (b === a ? '' : '–L' + b)).join('、');
}
function notebookExcerpt(raw, cap) {
  let cells;
  try { cells = JSON.parse(raw.replace(/^\uFEFF/, ''))?.cells; } catch { return null; }
  if (!Array.isArray(cells)) return null;

  let text = '';
  const lines = [];
  for (const [index, cell] of cells.entries()) {
    if (cell?.cell_type !== 'code' && cell?.cell_type !== 'markdown') continue;
    let source = cell.source;
    if (Array.isArray(source) && source.every(line => typeof line === 'string')) source = source.join('');
    if (typeof source !== 'string' || /[\x00-\x08\x0e-\x1f]/.test(source)) continue;
    const label = '单元格 ' + (index + 1);
    const heading = label + (cell.cell_type === 'code' ? '（代码）\n' : '（说明）\n');
    const remaining = cap - text.length - heading.length - 1;
    if (remaining <= 0) break;
    const part = excerpt(redactProjectText(source), 'code', remaining);
    if (!part.shown.length) continue;
    text += heading + part.text + '\n';
    lines.push(label + ' ' + ranges(part.shown));
  }
  return lines.length ? { text: text.trimEnd(), lines: lines.join('、'), partial: true } : null;
}

export async function collectProjectFiles(fileList) {
  const candidates = [], weights = [], seen = new Set();
  const stats = { selected: fileList.length, used: 0, read: 0, skipped: 0, tooLarge: 0, unreadable: 0, partial: 0, weightCount: 0 };
  // 总文件数不设门槛，只限制实际读取量；分批筛选，让浏览器能继续响应。
  let scanned = 0;
  for (const file of fileList) {
    if (++scanned % FILTER_BATCH_SIZE === 0) await new Promise(resolve => setTimeout(resolve, 0));
    const entry = descriptor(file);
    if (!entry || seen.has(entry.path)) { stats.skipped++; continue; }
    seen.add(entry.path);
    if (entry.kind === 'weight') { weights.push(entry); continue; }
    candidates.push(entry);
  }
  candidates.sort((a, b) => a.priority - b.priority || a.depth - b.depth || a.path.localeCompare(b.path, 'en'));
  let text = '项目文件夹资料（本地筛选，未执行代码；省略内容不代表项目没有相关要求）\n', readBytes = 0;
  const files = [];
  for (const entry of candidates) {
    const { file } = entry;
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > MAX_FILE_BYTES) { stats.tooLarge++; continue; }
    if (stats.read >= MAX_READ_FILES || readBytes + file.size > MAX_READ_BYTES || PROJECT_TEXT_LIMIT - text.length < 400) { stats.skipped++; continue; }
    stats.read++; readBytes += file.size;
    let raw;
    try { raw = await file.text(); } catch { stats.unreadable++; continue; }
    if (typeof raw !== 'string' || raw.length > MAX_FILE_BYTES || /[\x00-\x08\x0e-\x1f]/.test(raw)) { stats.skipped++; continue; }
    const header = '\n【文件 ' + JSON.stringify(entry.path) + '】\n';
    const cap = Math.min(CAPS[entry.kind], PROJECT_TEXT_LIMIT - text.length - header.length - 120);
    const part = entry.kind === 'notebook' ? notebookExcerpt(raw, cap) : excerpt(redactProjectText(raw), entry.kind, cap);
    const lines = part?.lines ?? ranges(part?.shown ?? []);
    if (!lines) { stats.skipped++; continue; }
    text += header + part.text + (part.partial ? '\n（本文件仅摘录部分内容）' : '') + '\n';
    files.push({ path: entry.path, lines, partial: part.partial, kind: entry.kind });
    stats.used++; if (part.partial) stats.partial++;
  }
  // 权重只读浏览器给出的名称和大小，不调用 text()，不据此推断真实显存需求。
  for (const entry of weights.sort((a, b) => a.path.localeCompare(b.path, 'en')).slice(0, 8)) {
    if (!Number.isSafeInteger(entry.file.size) || entry.file.size < 0) continue;
    const row = '\n【权重元数据】' + entry.path + '：' + entry.file.size + ' 字节（未读取正文，文件大小不等于显存需求）\n';
    if (text.length + row.length > PROJECT_TEXT_LIMIT - 80) break;
    text += row; stats.weightCount++; files.push({ path: entry.path, lines: '仅名称与大小', partial: false, kind: 'weight' });
  }
  stats.skipped += weights.length - stats.weightCount;
  if (!stats.used && !stats.weightCount) throw new Error('没有找到可整理的运行资料。可选择更具体的目录，或直接粘贴需求、配置和启动代码');
  return { text: text.trim(), files, stats };
}
