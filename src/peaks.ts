/**
 * 波形峰值金字塔：把任意长度的样点压缩到固定桶数，供时间轴绘制。
 * 一次性预计算，避免每次重绘都扫描整段录音。
 */
export interface Peaks {
  buckets: number;
  /** 每桶最小值，归一化到 [-1, 1] */
  min: Float32Array;
  /** 每桶最大值，归一化到 [-1, 1] */
  max: Float32Array;
}

/** 同步版本（测试用）：整段扫描，不做让出。 */
export function computePeaksSync(samples: Int16Array, buckets = 3000): Peaks {
  const min = new Float32Array(buckets);
  const max = new Float32Array(buckets);
  const length = samples.length;
  if (length === 0) return { buckets, min, max };
  const per = length / buckets;
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * per);
    const end = Math.min(length, Math.max(start + 1, Math.floor((b + 1) * per)));
    let lo = 32767;
    let hi = -32768;
    for (let i = start; i < end; i++) {
      const v = samples[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    min[b] = Math.max(-1, lo / 32768);
    max[b] = Math.min(1, hi / 32768);
  }
  return { buckets, min, max };
}

/** 异步版本：分块扫描并让出主线程，避免大文件载入后界面卡死。 */
export async function computePeaks(
  samples: Int16Array,
  buckets = 3000,
  options: { onProgress?: (done: number, total: number) => void; yieldToHost?: () => Promise<void> } = {},
): Promise<Peaks> {
  const { onProgress, yieldToHost = () => new Promise<void>((r) => setTimeout(r, 0)) } = options;
  const min = new Float32Array(buckets);
  const max = new Float32Array(buckets);
  const length = samples.length;
  if (length === 0) return { buckets, min, max };
  const per = length / buckets;
  let scanned = 0;
  let sinceYield = 0;
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * per);
    const end = Math.min(length, Math.max(start + 1, Math.floor((b + 1) * per)));
    let lo = 32767;
    let hi = -32768;
    for (let i = start; i < end; i++) {
      const v = samples[i];
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    if (start < length) {
      min[b] = Math.max(-1, lo / 32768);
      max[b] = Math.min(1, hi / 32768);
    }
    scanned = end;
    sinceYield += end - start;
    if (sinceYield >= 8_000_000) {
      sinceYield = 0;
      onProgress?.(scanned, length);
      await yieldToHost();
    }
  }
  onProgress?.(length, length);
  return { buckets, min, max };
}
