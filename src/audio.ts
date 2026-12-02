import { WavFormatError, parseWav } from './wav';
import { fingerprintBytes, type FingerprintError } from './fingerprint';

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

/** 载入结果 + 原声完整字节指纹。 */
export interface LoadedFile {
  source: LoadedSource;
  /** 对文件全部字节的 SHA-256；解析成功后才计算，调用方可 await 而不阻塞界面。 */
  fingerprintPromise: Promise<string>;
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

/**
 * 载入用户选择的 WAV。
 *
 * 文件只读一次：同一 ArrayBuffer 同时用于 WAV 解析和指纹计算，
 * 这样一小时（约 345 MB）的录音也不会在内存里放两份字节。
 * 解析是同步重活，放在 await 之后由调用方决定节奏；指纹在解析成功后
 * 后台计算，界面可以立刻开始剪辑/试听。
 */
export async function loadSourceFileWithFingerprint(file: File): Promise<LoadedFile> {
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
  const source: LoadedSource = { ...loaded, audioUrl: URL.createObjectURL(file) };
  // 指纹只依赖字节内容；对完整文件计算，改名不影响、内容不同必然不同。
  const fingerprintPromise = fingerprintBytes(buffer).catch((error: FingerprintError | Error) => {
    throw new SourceLoadError(error.message);
  });
  return { source, fingerprintPromise };
}
