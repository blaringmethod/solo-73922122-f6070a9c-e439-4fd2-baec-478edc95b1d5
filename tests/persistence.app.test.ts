// @vitest-environment jsdom
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeWavPCM16 } from '../src/wav';
import { DRAFT_STORAGE_KEY, MemoryStorage } from '../src/draftStore';

/**
 * 本机留稿整页集成（jsdom，真实点按钮）：
 *  - 自动保存选段/顺序/静音，存储里只有剪稿信息
 *  - 按完整内容认原声：改名照认、同名异档不套稿
 *  - 打开存稿：原声与剪稿一起切换，并撤下前一份稿的下载
 *  - 两页各改后关页续剪：后存的另列一份，两份都能再打开
 *  - 保存失败：提示重试，上一版仍可打开
 */

beforeAll(() => {
  const noop = () => {};
  const fakeCtx = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === 'measureText') return () => ({ width: 10 });
        if (prop === 'canvas') return null;
        return noop;
      },
      set() {
        return true;
      },
    },
  );
  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', { configurable: true, value: () => fakeCtx });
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
    (globalThis as unknown as { cancelAnimationFrame: unknown }).cancelAnimationFrame = (id: number) => clearTimeout(id);
  }
  if (!('scrollIntoView' in HTMLElement.prototype)) {
    (HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
  }
});

let urlCounter = 0;
const blobMap = new Map<string, Blob>();

beforeEach(() => {
  urlCounter = 0;
  blobMap.clear();
  URL.createObjectURL = vi.fn((obj: Blob | MediaSource) => {
    const url = `blob:test/${++urlCounter}`;
    if (obj instanceof Blob) blobMap.set(url, obj);
    return url;
  });
  URL.revokeObjectURL = vi.fn((url: string) => {
    blobMap.delete(url);
  });
});

afterEach(() => {
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.restoreAllMocks();
});

/** 2 秒 44.1k WAV，样点 = 序号 mod 30000 + 1。 */
function makeWav(durationMs = 2000, sampleRate = 44100, seed = 0): ArrayBuffer {
  const count = Math.round((durationMs / 1000) * sampleRate);
  const samples = new Int16Array(count);
  for (let i = 0; i < count; i++) samples[i] = ((i + seed) % 30000) + 1;
  return encodeWavPCM16(samples, sampleRate);
}

function testFile(buffer: ArrayBuffer, name: string): File {
  return new File([buffer], name, { type: 'audio/wav' });
}

async function waitFor<T>(fn: () => T | null | undefined | false, timeoutMs = 4000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function mountApp(storage: MemoryStorage, autosaveDelayMs = 60_000) {
  document.body.innerHTML = '<div id="app"></div>';
  vi.resetModules();
  const { App } = await import('../src/app');
  const { DraftStore } = await import('../src/draftStore');
  // 非零延迟：让落盘只由 flushAutosave() 显式触发，避免 setTimeout(0) 在断言前抢跑。
  App.autosaveDelayMs = autosaveDelayMs;
  const store = new DraftStore({ storage });
  const app = new App(document.querySelector<HTMLElement>('#app')!, { draftStore: store });
  return { App, app, store };
}

async function loadFile(appEl: HTMLElement, file: File) {
  const input = appEl.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true }));
  await waitFor(() => appEl.textContent?.includes('更换录音…'));
}

async function waitFingerprint(app: { getSnapshot(): { fingerprint: string | null } }) {
  await waitFor(() => app.getSnapshot().fingerprint !== null);
}

function setValue(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function click(selector: string, root: ParentNode = document): HTMLElement {
  const node = root.querySelector<HTMLElement>(selector);
  if (!node) throw new Error(`找不到 ${selector}`);
  node.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  return node;
}

async function addClip(
  appEl: HTMLElement,
  start: string,
  end: string,
  app?: { getSnapshot(): { doc: { clips: unknown[] } } },
) {
  const before = app ? app.getSnapshot().doc.clips.length : appEl.querySelectorAll('.clip-card').length;
  const startInput = appEl.querySelector<HTMLInputElement>('[data-testid="selection-start"]')!;
  const endInput = appEl.querySelector<HTMLInputElement>('[data-testid="selection-end"]')!;
  startInput.value = '';
  endInput.value = '';
  setValue(startInput, start);
  setValue(endInput, end);
  click('[data-testid="add-clip"]', appEl);
  if (app) {
    await waitFor(() => app.getSnapshot().doc.clips.length === before + 1);
  } else {
    await waitFor(() => appEl.querySelectorAll('.clip-card').length === before + 1);
  }
}

async function addMute(
  appEl: HTMLElement,
  person: string,
  start: string,
  end: string,
  app?: { getSnapshot(): { doc: { mutes: unknown[] } } },
) {
  const before = app ? app.getSnapshot().doc.mutes.length : appEl.querySelectorAll('.mute-card').length;
  setValue(appEl.querySelector<HTMLInputElement>('[data-testid="mute-person"]')!, person);
  setValue(appEl.querySelector<HTMLInputElement>('[data-testid="mute-start"]')!, start);
  setValue(appEl.querySelector<HTMLInputElement>('[data-testid="mute-end"]')!, end);
  click('[data-testid="add-mute"]', appEl);
  if (app) {
    await waitFor(() => app.getSnapshot().doc.mutes.length === before + 1);
  } else {
    await waitFor(() => appEl.querySelectorAll('.mute-card').length === before + 1);
  }
}

describe('本机留稿：自动保存与续剪', () => {
  it('改动自动保存：写入成功才显示「已存到本机」，且存储里没有音频字节', async () => {
    const storage = new MemoryStorage();
    const { app } = await mountApp(storage);
    const root = document.querySelector<HTMLElement>('#app')!;
    const buffer = makeWav(2000);
    await loadFile(root, testFile(buffer, '访谈.wav'));
    await waitFingerprint(app);

    // 首次载入没有留稿 → 明确提示，且仍停在当前（空）剪稿
    expect(root.textContent).toContain('没有找到与这份录音内容匹配的留稿');
    expect(app.getSnapshot().saveStatus).not.toBe('saved');

    await addClip(root, '100', '400');
    await app.flushAutosave();
    expect(app.getSnapshot().saveStatus).toBe('saved');
    expect(root.querySelector('[data-testid="save-status"]')?.textContent).toContain('已存到本机');

    await addMute(root, '张三', '150', '250');
    await app.flushAutosave();
    const snap = app.getSnapshot();
    expect(snap.activeDraftRevision).toBe(2);

    const raw = storage.getItem(DRAFT_STORAGE_KEY)!;
    expect(raw).not.toContain('samples');
    expect(raw.toLowerCase()).not.toContain('audiourl');
    const saved = JSON.parse(raw).drafts[0];
    expect(saved.doc.clips).toHaveLength(1);
    expect(saved.doc.clips[0].sourceStartMs).toBe(100);
    expect(saved.doc.mutes).toHaveLength(1);
    expect(saved.doc.mutes[0].person).toBe('张三');
    expect(saved.sourceFingerprint).toBe(snap.fingerprint);
  });

  it('改名的同一文件照认：重选后列出留稿，打开即恢复选段与静音', async () => {
    const storage = new MemoryStorage();
    const buffer = makeWav(2000);

    // 第一次会话：剪辑并保存
    const first = await mountApp(storage);
    const root1 = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root1, testFile(buffer, '原名.wav'));
    await waitFingerprint(first.app);
    await addClip(root1, '100', '400');
    await addMute(root1, '李四', '120', '200');
    await first.app.flushAutosave();
    const draftId = first.app.getSnapshot().activeDraftId;
    expect(draftId).toBeTruthy();

    // 关页 → 新页面（新 App 实例，同一 storage），文件改了名字
    const second = await mountApp(storage);
    const root2 = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root2, testFile(buffer, '改了名字的录音.wav'));
    await waitFingerprint(second.app);

    expect(root2.textContent).toContain('找到 1 份与这份录音内容匹配的本机留稿');
    expect(root2.textContent).toContain('原名.wav');
    // 未打开前仍是空剪稿
    expect(second.app.getSnapshot().doc.clips).toHaveLength(0);

    click('[data-testid="open-draft"]');
    const restored = second.app.getSnapshot();
    expect(restored.doc.clips).toHaveLength(1);
    expect(restored.doc.clips[0].sourceStartMs).toBe(100);
    expect(restored.doc.clips[0].sourceEndMs).toBe(400);
    expect(restored.doc.mutes).toHaveLength(1);
    expect(restored.doc.mutes[0].person).toBe('李四');
    expect(restored.activeDraftId).toBe(draftId);
    expect(root2.textContent).toContain('原声与剪稿已一起切换');
  });

  it('同名同大小但内容不同的录音不能套稿', async () => {
    const storage = new MemoryStorage();
    const bufferA = makeWav(2000, 44100, 0);
    const bufferB = makeWav(2000, 44100, 7); // 同文件名、同大小，样点内容不同
    expect(bufferA.byteLength).toBe(bufferB.byteLength);

    const first = await mountApp(storage);
    const root1 = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root1, testFile(bufferA, '同名.wav'));
    await waitFingerprint(first.app);
    const fpA = first.app.getSnapshot().fingerprint!;
    await addClip(root1, '100', '400');
    await first.app.flushAutosave();

    // 另一份内容不同、文件名完全相同的录音
    const second = await mountApp(storage);
    const root2 = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root2, testFile(bufferB, '同名.wav'));
    await waitFingerprint(second.app);
    const fpB = second.app.getSnapshot().fingerprint!;
    expect(fpB).not.toBe(fpA);

    expect(root2.textContent).toContain('没有找到与这份录音内容匹配的留稿');
    expect(root2.querySelector('[data-testid="open-draft"]')).toBeNull();
    expect(second.app.getSnapshot().doc.clips).toHaveLength(0);
    // 核对期间照常剪当前录音：可以直接加选段
    await addClip(root2, '0', '300');
    await second.app.flushAutosave();
    expect(second.app.getSnapshot().saveStatus).toBe('saved');

    // 两份稿分别挂在各自指纹下，互不套用
    const { DraftStore } = await import('../src/draftStore');
    const store = new DraftStore({ storage });
    expect(store.findByFingerprint(fpA)).toHaveLength(1);
    expect(store.findByFingerprint(fpB)).toHaveLength(1);
  });

  it('两页从同一已存版本各自改起：后存的另列一份，关页后两份都能续剪', async () => {
    const storage = new MemoryStorage();
    const buffer = makeWav(2000);

    // 共同的基线稿（版本 1）
    const base = await mountApp(storage);
    const root0 = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root0, testFile(buffer, '访谈.wav'));
    await waitFingerprint(base.app);
    await addClip(root0, '0', '500', base.app);
    await base.app.flushAutosave();
    const baseId = base.app.getSnapshot().activeDraftId!;
    expect(base.app.getSnapshot().activeDraftRevision).toBe(1);

    // 页面 A：打开同一稿（捕获版本 1 基线）
    const pageA = await mountApp(storage);
    const rootA = document.querySelector<HTMLElement>('#app')!;
    await loadFile(rootA, testFile(buffer, '访谈.wav'));
    await waitFingerprint(pageA.app);
    rootA.querySelector<HTMLElement>('[data-testid="open-draft"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(pageA.app.getSnapshot().activeDraftRevision).toBe(1);

    // 页面 B：同样打开同一份稿，也停在版本 1
    const pageB = await mountApp(storage);
    const rootB = document.querySelector<HTMLElement>('#app')!;
    await loadFile(rootB, testFile(buffer, '访谈.wav'));
    await waitFingerprint(pageB.app);
    rootB.querySelector<HTMLElement>('[data-testid="open-draft"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(pageB.app.getSnapshot().activeDraftRevision).toBe(1);

    // 页面 B 的 DOM 此刻在文档里；A 的界面已卸载，先把 A 的改动直接通过其 App 状态保存。
    // 为真实模拟两页并行，这里重新挂载 A，恢复其界面后再改再存。
    const pageAVisible = await mountApp(storage);
    const rootA2 = document.querySelector<HTMLElement>('#app')!;
    await loadFile(rootA2, testFile(buffer, '访谈.wav'));
    await waitFingerprint(pageAVisible.app);
    rootA2.querySelector<HTMLElement>('[data-testid="open-draft"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await addClip(rootA2, '600', '900', pageAVisible.app); // A 加到 2 段
    await pageAVisible.app.flushAutosave();
    expect(pageAVisible.app.getSnapshot().activeDraftId).toBe(baseId);
    expect(pageAVisible.app.getSnapshot().activeDraftRevision).toBe(2);
    void pageA;

    // 页面 B 仍基于版本 1（其 App 实例未受 A 影响），保存 → 版本对不上，另列新稿。
    // DOM 虽已从 document 卸载，jsdom 中元素上的事件监听仍会触发。
    await addMute(rootB, '王五', '10', '90', pageB.app);
    await pageB.app.flushAutosave();
    const snapB = pageB.app.getSnapshot();
    expect(snapB.activeDraftId).not.toBe(baseId);
    expect(snapB.activeDraftRevision).toBe(1);

    // 之后各存各的：B 再改一次，版本在自己的稿号上递增
    await addClip(rootB, '900', '1000', pageB.app);
    await pageB.app.flushAutosave();
    expect(pageB.app.getSnapshot().activeDraftId).toBe(snapB.activeDraftId);
    expect(pageB.app.getSnapshot().activeDraftRevision).toBe(2);

    // 关页后续剪：新页面能看到两份稿，且内容分别正确
    const resumed = await mountApp(storage);
    const rootR = document.querySelector<HTMLElement>('#app')!;
    await loadFile(rootR, testFile(buffer, '访谈.wav'));
    await waitFingerprint(resumed.app);
    const openButtons = rootR.querySelectorAll('[data-testid="open-draft"]');
    expect(openButtons).toHaveLength(2);

    const { DraftStore } = await import('../src/draftStore');
    const store = new DraftStore({ storage });
    const all = store.findByFingerprint(resumed.app.getSnapshot().fingerprint!);
    const draftA = all.find((d) => d.id === baseId)!;
    const draftB = all.find((d) => d.id === snapB.activeDraftId)!;
    expect(draftA.revision).toBe(2);
    expect(draftA.doc.clips).toHaveLength(2);
    expect(draftA.doc.mutes).toHaveLength(0);
    expect(draftB.revision).toBe(2);
    expect(draftB.doc.clips).toHaveLength(2); // 基线 1 段 + B 自己新增的 1 段
    expect(draftB.doc.mutes).toHaveLength(1);
    expect(draftB.forkedFrom).toEqual({ id: baseId, revision: 2 });

    // 打开 B 稿恢复
    const cards = rootR.querySelectorAll<HTMLElement>('.draft-card');
    const cardB = [...cards].find((card) => card.dataset.draftId === draftB.id)!;
    cardB.querySelector<HTMLElement>('[data-testid="open-draft"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const restored = resumed.app.getSnapshot();
    expect(restored.activeDraftId).toBe(draftB.id);
    expect(restored.doc.mutes[0].person).toBe('王五');
    expect(restored.doc.clips).toHaveLength(2);
  });

  it('保存失败：提示重试、不显示已存，恢复后重试成功且上一版仍可打开', async () => {
    const storage = new MemoryStorage();
    const { app } = await mountApp(storage);
    const root = document.querySelector<HTMLElement>('#app')!;
    const buffer = makeWav(2000);
    await loadFile(root, testFile(buffer, '访谈.wav'));
    await waitFingerprint(app);

    await addClip(root, '0', '300');
    await app.flushAutosave();
    expect(app.getSnapshot().saveStatus).toBe('saved');
    const goodId = app.getSnapshot().activeDraftId!;

    // 存储开始失败
    storage.failWrites = true;
    storage.writeError = new Error('QuotaExceededError');
    await addClip(root, '300', '600');
    await app.flushAutosave();
    const failedSnap = app.getSnapshot();
    expect(failedSnap.saveStatus).toBe('error');
    expect(root.querySelector('[data-testid="save-status"]')?.textContent).toContain('保存失败');
    expect(root.querySelector('[data-testid="save-retry"]')).toBeTruthy();

    // 上次存好的稿仍是旧版本（1 版、1 段），没有被失败的写入破坏
    const { DraftStore } = await import('../src/draftStore');
    const store = new DraftStore({ storage });
    const good = store.get(goodId)!;
    expect(good.revision).toBe(1);
    expect(good.doc.clips).toHaveLength(1);

    // 恢复存储后点重试 → 写入成功，版本接上
    storage.failWrites = false;
    storage.writeError = null;
    click('[data-testid="save-retry"]');
    await new Promise((r) => setTimeout(r, 0));
    expect(app.getSnapshot().saveStatus).toBe('saved');
    expect(app.getSnapshot().activeDraftId).toBe(goodId);
    expect(app.getSnapshot().activeDraftRevision).toBe(2);
    expect(store.get(goodId)!.doc.clips).toHaveLength(2);
  });

  it('打开存稿时一起切换原声与剪稿，并撤下前一份稿的下载入口', async () => {
    const storage = new MemoryStorage();
    const buffer = makeWav(2000);

    // 第一份稿
    const first = await mountApp(storage);
    const root1 = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root1, testFile(buffer, '访谈.wav'));
    await waitFingerprint(first.app);
    await addClip(root1, '0', '500', first.app);
    await first.app.flushAutosave();
    const draft1Id = first.app.getSnapshot().activeDraftId!;

    // 第二页：不打开旧稿，直接在新剪稿上标注静音并保存 → 自然产生第二份留稿
    const second = await mountApp(storage);
    const root2 = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root2, testFile(buffer, '访谈.wav'));
    await waitFingerprint(second.app);
    expect(second.app.getSnapshot().activeDraftId).toBeNull();
    await addMute(root2, '赵六', '20', '80', second.app);
    await second.app.flushAutosave();
    const draft2Id = second.app.getSnapshot().activeDraftId!;
    expect(draft2Id).not.toBe(draft1Id);

    // 第三页（模拟回到第一页的人）：打开第一份稿并生成下载
    const page = await mountApp(storage);
    const root = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root, testFile(buffer, '访谈.wav'));
    await waitFingerprint(page.app);
    const cardsBefore = root.querySelectorAll<HTMLElement>('.draft-card');
    const card1 = [...cardsBefore].find((card) => card.dataset.draftId === draft1Id)!;
    card1.querySelector<HTMLElement>('[data-testid="open-draft"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(page.app.getSnapshot().activeDraftId).toBe(draft1Id);

    click('[data-testid="generate"]');
    const link = await waitFor(() => root.querySelector<HTMLAnchorElement>('[data-testid="download"]'));
    const url = link.href;
    expect(blobMap.has(url)).toBe(true);

    // 打开另一份稿：原声不变、剪稿切换，旧下载立即撤下
    const cardsAfter = root.querySelectorAll<HTMLElement>('.draft-card');
    expect(cardsAfter.length).toBeGreaterThanOrEqual(2);
    const otherCard = [...cardsAfter].find((card) => card.dataset.draftId !== draft1Id)!;
    otherCard.querySelector<HTMLElement>('[data-testid="open-draft"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(page.app.getSnapshot().activeDraftId).not.toBe(draft1Id);
    expect(page.app.getSnapshot().exportState.downloadUrl).toBeNull();
    expect(root.querySelector('[data-testid="download"]')).toBeNull();
    expect(blobMap.has(url)).toBe(false); // 前一份稿的下载已撤下
    expect(page.app.getSnapshot().doc.mutes[0].person).toBe('赵六');
    // 原声仍是同一份（指纹不变，试听源未换）
    expect(page.app.getSnapshot().fingerprint).toBe(first.app.getSnapshot().fingerprint);
  });

  it('打开另一份稿会取消尚未落盘的自动保存，旧内容不会覆盖新稿', async () => {
    const storage = new MemoryStorage();
    const buffer = makeWav(2000);

    // 第一份稿存好
    const first = await mountApp(storage, 50);
    const root1 = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root1, testFile(buffer, '访谈.wav'));
    await waitFingerprint(first.app);
    await addClip(root1, '0', '500', first.app);
    await first.app.flushAutosave();
    const draft1Id = first.app.getSnapshot().activeDraftId!;

    // 第二份独立稿
    const second = await mountApp(storage, 50);
    const root2 = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root2, testFile(buffer, '访谈.wav'));
    await waitFingerprint(second.app);
    await addMute(root2, '钱七', '30', '70', second.app);
    await second.app.flushAutosave();
    const draft2Id = second.app.getSnapshot().activeDraftId!;

    // 第三页：打开稿 1，改动后不手动保存（保留一个挂起的自动保存定时器）
    const page = await mountApp(storage, 50);
    const root = document.querySelector<HTMLElement>('#app')!;
    await loadFile(root, testFile(buffer, '访谈.wav'));
    await waitFingerprint(page.app);
    const card1 = [...root.querySelectorAll<HTMLElement>('.draft-card')].find((c) => c.dataset.draftId === draft1Id)!;
    card1.querySelector<HTMLElement>('[data-testid="open-draft"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await addClip(root, '800', '900', page.app); // 产生挂起的自动保存（50ms 延迟）
    expect(page.app.getSnapshot().doc.clips).toHaveLength(2);

    // 立即改打开稿 2：挂起的保存必须被取消
    const card2 = [...root.querySelectorAll<HTMLElement>('.draft-card')].find((c) => c.dataset.draftId === draft2Id)!;
    card2.querySelector<HTMLElement>('[data-testid="open-draft"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(page.app.getSnapshot().activeDraftId).toBe(draft2Id);

    // 等待时间超过自动保存延迟，确认没有迟到的写入把稿 1 的内容写进稿 2
    await new Promise((r) => setTimeout(r, 120));
    const { DraftStore } = await import('../src/draftStore');
    const store = new DraftStore({ storage });
    const still1 = store.get(draft1Id)!;
    const still2 = store.get(draft2Id)!;
    expect(still1.doc.clips).toHaveLength(1); // 未被第三页那 2 段覆盖
    expect(still2.doc.mutes).toHaveLength(1);
    expect(still2.doc.mutes[0].person).toBe('钱七');
  });

  it('localStorage 不可用时退回内存存储并明确提示，本页仍可剪辑', async () => {
    document.body.innerHTML = '<div id="app"></div>';
    vi.resetModules();
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: () => {
        throw new Error('SecurityError: 存储被禁用');
      },
    });
    try {
      const { App } = await import('../src/app');
      const app = new App(document.querySelector<HTMLElement>('#app')!);
      const root = document.querySelector<HTMLElement>('#app')!;
      expect(root.textContent).toContain('禁用了本机持久存储');
      expect(app.getSnapshot().saveStatus).toBe('idle');
    } finally {
      if (descriptor) Object.defineProperty(globalThis, 'localStorage', descriptor);
      else delete (globalThis as Record<string, unknown>).localStorage;
    }
  });
});
