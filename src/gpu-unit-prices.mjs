import { REGIONS, GPU_MODEL_MAX_LENGTH } from './config.mjs';
import { gpuKey } from './matching.mjs';

const validPrice = price => Number.isFinite(price) && price > 0;

// 只保存地区、型号、列表单价范围和读取时间。
export function normalizeGpuUnitPrices(value) {
  if (!Array.isArray(value?.regions)) return null;
  const regions = [];
  for (const region of REGIONS) {
    const row = value.regions.find(item => item?.region === region);
    if (!Number.isSafeInteger(row?.checkedAt) || row.checkedAt <= 0 || !Array.isArray(row.models)) continue;
    const models = new Map();
    for (const item of row.models.slice(0, 200)) {
      const model = typeof item?.model === 'string' ? item.model.trim() : '';
      if (!model || model.length > GPU_MODEL_MAX_LENGTH || /[\p{Cc}\u2028\u2029]/u.test(model) || !/[\p{L}\p{N}]/u.test(model)) continue;
      if (!validPrice(item.min) || !validPrice(item.max) || item.min > item.max) continue;
      const key = gpuKey(model);
      if (!models.has(key)) models.set(key, { model, min: item.min, max: item.max });
    }
    if (models.size) regions.push({ region, checkedAt: row.checkedAt, models: [...models.values()] });
  }
  return regions.length ? { regions } : null;
}

export function summarizeGpuUnitPrices(hosts, models) {
  const prices = new Map();
  for (const host of hosts) {
    const key = gpuKey(host.gpuModel), model = models.get(key);
    if (!model || !validPrice(host.price)) continue;
    const range = prices.get(key);
    if (range) {
      range.min = Math.min(range.min, host.price);
      range.max = Math.max(range.max, host.price);
    } else prices.set(key, { model, min: host.price, max: host.price });
  }
  return [...prices.values()];
}
