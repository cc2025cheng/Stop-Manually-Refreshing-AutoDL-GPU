import test from 'node:test';
import assert from 'node:assert/strict';
import { collectProjectFiles, redactProjectText, PROJECT_TEXT_LIMIT } from '../public/project-files.js';

const file = (name, content, extra = {}) => ({ name: name.split('/').at(-1), webkitRelativePath: 'demo/' + name,
  size: Buffer.byteLength(content), text: async () => content, ...extra });
const forbidden = name => file(name, '', { text: async () => { assert.fail('不应读取 ' + name); } });

test('文件夹：整理依赖、配置和代码，保留相对路径及原始行号；不需要 README', async () => {
  const out = await collectProjectFiles([
    file('src/infer.py', 'import torch\n\nmodel = AutoModel.from_pretrained("demo-7b", torch_dtype=torch.bfloat16)'),
    file('configs/model.json', '{\n "model_type": "llama",\n "hidden_size": 4096\n}'),
    file('requirements.txt', 'torch==2.1.0\ntransformers>=4.40'),
  ]);
  assert.equal(out.stats.used, 3); assert.match(out.text, /【文件 "requirements.txt"】\nL1: torch==2.1.0/);
  assert.match(out.text, /【文件 "src\/infer.py"】\nL1: import torch\nL2: \nL3: model = AutoModel.from_pretrained/);
  assert.equal(out.text.includes('demo/src/'), false); assert.ok(out.files.some(f => f.path === 'configs/model.json' && f.lines === 'L1–L4'));
});
test('文件夹：忽略运行资料、凭据、依赖目录、数据和缓存，权重只用名称与大小', async () => {
  const hidden = ['.runtime/state.json', '.runtime-macos/state.json', '.runtime-macos/browser-profile/config.json', '.git/config', '.env', '.env.local', '.ssh/id_rsa', '.aws/config', 'credentials.json',
    'browser-profile/config.json', 'node_modules/pkg/run.js', '.venv/main.py', 'datasets/train.py', 'output/config.json', '.cache/config.json'];
  const out = await collectProjectFiles([file('requirements.txt', 'torch==2.1.0'), ...hidden.map(forbidden),
    file('models/model.safetensors', '', { size: 14000000000, text: async () => assert.fail('不能读取权重正文') })]);
  assert.equal(out.stats.read, 1); assert.equal(out.stats.used, 1); assert.equal(out.stats.weightCount, 1);
  assert.match(out.text, /14000000000 字节（未读取正文/); assert.equal(out.text.includes('state.json'), false);
  assert.equal(out.stats.skipped, hidden.length);
});
test('文件夹：选择被排除目录本身、异常路径或只有无关文件时不读取内容并提示补资料', async () => {
  for (const webkitRelativePath of ['.runtime/config.json', 'demo/../config.json', '/demo/config.json', 'C:/demo/config.json', 'demo/src/evil\nconfig.json']) {
    await assert.rejects(collectProjectFiles([file('config.json', '', { webkitRelativePath, text: async () => assert.fail('异常路径不应读取') })]), /没有找到/);
  }
  await assert.rejects(collectProjectFiles([forbidden('photo.png')]), /没有找到/);
});
test('文件夹：本地隐藏常见密钥、密码、Cookie 和私钥，保留运行条件和原行号', async () => {
  const content = 'torch==2.1.0\napi_key="synthetic-private-value"\nAuthorization: Bearer synthetic-bearer\n' +
    'password: synthetic-password\nCookie: synthetic-cookie\nendpoint="https://name:synthetic-pass@example.test/api"\n' +
    'value="sk-synthetic-secret-1234567890"\n-----BEGIN PRIVATE KEY-----\nsynthetic-private-body\n-----END PRIVATE KEY-----\ntransformers>=4.40';
  const redacted = redactProjectText(content);
  for (const secret of ['synthetic-private-value', 'synthetic-bearer', 'synthetic-password', 'synthetic-cookie', 'synthetic-pass', 'synthetic-secret-1234567890', 'synthetic-private-body']) assert.equal(redacted.includes(secret), false, secret);
  const out = await collectProjectFiles([file('requirements.txt', content)]);
  assert.match(out.text, /L1: torch==2.1.0/); assert.match(out.text, /L11: transformers>=4.40/);
});
test('文件夹：带前缀的凭据和 YAML 多行值不会进入预览，同行 CUDA 与原行号保留', async () => {
  const out = await collectProjectFiles([
    file('Dockerfile', 'FROM example.test/cuda:12.8\nENV DB_PASSWORD synthetic-db\nENV NPM_TOKEN=synthetic-npm'),
    file('configs/app.json', '{"clientSecret":"synthetic-\\\"quoted","cuda":"12.8"}'),
    file('compose.yaml', 'AWS_SECRET_ACCESS_KEY: synthetic-cloud\nAPP_TOKEN: |-\n  synthetic-first-line\n  synthetic-second-line\npython: 3.12'),
  ]);
  assert.doesNotMatch(out.text, /synthetic-/);
  assert.match(out.text, /L1: FROM example\.test\/cuda:12\.8/);
  assert.match(out.text, /L1: .*"cuda":"12\.8"/);
  assert.match(out.text, /L5: python: 3\.12/);
});
test('文件夹：长说明只摘相关内容，末尾的关键依赖不会被前面无关正文挤掉', async () => {
  const out = await collectProjectFiles([file('README.md', '# Demo\n' + 'ordinary explanation\n'.repeat(2000) + '\nInference needs 24GB VRAM.'),
    file('requirements.txt', 'unused-package\n'.repeat(1200) + 'torch==2.1.0')]);
  assert.match(out.text, /Inference needs 24GB VRAM/); assert.match(out.text, /torch==2.1.0/);
  assert.ok(out.stats.partial >= 2); assert.ok(out.files.find(f => f.path === 'README.md').lines.includes('L2003'));
  assert.ok(out.text.length <= PROJECT_TEXT_LIMIT);
});
test('文件夹：过大文件不读，二进制与读取失败不会中断其他资料整理', async () => {
  const out = await collectProjectFiles([file('requirements.txt', 'torch==2.1.0'),
    file('configs/large.json', '', { size: 98305, text: async () => assert.fail('过大文件不应读取') }),
    file('configs/binary.json', '\0binary'), file('configs/broken.json', '', { text: async () => { throw Error('synthetic'); } })]);
  assert.equal(out.stats.tooLarge, 1); assert.equal(out.stats.unreadable, 1); assert.equal(out.stats.used, 1); assert.equal(out.stats.skipped, 1);
});
test('文件夹：总资料与读取次数有上限，顺序变化不会改变整理结果', async () => {
  const files = Array.from({ length: 60 }, (_, i) => file('configs/model-' + String(i).padStart(2, '0') + '.json', 'torch version 2.1.0\n'.repeat(200)));
  const out = await collectProjectFiles(files), reversed = await collectProjectFiles([...files].reverse());
  assert.ok(out.text.length <= PROJECT_TEXT_LIMIT); assert.ok(out.stats.read <= 48); assert.ok(out.stats.skipped > 0); assert.ok(out.stats.partial > 0);
  assert.equal(out.text, reversed.text); assert.deepEqual(out.stats, reversed.stats);
});


test('文件夹：超过一万个依赖和数据文件时，仍能整理末尾的项目资料且不读取排除文件', async () => {
  const omitted = Array.from({ length: 12000 }, (_, i) => forbidden(i % 2 ? 'node_modules/pkg-' + i + '/main.js' : 'data/item-' + i + '.json'));
  const out = await collectProjectFiles([...omitted, file('requirements.txt', 'torch==2.1.0'), file('src/infer.py', 'import torch')]);
  assert.equal(out.stats.selected, 12002); assert.equal(out.stats.skipped, 12000);
  assert.equal(out.stats.read, 2); assert.equal(out.stats.used, 2);
  assert.match(out.text, /torch==2\.1\.0/); assert.match(out.text, /src\/infer\.py/);
  assert.equal(out.text.includes('node_modules/'), false); assert.equal(out.text.includes('data/item-'), false);
});
test('文件夹：超过一万个候选文件仍优先整理末尾的依赖和说明，读取量及预览长度不增加', async () => {
  const files = Array.from({ length: 12000 }, (_, i) => file('src/module-' + String(i).padStart(5, '0') + '.py', 'import torch'));
  files.push(file('requirements.txt', 'torch==2.1.0'), file('README.md', 'Inference needs 24GB VRAM.'));
  const out = await collectProjectFiles(files), reversed = await collectProjectFiles([...files].reverse());
  assert.equal(out.stats.selected, 12002); assert.equal(out.stats.read, 48); assert.equal(out.stats.used, 48);
  assert.equal(out.files[0].path, 'requirements.txt'); assert.equal(out.files[1].path, 'README.md');
  assert.ok(out.text.length <= PROJECT_TEXT_LIMIT); assert.ok(out.stats.skipped > 0);
  assert.equal(out.text, reversed.text); assert.deepEqual(out.stats, reversed.stats);
});


test('文件夹：无扩展名 README 和 Compose 配置能进入预览', async () => {
  const out = await collectProjectFiles([
    file('README', 'Inference needs 24GB VRAM.'),
    file('compose.yaml', 'services:\n  demo:\n    image: example.test/cuda:12.4\n    gpu: all'),
    file('docker-compose.gpu.yml', 'image: example.test/torch:2.7'),
  ]);
  assert.equal(out.stats.used, 3);
  assert.match(out.text, /【文件 "README"】/);
  assert.match(out.text, /example\.test\/cuda:12\.4/);
  assert.match(out.text, /example\.test\/torch:2\.7/);
});
test('文件夹：仅使用 Notebook 中有关的源码与说明，保留单元格和行号', async () => {
  const notebook = { nbformat: 4, metadata: { ignored: 'synthetic-metadata' }, cells: [
    { cell_type: 'markdown', source: ['Inference needs 24GB VRAM.'], attachments: { ignored: 'synthetic-attachment' } },
    { cell_type: 'code', source: 'import torch\napi_key="synthetic-notebook-key"', outputs: [{ text: 'synthetic-output with CUDA 11.8' }] },
    { cell_type: 'raw', source: 'synthetic-raw with GPU' },
    { cell_type: 'markdown', source: 'synthetic-unrelated' },
  ] };
  const out = await collectProjectFiles([
    file('demo.ipynb', JSON.stringify(notebook)), file('invalid.ipynb', 'broken'),
    forbidden('.ipynb_checkpoints/demo-checkpoint.ipynb'),
  ]);
  assert.equal(out.stats.used, 1);
  assert.equal(out.stats.partial, 1);
  assert.equal(out.stats.skipped, 2);
  assert.deepEqual(out.files.map(f => f.lines), ['单元格 1 L1、单元格 2 L1–L2']);
  assert.match(out.text, /L1: Inference needs 24GB VRAM/);
  assert.match(out.text, /L1: import torch/);
  assert.match(out.text, /L2: api_key= \[已隐藏\]/);
  assert.doesNotMatch(out.text, /synthetic-(?:metadata|attachment|output|raw|unrelated|notebook-key)/);
});
