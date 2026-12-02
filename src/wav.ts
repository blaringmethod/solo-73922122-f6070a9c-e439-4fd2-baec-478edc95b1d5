/**
 * WAV 解析 / 编码（纯函数，不依赖浏览器 API，便于测试）。
 *
 * 载入约束：单声道、PCM16（16-bit little-endian）、44.1 kHz 或 48 kHz、时长 ≤ 1 小时。
 * 其他格式一律拒绝并给出可读原因。
 */

export const SUPPORTED_SAMPLE_RATES = [44100, 48000] as const;
export const MAX_DURATION_SECONDS = 3600;
/** 1 小时 × 48 kHz 上限对应的样点数 */
export const MAX_SAMPLES = MAX_DURATION_SECONDS * 48000;

export class WavFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WavFormatError';
  }
}

export interface ParsedWav {
  sampleRate: number;
  /** 单声道 PCM16 样点 */
  samples: Int16Array;
  durationMs: number;
}

function fourCC(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3),
  );
}

interface FormatChunk {
  audioFormat: number;
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
}

/**
 * 解析 PCM WAV 文件。仅接受 16-bit / 单声道 / 44.1k 或 48k，
 * 且所有数据块中的样点都完整可读。
 */
export function parseWav(buffer: ArrayBuffer): ParsedWav {
  if (buffer.byteLength < 12) {
    throw new WavFormatError('文件太小，不是有效的 WAV。');
  }
  const view = new DataView(buffer);
  if (fourCC(view, 0) !== 'RIFF' || fourCC(view, 8) !== 'WAVE') {
    throw new WavFormatError('不是 WAV（缺少 RIFF/WAVE 头）。');
  }

  let fmt: FormatChunk | null = null;
  const dataChunks: Uint8Array[] = [];
  let offset = 12;
  while (offset + 8 <= buffer.byteLength) {
    const id = fourCC(view, offset);
    const size = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;
    const available = buffer.byteLength - bodyStart;
    const bodyEnd = bodyStart + Math.min(size, available);

    if (id === 'fmt ') {
      if (size < 16) throw new WavFormatError('fmt 块长度异常。');
      fmt = {
        audioFormat: view.getUint16(bodyStart, true),
        channels: view.getUint16(bodyStart + 2, true),
        sampleRate: view.getUint32(bodyStart + 4, true),
        bitsPerSample: view.getUint16(bodyStart + 14, true),
      };
    } else if (id === 'data') {
      // 有些文件把 data 长度写成 0 或 0xFFFFFFFF（流式写入），按实际剩余字节读取。
      dataChunks.push(new Uint8Array(buffer, bodyStart, bodyEnd - bodyStart));
    }
    // RIFF 块按偶数字节对齐
    offset = bodyStart + size + (size % 2);
  }

  if (!fmt) throw new WavFormatError('缺少 fmt 块。');
  if (dataChunks.length === 0) throw new WavFormatError('缺少 data 块。');
  if (fmt.audioFormat !== 1) {
    if (fmt.audioFormat === 0xfffe) throw new WavFormatError('暂不支持 WAVE_FORMAT_EXTENSIBLE，请导出为普通 PCM16。');
    throw new WavFormatError(`仅支持未压缩 PCM，当前编码格式号为 ${fmt.audioFormat}。`);
  }
  if (fmt.channels !== 1) throw new WavFormatError(`仅支持单声道，当前为 ${fmt.channels} 声道。`);
  if (fmt.bitsPerSample !== 16) {
    throw new WavFormatError(`仅支持 16-bit PCM（PCM16），当前为 ${fmt.bitsPerSample}-bit。`);
  }
  if (!(SUPPORTED_SAMPLE_RATES as readonly number[]).includes(fmt.sampleRate)) {
    throw new WavFormatError(
      `仅支持 44.1 kHz 或 48 kHz，当前为 ${fmt.sampleRate} Hz。`,
    );
  }

  const totalBytes = dataChunks.reduce((n, c) => n + c.length, 0);
  // 只取完整的 2 字节样本，尾部半截字节忽略
  const totalSamples = Math.floor(totalBytes / 2);
  if (totalSamples > MAX_SAMPLES) {
    throw new WavFormatError('录音超过 1 小时上限。');
  }
  const durationSeconds = totalSamples / fmt.sampleRate;
  if (durationSeconds > MAX_DURATION_SECONDS + 1 / fmt.sampleRate) {
    throw new WavFormatError('录音超过 1 小时上限。');
  }
  const samples = new Int16Array(totalSamples);
  let out = 0;
  for (const chunk of dataChunks) {
    const count = Math.floor(chunk.length / 2);
    const chunkView = new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    for (let i = 0; i < count; i++) {
      samples[out++] = chunkView.getInt16(i * 2, true);
    }
  }

  return {
    sampleRate: fmt.sampleRate,
    samples,
    durationMs: (samples.length / fmt.sampleRate) * 1000,
  };
}

/** 标准 44 字节 PCM16 单声道 WAV 头。 */
export function encodeWavHeader(sampleRate: number, dataBytes: number): Uint8Array {
  const header = new Uint8Array(44);
  const view = new DataView(header.buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  return header;
}

/** 小端机器上可直接把 Int16Array 的内存当字节用。 */
const HOST_IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** 把单声道 PCM16 样点编码为小端字节（供分块拼接）。 */
export function encodePcm16LE(samples: Int16Array): Uint8Array {
  if (HOST_IS_LITTLE_ENDIAN) {
    return new Uint8Array(samples.buffer.slice(samples.byteOffset, samples.byteOffset + samples.byteLength));
  }
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) view.setInt16(i * 2, samples[i], true);
  return bytes;
}

/** 把单声道 PCM16 样点编码为 44 字节标准头的 WAV。 */
export function encodeWavPCM16(samples: Int16Array, sampleRate: number): ArrayBuffer {
  const dataBytes = samples.length * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  new Uint8Array(buffer, 0, 44).set(encodeWavHeader(sampleRate, dataBytes));
  new Uint8Array(buffer, 44).set(encodePcm16LE(samples));
  return buffer;
}

/** 毫秒 → 样点，向下取整（题目要求的换算规则）。 */
export function msToSamples(ms: number, sampleRate: number): number {
  return Math.floor((ms * sampleRate) / 1000);
}/** 样点 → 毫秒（仅用于展示）。 */
export function samplesToMs(samples: number, sampleRate: number): number {
  return (samples / sampleRate) * 1000;
}
