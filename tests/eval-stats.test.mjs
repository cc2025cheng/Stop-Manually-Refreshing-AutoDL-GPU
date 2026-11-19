import test from 'node:test';
import assert from 'node:assert/strict';
import { medianSeconds } from '../scripts/eval-stats.mjs';

test('评测中位数取中间两项的平均，忽略未计时记录', () => {
  assert.equal(medianSeconds([{ elapsedMs: 5000 }, {}, { elapsedMs: 1000 }]), 3);
  assert.equal(medianSeconds([{ elapsedMs: 5000 }, { elapsedMs: 2000 }, { elapsedMs: 1000 }]), 2);
  assert.equal(medianSeconds([{ elapsedMs: 0 }, { elapsedMs: null }]), 0);
  assert.equal(medianSeconds([{}, { elapsedMs: null }, { elapsedMs: NaN }]), null);
});
