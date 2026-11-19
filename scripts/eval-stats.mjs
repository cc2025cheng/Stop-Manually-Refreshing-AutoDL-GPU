export function medianSeconds(list) {
  const times = list.map(row => row.elapsedMs).filter(ms => Number.isFinite(ms) && ms >= 0).sort((a, b) => a - b);
  if (!times.length) return null;
  const mid = Math.floor(times.length / 2);
  const median = times.length % 2 ? times[mid] : (times[mid - 1] + times[mid]) / 2;
  return Math.round(median / 100) / 10;
}
