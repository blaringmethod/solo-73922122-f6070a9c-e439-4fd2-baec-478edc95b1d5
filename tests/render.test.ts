import { describe, expect, it } from 'vitest';
import { buildExportPlan, type EditDoc, type PlanSource } from '../src/model';
import { renderPlan, renderPlanToWav, renderPlanToWavAsync } from '../src/render';
import { parseWav } from '../src/wav';

const SR = 48000;
const source: PlanSource = { sampleRate: SR, lengthSamples: SR * 2, durationMs: 2000 };

function ramp(length: number): Int16Array {
  const samples = new Int16Array(length);
  for (let i = 0; i < length; i++) samples[i] = ((i * 7) % 30000) + 1;
  return samples;
}

const samples = ramp(SR * 2);

function planFor(doc: EditDoc) {
  return buildExportPlan(doc, source);
}

describe('renderPlanToWavAsync', () => {
  it('与同步渲染结果逐字节一致', async () => {
    const plan = planFor({
      clips: [
        { id: 'a', sourceStartMs: 120.5, sourceEndMs: 880.25 },
        { id: 'b', sourceStartMs: 120.5, sourceEndMs: 880.25 },
        { id: 'c', sourceStartMs: 1500, sourceEndMs: 2000 },
      ],
      mutes: [
        { id: 'm1', person: '甲', startMs: 200, endMs: 300 },
        { id: 'm2', person: '乙', startMs: 1700, endMs: 1800 },
      ],
    });
    const sync = new Uint8Array(renderPlanToWav(plan, samples));
    const async_ = await renderPlanToWavAsync(plan, samples, { chunkSamples: 1000, yieldToHost: async () => {} });
    expect(async_).not.toBeNull();
    expect(Array.from(async_!)).toEqual(Array.from(sync));
    expect(Array.from(renderPlan(plan, samples))).toEqual(
      Array.from(parseWav(sync.buffer as ArrayBuffer).samples),
    );
  });

  it('取消后返回 null，不交付半成品', async () => {
    const plan = planFor({
      clips: [{ id: 'a', sourceStartMs: 0, sourceEndMs: 2000 }],
      mutes: [],
    });
    let calls = 0;
    const result = await renderPlanToWavAsync(plan, samples, {
      chunkSamples: 1000,
      isCancelled: () => ++calls > 2,
      yieldToHost: async () => {},
    });
    expect(result).toBeNull();
  });

  it('进度回调覆盖 0 → 100%', async () => {
    const plan = planFor({
      clips: [{ id: 'a', sourceStartMs: 0, sourceEndMs: 500 }],
      mutes: [],
    });
    const progress: number[] = [];
    await renderPlanToWavAsync(plan, samples, {
      chunkSamples: 2000,
      onProgress: (done, total) => progress.push(done / total),
      yieldToHost: async () => {},
    });
    expect(progress.at(-1)).toBe(1);
    expect(progress.every((p) => p > 0 && p <= 1)).toBe(true);
    expect(progress.length).toBeGreaterThan(1);
  });

  it('跨块边界仍正确遮盖（遮盖区间落在块中间）', async () => {
    const plan = planFor({
      clips: [{ id: 'a', sourceStartMs: 0, sourceEndMs: 1000 }],
      mutes: [{ id: 'm', person: '甲', startMs: 400, endMs: 600 }],
    });
    const bytes = await renderPlanToWavAsync(plan, samples, {
      chunkSamples: 1000, // 块边界与遮盖边界错开
      yieldToHost: async () => {},
    });
    const parsed = parseWav(bytes!.buffer as ArrayBuffer);
    const muteStart = Math.floor((400 * SR) / 1000);
    const muteEnd = Math.floor((600 * SR) / 1000);
    for (let i = 0; i < parsed.samples.length; i++) {
      if (i >= muteStart && i < muteEnd) expect(parsed.samples[i]).toBe(0);
      else expect(parsed.samples[i]).toBe(samples[i]);
    }
  });

  it('样点不足时抛错', async () => {
    const plan = planFor({ clips: [{ id: 'a', sourceStartMs: 0, sourceEndMs: 100 }], mutes: [] });
    await expect(renderPlanToWavAsync(plan, new Int16Array(10))).rejects.toThrow(/不一致/);
  });
});
