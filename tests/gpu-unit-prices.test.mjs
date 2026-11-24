import test from 'node:test';
import assert from 'node:assert/strict';
import { parseListedUnitPrice } from '../src/adapters/dom.mjs';
import { normalizeGpuUnitPrices, summarizeGpuUnitPrices } from '../src/gpu-unit-prices.mjs';
import { gpuKey } from '../src/matching.mjs';

const models = new Map(['RTX 4090', 'RTX 4090D'].map(model => [gpuKey(model), model]));

test('单卡价格只从标记好的价格格读取，金额不清楚时留空', () => {
  const cells = ['RTX 4090D', 'CPU：合成\nRTX 4090', '磁盘 ¥98/时'];
  assert.deepEqual(parseListedUnitPrice({ cells }, models), { gpuModel: 'RTX 4090D', price: null });
  assert.deepEqual(parseListedUnitPrice({ cells, priceText: '原价：￥9.00/时 现价：¥1.875 ／卡／小时' }, models), { gpuModel: 'RTX 4090D', price: 1.875 });
  assert.equal(parseListedUnitPrice({ cells, priceText: '¥3.1/时 ¥1.875/时' }, models).price, null);
  assert.equal(parseListedUnitPrice({ cells, priceText: '¥2.1/天' }, models).price, null);
  assert.equal(parseListedUnitPrice({ cells: [...cells, 'RTX 4090'], priceText: '¥1.875/小时' }, models).gpuModel, '');
});

test('GPU 单价缓存只保留有效地区和精确型号价格范围', () => {
  const range = summarizeGpuUnitPrices([
    { gpuModel: 'RTX 4090', price: 2.1 }, { gpuModel: 'RTX 4090', price: 1.9 },
    { gpuModel: 'RTX 4090D', price: 1.8 }, { gpuModel: 'RTX 4090D', price: null },
    { gpuModel: 'RTX 4090 48GB', price: 1.1 }, { gpuModel: 'RTX 4090', price: 0 },
  ], models);
  assert.deepEqual(range, [{ model: 'RTX 4090', min: 1.9, max: 2.1 }, { model: 'RTX 4090D', min: 1.8, max: 1.8 }]);
  const valid = { region: '北京B区', checkedAt: 1767000000000, models: range };
  assert.deepEqual(normalizeGpuUnitPrices({ regions: [
    { ...valid, region: '合成未知地区' },
    { ...valid, region: '佛山区', checkedAt: -1 },
    { ...valid, models: [...range, { model: 'RTX 5090', min: 3, max: 2 }, { model: '\n坏\u0000值', min: 2, max: 3 }] },
  ] }), { regions: [valid] });
});
