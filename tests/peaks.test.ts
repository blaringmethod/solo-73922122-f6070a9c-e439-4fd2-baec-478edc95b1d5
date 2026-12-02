import { describe, expect, it } from 'vitest';
import { computePeaksSync } from '../src/peaks';

describe('computePeaksSync', () => {
  it('压缩到固定桶数并保留正负峰值', () => {
    const samples = new Int16Array(1000);
    for (let i = 0; i < 500; i++) samples[i] = 16384;
    for (let i = 500; i < 1000; i++) samples[i] = -16384;
    const peaks = computePeaksSync(samples, 10);
    expect(peaks.buckets).toBe(10);
    expect(peaks.max[0]).toBeCloseTo(0.5, 5);
    expect(peaks.min[9]).toBeCloseTo(-0.5, 5);
  });

  it('空样点得到全零峰值', () => {
    const peaks = computePeaksSync(new Int16Array(0), 8);
    expect(Array.from(peaks.max)).toEqual(new Array(8).fill(0));
    expect(Array.from(peaks.min)).toEqual(new Array(8).fill(0));
  });
});
