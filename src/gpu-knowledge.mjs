// GPU 知识库：AI 选卡时交给模型的参考资料，也是程序核验模型结论的依据。只收可查证的事实，每类注明出处与查证日期。
// 型号按 AutoDL 创建页的型号名识别：顺序从具体到一般；名称里带“NNGB”时以名称为准；“x2”等改装/拼卡写法、同名多显存版本的显存记为未知，不猜。
export const KNOWLEDGE_CHECKED = '2026-11-17';
export const SOURCES = {
  nvidiaCc: { title: 'NVIDIA：CUDA GPU 计算能力列表', url: 'https://developer.nvidia.com/cuda-gpus' },
  nvidiaSpecs: { title: 'NVIDIA 各型号公开规格（单卡显存）', url: 'https://www.nvidia.com/' },
  cudaMatrix: { title: 'NVIDIA：CUDA Toolkit、驱动与架构对照表', url: 'https://docs.nvidia.com/datacenter/tesla/drivers/latest/cuda-toolkit-driver-and-architecture-matrix.html' },
  cuda13: { title: 'NVIDIA：CUDA 13 移除 sm_75 以下架构的离线编译', url: 'https://developer.nvidia.com/blog/navigating-gpu-architecture-support-a-guide-for-nvidia-cuda-developers/' },
  torch27: { title: 'PyTorch 2.7 发布说明：支持 Blackwell，提供 CUDA 12.8 构建', url: 'https://pytorch.org/blog/pytorch-2-7/' },
  torch28: { title: 'PyTorch 2.8：CUDA 12.8 / 12.9 构建移除 Maxwell 与 Pascal、恢复 Volta', url: 'https://dev-discuss.pytorch.org/t/cuda-toolkit-version-and-architecture-support-update-maxwell-and-pascal-architecture-support-removed-in-cuda-12-8-and-12-9-builds/3128' },
  flashAttn: { title: 'FlashAttention README：FlashAttention-2 支持 Ampere、Ada、Hopper', url: 'https://github.com/Dao-AILab/flash-attention' },
  te: { title: 'Transformer Engine 支持矩阵：FP8 需要计算能力 8.9 及以上', url: 'https://docs.nvidia.com/deeplearning/transformer-engine/support_matrix.html' },
  autodl: { title: 'AutoDL 控制台下单前的架构与 CUDA 提示（公开前端脚本，2026-10-29 读取）', url: 'https://www.autodl.com/console/instance/list' },
  eleuther: { title: 'EleutherAI《Transformer Math 101》：推理显存约为权重的 1.2 倍', url: 'https://blog.eleuther.ai/transformer-math/' },
  llamaFactory: { title: 'LLaMA-Factory README“硬件依赖”：微调显存估算表', url: 'https://github.com/hiyouga/LLaMA-Factory' },
};
export const ARCH = { 60: 'Pascal', 61: 'Pascal', 70: 'Volta', 75: 'Turing', 80: 'Ampere', 86: 'Ampere', 89: 'Ada', 90: 'Hopper', 100: 'Blackwell', 120: 'Blackwell' };
const N = '(?!\\d)';
// [匹配型号名, 计算能力 sm, 单卡显存 GB（null 为同名有多种版本）, 说明用的型号名]。出处：nvidiaCc（架构）、nvidiaSpecs（显存）。
export const GPU_TABLE = [
  [/RTX\s*PRO\s*6000|PRO\s*6000/i, 120, 96, 'RTX PRO 6000'], [/RTX\s*PRO\s*5000/i, 120, 48, 'RTX PRO 5000'], [/RTX\s*PRO\s*4500/i, 120, 32, 'RTX PRO 4500'], [/RTX\s*PRO\s*4000/i, 120, 24, 'RTX PRO 4000'],
  [/5090\s*D(?![a-z\d])/i, 120, null, 'RTX 5090 D'], [new RegExp('RTX\\s*5090' + N, 'i'), 120, 32, 'RTX 5090'],
  [new RegExp('RTX\\s*5080' + N, 'i'), 120, 16, 'RTX 5080'], [new RegExp('RTX\\s*5070\\s*Ti', 'i'), 120, 16, 'RTX 5070 Ti'], [new RegExp('RTX\\s*5070' + N, 'i'), 120, 12, 'RTX 5070'],
  [/\bG?B200\b|\bB100\b/i, 100, null, 'B200 / B100'],
  [/\bH200\b/i, 90, 141, 'H200'], [/\bH100\b/i, 90, 80, 'H100'], [/\bH800\b/i, 90, 80, 'H800'], [/\bH20\b/i, 90, 96, 'H20'], [/\bGH200\b/i, 90, null, 'GH200'],
  [/RTX\s*6000\s*Ada/i, 89, 48, 'RTX 6000 Ada'], [/RTX\s*5000\s*Ada/i, 89, 32, 'RTX 5000 Ada'], [/RTX\s*4500\s*Ada/i, 89, 24, 'RTX 4500 Ada'], [/RTX\s*4000\s*Ada/i, 89, 20, 'RTX 4000 Ada'],
  [/\bL40S?\b/i, 89, 48, 'L40 / L40S'], [/\bL20\b/i, 89, 48, 'L20'], [/\bL4\b/i, 89, 24, 'L4'],
  [new RegExp('4090\\s*D?' + N, 'i'), 89, 24, 'RTX 4090 / 4090D'], [new RegExp('4080\\s*(?:S(?:uper)?)?' + N, 'i'), 89, 16, 'RTX 4080 / 4080 SUPER'],
  [new RegExp('4070\\s*Ti\\s*S', 'i'), 89, 16, 'RTX 4070 Ti SUPER'], [new RegExp('4070\\s*Ti', 'i'), 89, 12, 'RTX 4070 Ti'], [new RegExp('4060\\s*Ti', 'i'), 89, null, 'RTX 4060 Ti'],
  [/\bA100\b/i, 80, null, 'A100'], [/\bA800\b/i, 80, null, 'A800'], [/\bA30\b/i, 80, 24, 'A30'],
  [/\bA40\b/i, 86, 48, 'A40'], [/\bA10\b/i, 86, 24, 'A10'], [/RTX\s*A6000|\bA6000\b/i, 86, 48, 'RTX A6000'], [/RTX\s*A5000|\bA5000\b/i, 86, 24, 'RTX A5000'], [/RTX\s*A4000|\bA4000\b/i, 86, 16, 'RTX A4000'],
  [new RegExp('3090\\s*(?:Ti)?' + N, 'i'), 86, 24, 'RTX 3090 / 3090 Ti'], [new RegExp('3080\\s*Ti', 'i'), 86, 12, 'RTX 3080 Ti'], [new RegExp('3080' + N, 'i'), 86, null, 'RTX 3080'],
  [new RegExp('3070\\s*(?:Ti)?' + N, 'i'), 86, 8, 'RTX 3070 / 3070 Ti'], [new RegExp('3060' + N, 'i'), 86, null, 'RTX 3060'],
  [/\bV100\b/i, 70, null, 'V100'], [/TITAN\s*V\b/i, 70, 12, 'TITAN V'],
  [new RegExp('2080\\s*Ti', 'i'), 75, 11, 'RTX 2080 Ti'], [new RegExp('2080' + N, 'i'), 75, 8, 'RTX 2080'], [/\bT4\b/i, 75, 16, 'Tesla T4'], [/TITAN\s*RTX/i, 75, 24, 'TITAN RTX'],
  [new RegExp('1080\\s*Ti', 'i'), 61, 11, 'GTX 1080 Ti'], [/TITAN\s*Xp/i, 61, 12, 'TITAN Xp'], [/\bP100\b/i, 60, 16, 'P100'], [/\bP40\b/i, 61, 24, 'P40'],
];
export function gpuSpec(model) {
  const name = String(model || '').trim();
  if (/^CPU\b/i.test(name)) return { cpu: true, sm: null, arch: null, vramGB: null };
  const row = GPU_TABLE.find(([pattern]) => pattern.test(name));
  const named = name.match(/(\d{1,3})\s*GB/i), doubled = /x\s*\d\s*$/i.test(name);
  const vramGB = named ? Number(named[1]) : doubled ? null : row?.[2] ?? null;
  return { cpu: false, sm: row?.[1] ?? null, arch: row ? ARCH[row[1]] : null, vramGB };
}
// 各架构对环境的最低要求：CUDA 按 AutoDL 下单前提示（Ampere 11.0、Ada 11.3、Blackwell 12.8）；PyTorch 按首个带该架构内核的正式版。
// Ada 能运行 sm_86 内核，所以 CUDA 11.3 即可下单；NVIDIA 对 Ada 与 Hopper 的原生支持从 CUDA 11.8 开始。Hopper 低于 11.8 只能靠 PTX 即时编译，仅提示（soft）。
export const ARCH_NEEDS = {
  80: { cuda: '11.0', torch: '1.7', sources: ['autodl', 'cudaMatrix'] }, 86: { cuda: '11.0', torch: '1.7', sources: ['autodl', 'cudaMatrix'] },
  89: { cuda: '11.3', torch: '1.7', sources: ['autodl', 'cudaMatrix'] }, 90: { cuda: '11.8', torch: '2.0', soft: true, sources: ['cudaMatrix'] },
  100: { cuda: '12.8', torch: '2.7', verifyRuntime: true, sources: ['autodl', 'torch27'] },
  120: { cuda: '12.8', torch: '2.7', verifyRuntime: true, sources: ['autodl', 'torch27'] },
};
export const FEATURE_NEEDS = {
  'flash-attn': { sm: 80, label: 'FlashAttention 2 需要 Ampere 及以上（sm_80+）', sources: ['flashAttn'] },
  bf16: { sm: 80, label: 'BF16 需要 Ampere 及以上（sm_80+）', soft: true, sources: ['te'] },
  fp8: { sm: 89, label: 'FP8 需要 Ada / Hopper 及以上（sm_89+）', sources: ['te'] },
};
// 旧架构与新版 CUDA：CUDA 13 不再支持 sm_75 以下（cuda13）；PyTorch 的 CUDA 12.8 构建不含 Pascal 内核，2.7 的 cu128 构建也不含 Volta（torch28）。
export const LEGACY_NOTES = { cuda13: 'CUDA 13 已不支持 sm_75 以下的 GPU', cu128: 'PyTorch 的 CUDA 12.8 及以上构建对 sm_75 以下的 GPU 支持不全，需用 cu126 及以下构建' };
// 资料没写显存时的估算。推理：总显存 ≈ 参数量 × 每参数字节 × 1.2（eleuther）。微调：LLaMA-Factory 估算表（llamaFactory），参数量不在表中时按最近一列等比换算。
export const BYTES_PER_PARAM = { FP32: 4, FP16: 2, BF16: 2, FP8: 1, INT8: 1, INT4: 0.5 };
export const FINETUNE_TABLE = {
  full: { 7: 120, 14: 240, 30: 600, 70: 1200, label: '全参数（bf16/fp16 混合精度）' },
  lora: { 7: 16, 14: 32, 30: 64, 70: 160, label: 'LoRA / Freeze（16 比特）' },
  qlora8: { 7: 10, 14: 20, 30: 40, 70: 80, label: 'QLoRA 8 比特' }, qlora4: { 7: 6, 14: 12, 30: 24, 70: 48, label: 'QLoRA 4 比特' },
  qlora2: { 7: 4, 14: 8, 30: 16, 70: 24, label: 'QLoRA 2 比特' },
};
const nearestColumn = p => [7, 14, 30, 70].reduce((a, b) => (Math.abs(b - p) < Math.abs(a - p) ? b : a));
// task：infer / lora / qlora / full / train（从头训练按全参数估算）；precision：FP32 / FP16 / BF16 / FP8 / INT8 / INT4。返回总显存（未按卡数切分）。
export function estimateVram({ task, paramsB, precision } = {}) {
  const p = Number(paramsB);
  if (!Number.isFinite(p) || p < 0.1 || p > 2000) return null;
  if (task === 'infer') {
    const bytes = BYTES_PER_PARAM[precision] ?? 2, gb = Math.ceil(p * bytes * 1.2);
    return { totalGB: gb, label: '推理 · ' + (BYTES_PER_PARAM[precision] ? precision : 'FP16/BF16（未写明精度，按 2 字节）'), formula: p + 'B × ' + bytes + ' 字节 × 1.2 ≈ ' + gb + 'GB', source: 'eleuther' };
  }
  const key = task === 'qlora' ? (precision === 'INT8' ? 'qlora8' : 'qlora4') : task === 'lora' ? 'lora' : task === 'full' || task === 'train' ? 'full' : null;
  if (!key) return null;
  const table = FINETUNE_TABLE[key], col = nearestColumn(p), gb = Math.ceil(table[col] * p / col);
  return { totalGB: gb, label: '微调 · ' + table.label, formula: 'LLaMA-Factory 估算表：' + col + 'B ' + table.label + ' ' + table[col] + 'GB' + (col === p ? '' : '，按 ' + p + 'B 等比换算 ≈ ' + gb + 'GB'), source: 'llamaFactory' };
}
// 交给模型的知识库摘要（规则部分）；型号逐个的规格在提示词的型号目录里给出。
export function knowledgeBrief() {
  const arch = sm => ARCH[sm] + '（sm_' + sm + '）';
  return [
    '架构对环境的最低要求：' + Object.entries(ARCH_NEEDS).map(([sm, n]) => arch(sm) + ' CUDA ≥ ' + n.cuda + '、PyTorch ≥ ' + n.torch + (n.soft ? '（低于时只能靠 PTX 即时编译，需实测）' : '')).join('；') + '。',
    '特性：' + Object.values(FEATURE_NEEDS).map(f => f.label).join('；') + '。',
    '旧架构：' + LEGACY_NOTES.cuda13 + '；' + LEGACY_NOTES.cu128 + '。',
    '显存估算：推理 ≈ 参数量(B) × 每参数字节 × 1.2 GB（FP16/BF16 为 2，FP8/INT8 为 1，INT4 为 0.5）；微调参考 LLaMA-Factory：'
      + ['lora', 'qlora4', 'qlora8', 'full'].map(k => FINETUNE_TABLE[k].label + ' ' + [7, 14, 30, 70].map(c => c + 'B ' + FINETUNE_TABLE[k][c] + 'GB').join('、')).join('；') + '；其他大小按最近一档等比换算。',
  ].join('\n');
}
