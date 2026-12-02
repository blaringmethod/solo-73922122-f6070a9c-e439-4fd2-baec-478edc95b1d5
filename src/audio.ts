import { WavFormatError, parseWav } from './wav';

/**
 * 源录音载入入口。把 File 读成 ArrayBuffer 后交给纯函数解析，
 * 再生成试听用的 blob URL。
 */
export interface LoadedSource {
  fileName: string;
  fileSize: number;
  sampleRate: number;
  samples: Int16Array;
  durationMs: number;
  audioUrl: string;
}

export class SourceLoadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceLoadError';
  }
}

/** 命令行/测试可用的内存载入（不做浏览器解码，仅按 WAV 约束解析）。 */
export function loadSourceFromBytes(buffer: ArrayBuffer, fileName = '录音.wav'): Omit<LoadedSource, 'audioUrl'> {
  const parsed = parseWav(buffer);
  return {
    fileName,
    fileSize: buffer.byteLength,
    sampleRate: parsed.sampleRate,
    samples: parsed.samples,
    durationMs: parsed.durationMs,
  };
}

export async function loadSourceFile(file: File): Promise<LoadedSource> {
  let buffer: ArrayBuffer;
  try {
    buffer = await file.arrayBuffer();
  } catch {
    throw new SourceLoadError('读取文件失败，请重试。');
  }
  let loaded: Omit<LoadedSource, 'audioUrl'>;
  try {
    loaded = loadSourceFromBytes(buffer, file.name);
  } catch (error) {
    if (error instanceof WavFormatError) throw new SourceLoadError(error.message);
    throw error;
  }
  // 原文件本身就是浏览器可播放的 WAV，直接引用，避免再复制一份音频数据。
  return { ...loaded, audioUrl: URL.createObjectURL(file) };
}