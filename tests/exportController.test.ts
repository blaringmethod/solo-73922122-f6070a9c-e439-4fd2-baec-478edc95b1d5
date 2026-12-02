import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExportController, type RenderContext, type RenderedArtifact } from '../src/exportController';

function fakeArtifact(tag: string): RenderedArtifact {
  return {
    bytes: new Uint8Array([...tag].map((c) => c.charCodeAt(0))),
    durationMs: 1000,
    clipCount: 1,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function setup() {
  const revoked: string[] = [];
  let urlCounter = 0;
  const ctl = new ExportController({
    createObjectUrl: (bytes) => {
      const url = `blob:test/${++urlCounter}/${bytes.length}`;
      return url;
    },
    revokeObjectUrl: (url) => revoked.push(url),
    fileNameFor: (rev) => `导出-第${rev}版.wav`,
  });
  return { ctl, revoked };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('ExportController：生成中改稿', () => {
  it('正常工作发布下载入口', async () => {
    const { ctl } = setup();
    const ok = await ctl.generate(async () => fakeArtifact('A'), 10);
    expect(ok).toBe(true);
    const state = ctl.getState();
    expect(state.phase).toBe('ready');
    expect(state.downloadUrl).toBeTruthy();
    expect(state.fileName).toBe('导出-第1版.wav');
  });

  it('改稿立即撤下已发布的下载入口', async () => {
    const { ctl, revoked } = setup();
    await ctl.generate(async () => fakeArtifact('A'));
    const url = ctl.getState().downloadUrl!;
    expect(url).toBeTruthy();

    ctl.notifyDocChanged();
    const state = ctl.getState();
    expect(state.revision).toBe(2);
    expect(state.downloadUrl).toBeNull();
    expect(state.phase).toBe('idle');
    expect(revoked).toContain(url);
  });

  it('生成中改稿：旧任务晚完成也不能发布', async () => {
    const { ctl } = setup();
    const gate = deferred<RenderedArtifact | null>();
    const started = deferred<RenderContext>();
    const run = ctl.generate(async (ctx) => {
      started.resolve(ctx);
      return gate.promise;
    });
    const ctx = await started.promise;
    expect(ctl.getState().phase).toBe('rendering');

    // 用户改稿
    ctl.notifyDocChanged();
    expect(ctl.getState().phase).toBe('idle');
    expect(ctx.signal.aborted).toBe(true);

    // 旧任务此刻才完成
    gate.resolve(fakeArtifact('OLD'));
    const ok = await run;
    expect(ok).toBe(false);
    expect(ctl.getState().phase).toBe('idle');
    expect(ctl.getState().downloadUrl).toBeNull();

    // 新版本重新生成才可下载
    const ok2 = await ctl.generate(async () => fakeArtifact('NEW'));
    expect(ok2).toBe(true);
    expect(ctl.getState().fileName).toBe('导出-第2版.wav');
  });

  it('旧任务不理会取消、强行返回产物，仍然不能发布', async () => {
    const { ctl } = setup();
    const gate = deferred<RenderedArtifact | null>();
    const run = ctl.generate(async () => gate.promise);
    ctl.notifyDocChanged();
    // 模拟渲染器在取消后仍返回完整产物
    gate.resolve(fakeArtifact('STALE'));
    expect(await run).toBe(false);
    expect(ctl.getState().downloadUrl).toBeNull();
    expect(ctl.getState().phase).toBe('idle');
  });

  it('连续改稿多次后，只有最新版本可发布', async () => {
    const { ctl } = setup();
    ctl.notifyDocChanged();
    ctl.notifyDocChanged();
    ctl.notifyDocChanged();
    expect(ctl.getState().revision).toBe(4);

    const firstGate = deferred<RenderedArtifact | null>();
    const first = ctl.generate(async () => firstGate.promise);
    ctl.notifyDocChanged(); // revision 4
    firstGate.resolve(fakeArtifact('OLD'));
    expect(await first).toBe(false);

    const secondGate = deferred<RenderedArtifact | null>();
    const second = ctl.generate(async () => secondGate.promise);
    ctl.notifyDocChanged(); // revision 5
    ctl.notifyDocChanged(); // revision 6
    secondGate.resolve(fakeArtifact('OLD2'));
    expect(await second).toBe(false);

    const ok = await ctl.generate(async () => fakeArtifact('CURRENT'));
    expect(ok).toBe(true);
    expect(ctl.getState().revision).toBe(7);
    expect(ctl.getState().fileName).toBe('导出-第7版.wav');
  });

  it('渲染器抛错时进入 error，不发布入口', async () => {
    const { ctl } = setup();
    const ok = await ctl.generate(async () => {
      throw new Error('磁盘读取失败');
    });
    expect(ok).toBe(false);
    const state = ctl.getState();
    expect(state.phase).toBe('error');
    expect(state.error).toContain('磁盘读取失败');
    expect(state.downloadUrl).toBeNull();
  });

  it('取消后的渲染器抛错不会打扰新状态', async () => {
    const { ctl } = setup();
    const gate = deferred<RenderedArtifact | null>();
    const run = ctl.generate(async () => gate.promise);
    ctl.cancelActive();
    gate.reject(new Error('渲染被中断'));
    expect(await run).toBe(false);
    expect(ctl.getState().phase).toBe('idle');
    expect(ctl.getState().error).toBeNull();
  });

  it('手动取消不改版本，也不发布', async () => {
    const { ctl } = setup();
    const gate = deferred<RenderedArtifact | null>();
    const run = ctl.generate(async () => gate.promise);
    expect(ctl.getState().revision).toBe(1);
    ctl.cancelActive();
    expect(ctl.getState().phase).toBe('idle');
    gate.resolve(fakeArtifact('X'));
    expect(await run).toBe(false);
    expect(ctl.getState().downloadUrl).toBeNull();
    expect(ctl.getState().revision).toBe(1);
  });

  it('重新生成会先撤下旧下载入口', async () => {
    const { ctl, revoked } = setup();
    await ctl.generate(async () => fakeArtifact('FIRST'));
    const oldUrl = ctl.getState().downloadUrl!;
    const gate = deferred<RenderedArtifact | null>();
    const run = ctl.generate(async () => gate.promise);
    expect(ctl.getState().downloadUrl).toBeNull();
    expect(revoked).toContain(oldUrl);
    gate.resolve(fakeArtifact('SECOND'));
    expect(await run).toBe(true);
    expect(ctl.getState().downloadUrl).not.toBe(oldUrl);
  });

  it('进度回调在任务失效后不再更新界面', async () => {
    const { ctl } = setup();
    const seen: number[] = [];
    ctl.subscribe((s) => seen.push(s.progress));
    const gate = deferred<RenderedArtifact | null>();
    let progressFn: ((a: number, b: number) => void) | null = null;
    const run = ctl.generate(async (ctx) => {
      progressFn = ctx.onProgress;
      progressFn(5, 10);
      return gate.promise;
    });
    expect(ctl.getState().progress).toBeCloseTo(0.5, 5);
    ctl.notifyDocChanged();
    const countBefore = seen.length;
    progressFn!(10, 10);
    // 任务失效后不再发布进度
    expect(seen.length).toBe(countBefore);
    gate.resolve(fakeArtifact('X'));
    await run;
  });

  it('生成中不改稿，旧版本入口只对应其版本号', async () => {
    const { ctl } = setup();
    await ctl.generate(async () => fakeArtifact('A'));
    const state = ctl.getState();
    expect(state.revision).toBe(1);
    expect(state.fileName).toContain('第1版');
  });
});
