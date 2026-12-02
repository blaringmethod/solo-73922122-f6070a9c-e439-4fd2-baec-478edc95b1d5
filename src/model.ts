import { msToSamples } from './wav';

/** 剪辑稿中的一个选段：引用源录音上的毫秒区间 [sourceStartMs, sourceEndMs)。 */
export interface Clip {
  id: string;
  sourceStartMs: number;
  sourceEndMs: number;
}

/** 源录音上的人名静音/遮盖区间 [startMs, endMs)。 */
export interface MuteRange {
  id: string;
  person: string;
  startMs: number;
  endMs: number;
}

/**
 * 剪辑稿。改动没有草稿态：每次提交（加入、裁短、调序、删除、
 * 修改静音标记）都立即生效，并触发下载入口失效。
 */
export interface EditDoc {
  clips: Clip[];
  mutes: MuteRange[];
}

/** 生成成片所需的源录音信息。 */
export interface PlanSource {
  sampleRate: number;
  lengthSamples: number;
  durationMs: number;
}

export interface SampleSpan {
  startSample: number;
  endSample: number;
}

export interface ExportPlan {
  sampleRate: number;
  sourceLengthSamples: number;
  sourceDurationMs: number;
  totalSamples: number;
  /** 按成片顺序排列的源样点区间 */
  segments: SampleSpan[];
  /** 排序并合并后的源样点静音区间 */
  muteSpans: SampleSpan[];
  clipCount: number;
}

export class EditError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EditError';
  }
}

const EPSILON_MS = 1e-6;

function checkFinite(value: number, what: string): void {
  if (!Number.isFinite(value)) throw new EditError(`${what}不是有效数字。`);
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

/**
 * 校验客户输入并换算为样点区间。起止毫秒一律向下取整。
 * 区间终点不晚于录音终点时，终点样点会被夹到录音长度，避免浮点误差截掉末样点。
 */
export function validateSourceRange(
  startMs: number,
  endMs: number,
  source: PlanSource,
  what = '选段',
): SampleSpan {
  checkFinite(startMs, `${what}起点`);
  checkFinite(endMs, `${what}终点`);
  if (startMs < 0) throw new EditError(`${what}起点不能小于 0。`);
  if (endMs <= startMs) throw new EditError(`${what}终点必须大于起点。`);
  if (endMs > source.durationMs + EPSILON_MS) {
    throw new EditError(`${what}终点超出录音时长。`);
  }
  const startSample = clamp(msToSamples(startMs, source.sampleRate), 0, source.lengthSamples);
  // 终点贴着录音末尾时直接取到最后一个样点，避免浮点误差少算 1 个样点。
  const endSample = endMs >= source.durationMs - EPSILON_MS
    ? source.lengthSamples
    : clamp(msToSamples(endMs, source.sampleRate), 0, source.lengthSamples);
  if (endSample <= startSample) {
    throw new EditError(`${what}按样点向下取整后不足 1 个样点。`);
  }
  return { startSample, endSample };
}

/** 静音区间允许短于 1 个样点，此时不产生任何遮盖；其他校验同选段。 */
export function muteToSpan(mute: MuteRange, source: PlanSource): SampleSpan | null {
  checkFinite(mute.startMs, '静音区间起点');
  checkFinite(mute.endMs, '静音区间终点');
  if (mute.startMs < 0) throw new EditError('静音区间起点不能小于 0。');
  if (mute.endMs <= mute.startMs) throw new EditError('静音区间终点必须大于起点。');
  if (mute.endMs > source.durationMs + EPSILON_MS) {
    throw new EditError('静音区间终点超出录音时长。');
  }
  const startSample = clamp(msToSamples(mute.startMs, source.sampleRate), 0, source.lengthSamples);
  const endSample = clamp(msToSamples(mute.endMs, source.sampleRate), 0, source.lengthSamples);
  if (endSample <= startSample) return null;
  return { startSample, endSample };
}

function mergeSpans(spans: SampleSpan[]): SampleSpan[] {
  const sorted = [...spans].sort((a, b) => a.startSample - b.startSample);
  const merged: SampleSpan[] = [];
  for (const span of sorted) {
    const last = merged[merged.length - 1];
    if (last && span.startSample <= last.endSample) {
      last.endSample = Math.max(last.endSample, span.endSample);
    } else {
      merged.push({ ...span });
    }
  }
  return merged;
}

/**
 * 把剪辑稿固化成导出计划：选段按显示顺序拼接，静音区间映射到源样点，
 * 排序合并。此处不读取音频数据，只做边界与换算。
 */
export function buildExportPlan(doc: EditDoc, source: PlanSource): ExportPlan {
  if (doc.clips.length === 0) {
    throw new EditError('剪辑稿为空，请先加入至少一个选段。');
  }
  const segments: SampleSpan[] = [];
  let totalSamples = 0;
  for (const clip of doc.clips) {
    const span = validateSourceRange(clip.sourceStartMs, clip.sourceEndMs, source);
    segments.push(span);
    totalSamples += span.endSample - span.startSample;
  }
  if (totalSamples <= 0) throw new EditError('成片长度为 0。');

  const muteSpans: SampleSpan[] = [];
  for (const mute of doc.mutes) {
    const span = muteToSpan(mute, source);
    if (span) muteSpans.push(span);
  }

  return {
    sampleRate: source.sampleRate,
    sourceLengthSamples: source.lengthSamples,
    sourceDurationMs: source.durationMs,
    totalSamples,
    segments,
    muteSpans: mergeSpans(muteSpans),
    clipCount: doc.clips.length,
  };
}

/** 成片时长（毫秒，按样点精确计算）。 */
export function planDurationMs(plan: ExportPlan): number {
  return (plan.totalSamples / plan.sampleRate) * 1000;
}

/**
 * 成片中有多少样点取自遮盖区间（这些样点会写 0，但成片长度不变）。
 * 同一段被多次取用时，每次取用都分别计入。
 */
export function countMutedSamples(plan: ExportPlan): number {
  let count = 0;
  for (const segment of plan.segments) {
    for (const mute of plan.muteSpans) {
      if (mute.endSample <= segment.startSample) continue;
      if (mute.startSample >= segment.endSample) break;
      count += Math.min(segment.endSample, mute.endSample) - Math.max(segment.startSample, mute.startSample);
    }
  }
  return count;
}
