// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeWavPCM16, parseWav } from '../src/wav';

/**
 * 整页集成自测（jsdom）：真实地通过界面按钮操作，验证
 *  - 载入 WAV
 *  - 同段复用
 *  - 静音遮盖与成片时长
 *  - 生成中改稿：旧下载入口撤下、旧任务晚完成也不发布
 */

beforeAll(() => {
  // jsdom 没有 canvas 2D，用空实现顶替绘制。
  const noop = () => {};
  const fakeCtx = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === 'measureText') return () => ({ width: 10 });
        if (prop === 'canvas') return null;
        return noop;
      },
      set() {
        return true;
      },
    },
  );
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    value: () => fakeCtx,
  });
  Object.defineProperty(HTMLCanvasElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({ width: 800, height: 168, top: 0, left: 0, right: 800, bottom: 168, x: 0, y: 0 }),
  });
  if (!('ResizeObserver' in globalThis)) {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
  }
  if (!('requestAnimationFrame' in globalThis)) {
    (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (cb: FrameRequestCallback) =>
      setTimeout(() => cb(0), 0) as unknown as number;
    (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (id: number) =>
      clearTimeout(id);
  }
  if (!('scrollIntoView' in HTMLElement.prototype)) {
    (HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
  }
  let urlCounter = 0;
  const live = new Set<string>();
  URL.createObjectURL = vi.fn(() => {
    const url = `blob:test/${++urlCounter}`;
    live.add(url);
    return url;
  });
  URL.revokeObjectURL = vi.fn((url: string) => {
    live.delete(url);
  });
});

let createdUrls: string[] = [];

/** 2 秒 44.1k 单声道 WAV，样点值 = 序号 mod 30000 + 1，保证非零。 */
function makeWav(durationMs = 2000, sampleRate = 44100): ArrayBuffer {
  const count = Math.round((durationMs / 1000) * sampleRate);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) samples[i] = (i % 30000) + 1;
  return encodeWavPCM16(samples, sampleRate);
}

function testFile(buffer: ArrayBuffer, name = '访谈.wav'): File {
  return new File([buffer], name, { type: 'audio/wav' });
}

async function mountApp() {
  document.body.innerHTML = '<div id="app"></div>';
  vi.resetModules();
  const { App } = await import('../src/app');
  const app = new App(document.querySelector<HTMLElement>('#app')!);
  return app;
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function loadFile(appEl: HTMLElement, file: File) {
  const input = appEl.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await waitFor(() => appEl.textContent?.includes('更换录音…'));
}

function setValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function click(selector: string, root: ParentNode = document) {
  const node = root.querySelector<HTMLElement>(selector);
  if (!node) throw new Error(`找不到 ${selector}`);
  node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  return node;
}

/** 从下载链接读出 WAV 并解析（jsdom 中 blob 便捷读取）。 */
async function readDownloadedWav(url: string, blobs: Map<string, Blob>): Promise<{ samples: Int16Array; sampleRate: number }> {
  const blob = blobs.get(url);
  if (!blob) throw new Error(`没有为 ${url} 生成 Blob`);
  const buffer = await blob.arrayBuffer();
  return parseWav(buffer);
}

let blobMap: Map<string, Blob>;

beforeEach(async () => {
  createdUrls = [];
  blobMap = new Map();
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = vi.fn((obj: Blob | MediaSource) => {
    const url = `blob:test/${createdUrls.length + 1}`;
    createdUrls.push(url);
    if (obj instanceof Blob) blobMap.set(url, obj);
    return url;
  });
  void origCreate;
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

describe('整页流程', () => {
  it('载入 WAV 后显示规格与波形区', async () => {
    const app = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root, testFile(makeWav(2000)));
    expect(root.textContent).toContain('44,100 Hz');
    expect(root.textContent).toContain('单声道 · PCM16');
    expect(root.textContent).toContain('2.000');
    expect(app.getSnapshot().source?.samples.length).toBe(88200);
  });

  it('拒绝非单声道 / 非 44.1-48k 文件并提示', async () => {
    const app = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    // 伪造 22050 Hz 文件
    const count = 22050;
    const buf = new ArrayBuffer(44 + count * 2);
    const view = new DataView(buf);
    const str = (o: number, s: string) => [...s].forEach((c, i) => view.setUint8(o + i, c.charCodeAt(0)));
    str(0, 'RIFF');
    view.setUint32(4, 36 + count * 2, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, 22050, true);
    view.setUint32(28, 44100, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    str(36, 'data');
    view.setUint32(40, count * 2, true);
    await loadFile(root, testFile(buf, '低采样.wav')).catch(() => {});
    await waitFor(() => root.textContent?.includes('仅支持 44.1 kHz 或 48 kHz'));
    expect(app.getSnapshot().source).toBeNull();
  });

  it('同段复用：两次取用各有遮盖，输出长度为两倍且遮盖写 0', async () => {
    const app = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root, testFile(makeWav(2000)));

    // 选区 100 → 300 ms
    setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-start"]')!, '100');
    setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-end"]')!, '300');
    click('[data-testid="add-clip"]');
    await waitFor(() => root.textContent?.includes('已加入第 1 段'));

    // 静音 150 → 250 ms
    setValue(root.querySelector<HTMLInputElement>('[data-testid="mute-person"]')!, '张三');
    setValue(root.querySelector<HTMLInputElement>('[data-testid="mute-start"]')!, '150');
    setValue(root.querySelector<HTMLInputElement>('[data-testid="mute-end"]')!, '250');
    click('[data-testid="add-mute"]');
    await waitFor(() => root.textContent?.includes('已添加「张三」'));

    // 复用同一段
    const clipsBefore = app.getSnapshot().doc.clips.length;
    click('[data-testid="duplicate-clip"]');
    await waitFor(() => app.getSnapshot().doc.clips.length === clipsBefore + 1);

    const snap = app.getSnapshot();
    expect(snap.doc.clips).toHaveLength(2);
    expect(snap.doc.clips[0].sourceStartMs).toBe(snap.doc.clips[1].sourceStartMs);
    expect(snap.doc.clips[0].sourceEndMs).toBe(snap.doc.clips[1].sourceEndMs);
    expect(root.textContent).toContain('同段复用 ×2');

    click('[data-testid="generate"]');
    const link = await waitFor(() => root.querySelector<HTMLAnchorElement>('[data-testid="download"]'));
    const parsed = await readDownloadedWav(link.href, blobMap);

    // 每段 200ms → 8820 样点；两段共 17640 样点，时长不因遮盖缩短。
    expect(parsed.samples.length).toBe(2 * 8820);

    const sr = 44100;
    const mutedStart1 = Math.floor((150 - 100) * sr / 1000); // 2205
    const mutedEnd1 = Math.floor((250 - 100) * sr / 1000); // 6615
    for (let i = mutedStart1; i < mutedEnd1; i++) expect(parsed.samples[i]).toBe(0);
    // 遮盖前的样点保持原值（源 100ms 处 = 4410 号样点，值 4411）
    expect(parsed.samples[0]).toBe(4411);
    // 第二份有相同的遮盖形态
    const offset = 8820;
    for (let i = mutedStart1; i < mutedEnd1; i++) expect(parsed.samples[offset + i]).toBe(0);
    expect(parsed.samples[offset]).toBe(4411);
    // 段尾恢复：成片第 6615 样点对应源 100ms+6615 = 6615+4410 = 11025 号样点
    expect(parsed.samples[mutedEnd1]).toBe(((11025 % 30000) + 1));
  });

  it('生成中改稿：立即撤下下载入口，旧任务晚完成也不发布；重新生成可由新版本下载', async () => {
    const app = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root, testFile(makeWav(2000)));

    setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-start"]')!, '0');
    setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-end"]')!, '500');
    click('[data-testid="add-clip"]');
    await waitFor(() => root.textContent?.includes('已加入第 1 段'));

    // 人为拖慢生成，制造「生成中改稿」窗口
    const { App } = await import('../src/app');
    App.renderDelayMs = 300;

    click('[data-testid="generate"]');
    await waitFor(() => root.textContent?.includes('正在生成'));

    // 生成中改稿：把终点改成 600ms（选段卡片重建后重新取元素）
    const endInput = root.querySelectorAll<HTMLInputElement>('.clip-card .clip-nums input')[1];
    setValue(endInput, '600');
    await waitFor(() => app.getSnapshot().doc.clips[0].sourceEndMs === 600);

    // 旧任务完成后也不能出现下载入口
    await new Promise((r) => setTimeout(r, 500));
    expect(root.querySelector('[data-testid="download"]')).toBeNull();
    expect(app.getSnapshot().exportState.downloadUrl).toBeNull();
    expect(app.getSnapshot().exportState.phase).toBe('idle');
    expect(root.textContent).toContain('未发布成片');

    // 用当前剪稿重新生成 → 成片 600ms
    App.renderDelayMs = 0;
    click('[data-testid="generate"]');
    const link = await waitFor(() => root.querySelector<HTMLAnchorElement>('[data-testid="download"]'));
    const parsed = await readDownloadedWav(link.href, blobMap);
    expect(parsed.samples.length).toBe(Math.floor(600 * 44100 / 1000));
  });

  it('生成中连续调序：旧产物不发布，新版本按新顺序生成', async () => {
    const app = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root, testFile(makeWav(2000)));

    const addSelection = async (start: string, end: string) => {
      setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-start"]')!, start);
      setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-end"]')!, end);
      const before = app.getSnapshot().doc.clips.length;
      click('[data-testid="add-clip"]');
      await waitFor(() => app.getSnapshot().doc.clips.length === before + 1);
    };
    await addSelection('0', '100');
    await addSelection('500', '600');

    const { App } = await import('../src/app');
    App.renderDelayMs = 250;
    click('[data-testid="generate"]');
    await waitFor(() => root.textContent?.includes('正在生成'));

    // 下移第二段（即调序）
    const downButtons = root.querySelectorAll<HTMLButtonElement>('.clip-card button[title="下移"]');
    downButtons[0].dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await waitFor(() => app.getSnapshot().doc.clips[0].sourceStartMs === 500);
    await new Promise((r) => setTimeout(r, 450));
    expect(app.getSnapshot().exportState.downloadUrl).toBeNull();

    App.renderDelayMs = 0;
    click('[data-testid="generate"]');
    const link = await waitFor(() => root.querySelector<HTMLAnchorElement>('[data-testid="download"]'));
    const parsed = await readDownloadedWav(link.href, blobMap);
    // 第一段现在是源 500–600ms → 首个样点值 = 22050 + 1
    expect(parsed.samples[0]).toBe(22051);
    expect(parsed.samples.length).toBe(2 * 4410);
  });

  it('删除全部选段后生成按钮禁用', async () => {
    const app = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root, testFile(makeWav(500)));
    setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-start"]')!, '0');
    setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-end"]')!, '100');
    click('[data-testid="add-clip"]');
    await waitFor(() => root.textContent?.includes('已加入第 1 段'));
    const del = root.querySelector<HTMLButtonElement>('.clip-card .danger')!;
    del.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await waitFor(() => app.getSnapshot().doc.clips.length === 0);
    const generate = root.querySelector<HTMLButtonElement>('[data-testid="generate"]')!;
    expect(generate.disabled).toBe(true);
  });

  it('非法毫秒输入给出错误且不改变剪稿', async () => {
    const app = await mountApp();
    const root = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root, testFile(makeWav(1000)));
    setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-start"]')!, '500');
    setValue(root.querySelector<HTMLInputElement>('[data-testid="selection-end"]')!, '200');
    click('[data-testid="add-clip"]');
    await waitFor(() => root.textContent?.includes('终点必须大于起点'));
    expect(app.getSnapshot().doc.clips).toHaveLength(0);
    expect(root.querySelector('[data-testid="download"]')).toBeNull();
  });
});
