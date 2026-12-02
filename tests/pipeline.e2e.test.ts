import { describe, expect, it } from 'vitest';
import { loadSourceFromBytes } from '../src/audio';
import { buildExportPlan, countMutedSamples, type EditDoc } from '../src/model';
import { renderPlanToWav } from '../src/render';
import { parseWav } from '../src/wav';
import * as fs from 'node:fs';
import * as path from 'node:path';

const samplePath = path.resolve(__dirname, '../sample.wav');
const hasSample = fs.existsSync(samplePath);

describe.runIf(hasSample)('真实 WAV 文件端到端', () => {
  it('载入 sample.wav → 剪辑 → 导出可解析成片', () => {
    const bytes = fs.readFileSync(samplePath);
    const buffer = new Uint8Array(bytes).buffer;
    const loaded = loadSourceFromBytes(buffer, 'sample.wav');
    expect(loaded.sampleRate).toBe(44100);
    expect(loaded.durationMs).toBeCloseTo(3000, 6);
    expect(loaded.samples.length).toBe(44100 * 3);
    // 生成脚本在 0.5–1.0s 处做了静音（值全 0），这里只是确认载入正确。
    const doc: EditDoc = {
      clips: [
        { id: 'a', sourceStartMs: 0, sourceEndMs: 1000 },
        { id: 'b', sourceStartMs: 0, sourceEndMs: 1000 }, // 同段复用
        { id: 'c', sourceStartMs: 2000, sourceEndMs: 2500 },
      ],
      mutes: [{ id: 'm1', person: '张三', startMs: 300, endMs: 600 }],
    };
    const plan = buildExportPlan(doc, {
      sampleRate: loaded.sampleRate,
      lengthSamples: loaded.samples.length,
      durationMs: loaded.durationMs,
    });
    expect(plan.totalSamples).toBe(2 * 44100 + 22050);
    const wav = renderPlanToWav(plan, loaded.samples);
    const out = parseWav(wav);
    expect(out.samples.length).toBe(plan.totalSamples);
    expect(out.durationMs).toBe(2500);

    const muteStart = Math.floor(300 * 44.1);
    const muteEnd = Math.floor(600 * 44.1);
    for (let i = muteStart; i < muteEnd; i++) {
      expect(out.samples[i]).toBe(0);
      expect(out.samples[44100 + i]).toBe(0); // 复用的那份同样遮盖
    }
    // 第二段拷贝与第一段前遮音部分完全一致
    for (let i = 0; i < 44100; i++) expect(out.samples[44100 + i]).toBe(out.samples[i]);
    // 遮盖外（源 250ms，早于 300ms 的静音起点）仍与原声一致
    const audible = Math.floor(250 * 44.1);
    expect(out.samples[audible]).toBe(loaded.samples[audible]);
    // 第三段来自源 2000ms 处
    expect(out.samples[2 * 44100]).toBe(loaded.samples[88200]);
    expect(countMutedSamples(plan)).toBe(2 * (muteEnd - muteStart));
  });
});
