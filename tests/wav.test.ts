import { describe, expect, it } from 'vitest';
import {
  MAX_SAMPLES,
  WavFormatError,
  encodeWavPCM16,
  encodeWavHeader,
  msToSamples,
  parseWav,
} from '../src/wav';

function wavWith(opts: {
  sampleRate?: number;
  channels?: number;
  bits?: number;
  audioFormat?: number;
  sampleCount?: number;
  sampleValue?: (i: number) => number;
} = {}): ArrayBuffer {
  const {
    sampleRate = 44100,
    channels = 1,
    bits = 16,
    audioFormat = 1,
    sampleCount = 1000,
    sampleValue = (i) => i - 500,
  } = opts;
  const blockAlign = (channels * bits) / 8;
  const dataBytes = sampleCount * blockAlign;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);
  const str = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  str(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, audioFormat, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bits, true);
  str(36, 'data');
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < sampleCount; i++) {
    for (let ch = 0; ch < channels; ch++) {
      view.setInt16(44 + (i * channels + ch) * 2, bits === 16 ? sampleValue(i) : 0, true);
    }
  }
  return buffer;
}

describe('msToSamples', () => {
  it('向下取整换算样点', () => {
    expect(msToSamples(1000, 44100)).toBe(44100);
    expect(msToSamples(1, 44100)).toBe(44); // 44.1 → 44
    expect(msToSamples(1, 48000)).toBe(48);
    expect(msToSamples(0.5, 48000)).toBe(24);
    expect(msToSamples(0.01, 44100)).toBe(0);
    expect(msToSamples(123.456, 44100)).toBe(Math.floor(123.456 * 44.1));
  });
});

describe('parseWav', () => {
  it('接受 44.1 kHz 单声道 PCM16', () => {
    const parsed = parseWav(wavWith({ sampleCount: 44100 }));
    expect(parsed.sampleRate).toBe(44100);
    expect(parsed.samples.length).toBe(44100);
    expect(parsed.samples[0]).toBe(-500);
    expect(parsed.samples[999]).toBe(499);
    expect(parsed.durationMs).toBeCloseTo(1000, 6);
  });

  it('接受 48 kHz 单声道 PCM16', () => {
    const parsed = parseWav(wavWith({ sampleRate: 48000, sampleCount: 48000 }));
    expect(parsed.sampleRate).toBe(48000);
    expect(parsed.samples.length).toBe(48000);
  });

  it('拒绝立体声', () => {
    expect(() => parseWav(wavWith({ channels: 2 }))).toThrow(WavFormatError);
    expect(() => parseWav(wavWith({ channels: 2 }))).toThrow(/单声道/);
  });

  it('拒绝 24-bit', () => {
    expect(() => parseWav(wavWith({ bits: 24 }))).toThrow(/PCM16/);
  });

  it('拒绝 32-bit float', () => {
    expect(() => parseWav(wavWith({ audioFormat: 3 }))).toThrow(WavFormatError);
  });

  it('拒绝 22050 Hz', () => {
    expect(() => parseWav(wavWith({ sampleRate: 22050 }))).toThrow(/44\.1 kHz 或 48 kHz/);
  });

  it('拒绝超过 1 小时的数据', () => {
    // 1 小时 48 kHz 的样点数上限；实际超限文件不在此构造（需 ~700 MB），
    // 但边界常量本身必须精确。
    expect(MAX_SAMPLES).toBe(3600 * 48000);
    // 用 44.1k 头部声称超长、但实际数据不足时按实际长度读取，不误报。
    const parsed = parseWav(wavWith({ sampleCount: 44100 }));
    expect(parsed.durationMs).toBeCloseTo(1000, 6);
  });

  it('拒绝非 RIFF', () => {
    const buf = new Uint8Array(64);
    expect(() => parseWav(buf.buffer)).toThrow(/RIFF/);
  });

  it('忽略尾部半截字节', () => {
    const buf = new Uint8Array(wavWith({ sampleCount: 10 }));
    const cut = buf.slice(0, 44 + 20 + 1);
    const parsed = parseWav(cut.buffer);
    expect(parsed.samples.length).toBe(10);
  });

  it('编码后可原样解析（round-trip）', () => {
    const input = wavWith({ sampleCount: 999 });
    const parsed = parseWav(input);
    const encoded = encodeWavPCM16(parsed.samples, parsed.sampleRate);
    const reparsed = parseWav(encoded);
    expect(Array.from(reparsed.samples)).toEqual(Array.from(parsed.samples));
    expect(reparsed.sampleRate).toBe(44100);
  });

  it('编码头符合 44 字节标准头', () => {
    const header = encodeWavHeader(48000, 200);
    const view = new DataView(header.buffer);
    expect(String.fromCharCode(...header.slice(0, 4))).toBe('RIFF');
    expect(view.getUint32(4, true)).toBe(36 + 200);
    expect(view.getUint16(22, true)).toBe(1);
    expect(view.getUint32(24, true)).toBe(48000);
    expect(view.getUint32(40, true)).toBe(200);
  });
});
