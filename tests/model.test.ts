import { describe, expect, it } from 'vitest';
import {
  EditError,
  buildExportPlan,
  countMutedSamples,
  planDurationMs,
  validateSourceRange,
  type EditDoc,
  type PlanSource,
} from '../src/model';
import { renderPlan, renderPlanToWav } from '../src/render';
import { msToSamples } from '../src/wav';
import { parseWav } from '../src/wav';

const SR = 44100;
const source: PlanSource = { sampleRate: SR, lengthSamples: SR, durationMs: 1000 };

function ramp(length: number): Int16Array {
  const samples = new Int16Array(length);
  for (let i = 0; i < length; i++) samples[i] = i + 1; // 非零，便于验证遮盖
  return samples;
}

describe('buildExportPlan', () => {
  it('起止毫秒向下取整为样点', () => {
    const doc: EditDoc = {
      clips: [{ id: 'a', sourceStartMs: 1.5, sourceEndMs: 10.9 }],
      mutes: [],
    };
    const plan = buildExportPlan(doc, source);
    expect(plan.segments[0]).toEqual({ startSample: 66, endSample: 480 });
    expect(plan.totalSamples).toBe(414);
  });

  it('同一段多次取用各自独立计入', () => {
    const doc: EditDoc = {
      clips: [
        { id: 'a', sourceStartMs: 100, sourceEndMs: 200 },
        { id: 'b', sourceStartMs: 100, sourceEndMs: 200 },
        { id: 'c', sourceStartMs: 100, sourceEndMs: 200 },
      ],
      mutes: [],
    };
    const plan = buildExportPlan(doc, source);
    expect(plan.segments).toHaveLength(3);
    expect(plan.totalSamples).toBe(3 * 4410);
  });

  it('终点等于录音时长时不截掉最后一个样点', () => {
    const plan = buildExportPlan(
      { clips: [{ id: 'a', sourceStartMs: 0, sourceEndMs: source.durationMs }], mutes: [] },
      source,
    );
    expect(plan.segments[0].endSample).toBe(SR);
    expect(plan.totalSamples).toBe(SR);
  });

  it('拒绝零长、负数、越界区间', () => {
    expect(() =>
      buildExportPlan({ clips: [{ id: 'a', sourceStartMs: 500, sourceEndMs: 500 }], mutes: [] }, source),
    ).toThrow(EditError);
    expect(() =>
      buildExportPlan({ clips: [{ id: 'a', sourceStartMs: -1, sourceEndMs: 500 }], mutes: [] }, source),
    ).toThrow(/不能小于 0/);
    expect(() =>
      buildExportPlan({ clips: [{ id: 'a', sourceStartMs: 0, sourceEndMs: 1001 }], mutes: [] }, source),
    ).toThrow(/超出录音时长/);
    expect(() => buildExportPlan({ clips: [], mutes: [] }, source)).toThrow(/为空/);
  });

  it('不足 1 个样点的区间被拒绝', () => {
    // 44.1k 下 0.001 ms → 0 样点
    expect(() => validateSourceRange(0, 0.02, source)).toThrow(/不足 1 个样点/);
  });

  it('静音区间排序合并，短于 1 样点的静音忽略', () => {
    const plan = buildExportPlan(
      {
        clips: [{ id: 'a', sourceStartMs: 0, sourceEndMs: 1000 }],
        mutes: [
          { id: 'm1', person: '甲', startMs: 200, endMs: 300 },
          { id: 'm2', person: '乙', startMs: 250, endMs: 400 },
          { id: 'm3', person: '丙', startMs: 800, endMs: 850 },
          { id: 'm4', person: '丁', startMs: 900, endMs: 900.01 },
        ],
      },
      source,
    );
    expect(plan.muteSpans).toHaveLength(2);
    expect(plan.muteSpans[0]).toEqual({ startSample: 8820, endSample: 17640 });
    expect(plan.muteSpans[1]).toEqual({ startSample: 35280, endSample: 37485 });
  });
});

describe('renderPlan：遮盖写 0、时长不变', () => {
  const samples = ramp(SR);

  function makePlan(mutes: EditDoc['mutes'], clips: EditDoc['clips']) {
    return buildExportPlan({ clips, mutes }, source);
  }

  it('静音区间内样点写 0，其余保持原值', () => {
    const plan = makePlan(
      [{ id: 'm', person: '张三', startMs: 100, endMs: 200 }],
      [{ id: 'a', sourceStartMs: 0, sourceEndMs: 300 }],
    );
    const out = renderPlan(plan, samples);
    expect(out.length).toBe(plan.totalSamples);
    expect(out.length).toBe(Math.floor(0.3 * SR));
    // 0..100ms 原样
    expect(out[0]).toBe(1);
    expect(out[msToSamples(100, SR)]).toBe(0);
    expect(out[msToSamples(199.9, SR)]).toBe(0);
    // 200ms 之后恢复
    expect(out[msToSamples(200, SR)]).toBe(samples[msToSamples(200, SR)]);
  });

  it('成片时长照旧：遮盖不缩短输出', () => {
    const withoutMute = makePlan([], [{ id: 'a', sourceStartMs: 0, sourceEndMs: 1000 }]);
    const withMute = makePlan(
      [
        { id: 'm1', person: '甲', startMs: 0, endMs: 400 },
        { id: 'm2', person: '乙', startMs: 600, endMs: 1000 },
      ],
      [{ id: 'a', sourceStartMs: 0, sourceEndMs: 1000 }],
    );
    const a = renderPlan(withoutMute, samples);
    const b = renderPlan(withMute, samples);
    expect(b.length).toBe(a.length);
    expect(b.every((v, i) => (i < msToSamples(400, SR) || i >= msToSamples(600, SR) ? v === 0 : v === a[i]))).toBe(true);
  });

  it('同一段复用：每次取用都在遮盖区间写 0', () => {
    const clip = { sourceStartMs: 90, sourceEndMs: 210 };
    const plan = makePlan(
      [{ id: 'm', person: '张三', startMs: 100, endMs: 200 }],
      [
        { id: 'a', ...clip },
        { id: 'b', ...clip },
      ],
    );
    const out = renderPlan(plan, samples);
    expect(out.length).toBe(2 * 120 * 44.1);
    // 源起点 90ms、终点 210ms；遮盖 100–200ms。
    // 选段内相对 10ms 起静音，相对 110ms 恢复有声。
    const mutedStart = msToSamples(100, SR) - msToSamples(90, SR);
    const mutedEnd = msToSamples(200, SR) - msToSamples(90, SR);
    expect(out[0]).toBe(samples[msToSamples(90, SR)]);
    expect(out[mutedStart]).toBe(0);
    expect(out[mutedEnd - 1]).toBe(0);
    expect(out[mutedEnd]).toBe(samples[msToSamples(200, SR)]);
    // 第二份完全复现同样的遮盖形态
    const half = 9261 - 3969;
    expect(out[half]).toBe(out[0]);
    expect(out[half + mutedStart]).toBe(0);
    expect(out[half + mutedEnd]).toBe(out[mutedEnd]);
  });

  it('复用段 + 只取遮盖区：整段写 0 但长度保留', () => {
    const plan = makePlan(
      [{ id: 'm', person: '张三', startMs: 100, endMs: 200 }],
      [{ id: 'a', sourceStartMs: 100, sourceEndMs: 200 }],
    );
    const out = renderPlan(plan, samples);
    expect(out.length).toBe(msToSamples(100, SR));
    expect(out.every((v) => v === 0)).toBe(true);
  });

  it('调序后输出按新顺序排列', () => {
    const plan = makePlan(
      [],
      [
        { id: 'b', sourceStartMs: 200, sourceEndMs: 300 },
        { id: 'a', sourceStartMs: 0, sourceEndMs: 100 },
      ],
    );
    const out = renderPlan(plan, samples);
    expect(out[0]).toBe(samples[msToSamples(200, SR)]);
    const boundary = msToSamples(100, SR);
    expect(out[boundary]).toBe(samples[0]);
  });

  it('计数遮盖样点：复用两次分别计入', () => {
    const plan = makePlan(
      [{ id: 'm', person: '张三', startMs: 100, endMs: 200 }],
      [
        { id: 'a', sourceStartMs: 90, sourceEndMs: 210 },
        { id: 'b', sourceStartMs: 90, sourceEndMs: 210 },
      ],
    );
    expect(countMutedSamples(plan)).toBe(2 * msToSamples(100, SR));
  });

  it('渲染成可解析 WAV，时长与计划一致', () => {
    const plan = makePlan(
      [{ id: 'm', person: '张三', startMs: 100, endMs: 200 }],
      [
        { id: 'a', sourceStartMs: 0, sourceEndMs: 100 },
        { id: 'b', sourceStartMs: 0, sourceEndMs: 100 },
      ],
    );
    const wav = renderPlanToWav(plan, samples);
    const parsed = parseWav(wav);
    expect(parsed.sampleRate).toBe(SR);
    expect(parsed.samples.length).toBe(plan.totalSamples);
    expect(parsed.durationMs).toBeCloseTo(planDurationMs(plan), 6);
  });

  it('样点数与计划不一致时拒绝渲染', () => {
    const plan = makePlan([], [{ id: 'a', sourceStartMs: 0, sourceEndMs: 1000 }]);
    expect(() => renderPlan(plan, new Int16Array(10))).toThrow(/不一致/);
  });
});
