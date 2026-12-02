/** 毫秒 → 「h:mm:ss.mmm」或「m:ss.mmm」 */
export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const total = Math.round(ms);
  const hours = Math.floor(total / 3_600_000);
  const minutes = Math.floor((total % 3_600_000) / 60_000);
  const seconds = Math.floor((total % 60_000) / 1000);
  const millis = total % 1000;
  const tail = `${String(seconds).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${tail}`;
  return `${minutes}:${tail}`;
}

/** 毫秒读数，保留至多 3 位小数，去掉无意义的尾零。 */
export function formatMsValue(ms: number): string {
  if (!Number.isFinite(ms)) return '—';
  const fixed = ms.toFixed(3).replace(/\.?0+$/, '');
  return fixed;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[unit]}`;
}

export function formatNumber(n: number): string {
  return n.toLocaleString('zh-CN');
}

/** 解析用户输入的毫秒数；空串、非数字一律拒绝。 */
export function parseMsInput(raw: string, label: string): number {
  const text = raw.trim();
  if (text === '') throw new Error(`${label}不能为空。`);
  const value = Number(text);
  if (!Number.isFinite(value)) throw new Error(`${label}必须是数字。`);
  return value;
}

export function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction)) return '0%';
  return `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
}
