import type { ExportPlan } from './model';
import { encodePcm16LE, encodeWavHeader } from './wav';

/**
 * 按计划从源样点生成成片。
 *
 * - 选段按顺序拷贝；同一段可反复取用（每次都独立拷贝）。
 * - 成片样点若落在任何静音区间内，一律写 0；成片长度不变。
 * - 静音只按源样点判定，与选段是第几次复用无关。
 */
export function renderPlan(plan: ExportPlan, sourceSamples: Int16Array): Int16Array {
  if (sourceSamples.length < plan.sourceLengthSamples) {
    throw new Error('源录音样点数与导出计划不一致。');
  }
  const out = new Int16Array(plan.totalSamples);
  const mutes = plan.muteSpans;
  let write = 0;

  for (const segment of plan.segments) {
    // 每个选段都从静音表头开始查找（段可以任意调序、重复取用）。
    let muteIndex = 0;
    for (let s = segment.startSample; s < segment.endSample; s++) {
      while (muteIndex < mutes.length && mutes[muteIndex].endSample <= s) muteIndex++;
      const muted = muteIndex < mutes.length && mutes[muteIndex].startSample <= s;
      out[write++] = muted ? 0 : sourceSamples[s];
    }
  }
  if (write !== plan.totalSamples) {
    throw new Error(`成片长度不符：写入 ${write}，计划 ${plan.totalSamples}。`);
  }
  return out;
}

/** 渲染成片并编码为 WAV 字节。 */
export function renderPlanToWav(plan: ExportPlan, sourceSamples: Int16Array): ArrayBuffer {
  const rendered = renderPlan(plan, sourceSamples);
  const dataBytes = rendered.length * 2;
  const out = new Uint8Array(44 + dataBytes);
  out.set(encodeWavHeader(plan.sampleRate, dataBytes), 0);
  out.set(encodePcm16LE(rendered), 44);
  return out.buffer;
}

/** 分块转码进度回调。 */
export type ProgressFn = (writtenSamples: number, totalSamples: number) => void;
/** 取消检查：返回 true 表示放弃本次生成。 */
export type CancelFn = () => boolean;

/**
 * 在浏览器中分块生成 WAV，每块之间让出主线程，期间界面仍可继续编辑。
 *
 * 返回的 Uint8Array 是完整 WAV。若 `isCancelled()` 在让出期间变为 true，
 * 生成器直接结束并返回 null，绝不交付半成品。
 */
export async function renderPlanToWavAsync(
  plan: ExportPlan,
  sourceSamples: Int16Array,
  options: { onProgress?: ProgressFn; isCancelled?: CancelFn; chunkSamples?: number; yieldToHost?: () => Promise<void> } = {},
): Promise<Uint8Array | null> {
  const { onProgress, isCancelled, chunkSamples = 480_000, yieldToHost = yieldToEventLoop } = options;
  if (sourceSamples.length < plan.sourceLengthSamples) {
    throw new Error('源录音样点数与导出计划不一致。');
  }

  const dataBytes = plan.totalSamples * 2;
  const wav = new Uint8Array(44 + dataBytes);
  wav.set(encodeWavHeader(plan.sampleRate, dataBytes), 0);
  // 44 字节头之后是 2 字节对齐的样点区，小端机器上可直接用 Int16Array 视图写入。
  const hostIsLittleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
  const data = hostIsLittleEndian ? new Int16Array(wav.buffer, 44, plan.totalSamples) : null;
  const dataView = hostIsLittleEndian ? null : new DataView(wav.buffer, 44, dataBytes);

  const mutes = plan.muteSpans;
  let write = 0;

  for (const segment of plan.segments) {
    let muteIndex = 0;
    for (let s = segment.startSample; s < segment.endSample; s++) {
      while (muteIndex < mutes.length && mutes[muteIndex].endSample <= s) muteIndex++;
      const muted = muteIndex < mutes.length && mutes[muteIndex].startSample <= s;
      const value = muted ? 0 : sourceSamples[s];
      if (data) data[write] = value;
      else dataView!.setInt16(write * 2, value, true);
      write++;
      if (write % chunkSamples === 0) {
        onProgress?.(write, plan.totalSamples);
        await yieldToHost();
        if (isCancelled?.()) return null;
      }
    }
  }

  if (isCancelled?.()) return null;
  if (write !== plan.totalSamples) {
    throw new Error(`成片长度不符：写入 ${write}，计划 ${plan.totalSamples}。`);
  }
  onProgress?.(write, plan.totalSamples);
  return wav;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
