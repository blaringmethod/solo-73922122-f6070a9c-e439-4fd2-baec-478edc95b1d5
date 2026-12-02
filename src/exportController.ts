/**
 * 成片生成 = 带版本号的异步任务。
 *
 * 不变式：
 *  - 只有「当前任务」且「任务启动时的剪稿版本 == 当前剪稿版本」的产物才能发布下载链接。
 *  - 剪稿一改动，立即撤下已有下载链接、作废正在生成的任务。
 *  - 旧任务即使更晚完成，也不能重新发布。
 */

export type ExportPhase = 'idle' | 'rendering' | 'ready' | 'error';

export interface ExportState {
  /** 当前剪稿版本；每次改动 +1 */
  revision: number;
  phase: ExportPhase;
  progress: number;
  producedSamples: number;
  totalSamples: number;
  downloadUrl: string | null;
  fileName: string | null;
  sizeBytes: number;
  durationMs: number | null;
  clipCount: number | null;
  error: string | null;
}

export interface RenderedArtifact {
  bytes: Uint8Array;
  durationMs: number;
  clipCount: number;
}

export interface RenderContext {
  revision: number;
  signal: AbortSignal;
  onProgress: (producedSamples: number, totalSamples: number) => void;
}

export type RenderFn = (ctx: RenderContext) => Promise<RenderedArtifact | null>;

export interface ExportControllerOptions {
  createObjectUrl?: (bytes: Uint8Array) => string;
  revokeObjectUrl?: (url: string) => void;
  fileNameFor?: (revision: number) => string;
}

interface ActiveJob {
  id: number;
  revision: number;
  abort: AbortController;
}

function defaultFileName(revision: number): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `口述史剪辑-第${revision}版-${stamp}.wav`;
}

function emptyState(): ExportState {
  return {
    revision: 1,
    phase: 'idle',
    progress: 0,
    producedSamples: 0,
    totalSamples: 0,
    downloadUrl: null,
    fileName: null,
    sizeBytes: 0,
    durationMs: null,
    clipCount: null,
    error: null,
  };
}

export class ExportController {
  private state: ExportState = emptyState();
  private listeners = new Set<(state: ExportState) => void>();
  private jobCounter = 0;
  private active: ActiveJob | null = null;
  private readonly createObjectUrl: (bytes: Uint8Array) => string;
  private readonly revokeObjectUrl: (url: string) => void;
  private readonly fileNameFor: (revision: number) => string;

  constructor(options: ExportControllerOptions = {}) {
    this.createObjectUrl =
      options.createObjectUrl ??
      ((bytes) => {
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return URL.createObjectURL(new Blob([copy.buffer], { type: 'audio/wav' }));
      });
    this.revokeObjectUrl = options.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
    this.fileNameFor = options.fileNameFor ?? defaultFileName;
  }

  subscribe(listener: (state: ExportState) => void): () => void {
    this.listeners.add(listener);
    listener(this.state);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): ExportState {
    return this.state;
  }

  /** 剪稿提交了一次改动：撤下旧下载入口、作废旧任务、版本 +1。 */
  notifyDocChanged(): void {
    this.state.revision += 1;
    this.abortActive();
    this.revokeDownload();
    this.patch({
      phase: 'idle',
      progress: 0,
      producedSamples: 0,
      totalSamples: 0,
      downloadUrl: null,
      fileName: null,
      sizeBytes: 0,
      durationMs: null,
      clipCount: null,
      error: null,
    });
  }

  /**
   * 以当前版本生成。返回 true 表示产物已发布为下载入口。
   * 被取消、剪稿已改动或渲染抛错都不会发布。
   */
  async generate(render: RenderFn, totalSamplesHint = 0): Promise<boolean> {
    // 每次生成都先撤下旧入口；进行中的旧任务随之作废。
    this.abortActive();
    this.revokeDownload();

    const revision = this.state.revision;
    const job: ActiveJob = { id: ++this.jobCounter, revision, abort: new AbortController() };
    this.active = job;
    this.patch({
      phase: 'rendering',
      progress: 0,
      totalSamples: totalSamplesHint,
      producedSamples: 0,
      downloadUrl: null,
      fileName: null,
      sizeBytes: 0,
      durationMs: null,
      clipCount: null,
      error: null,
    });

    let artifact: RenderedArtifact | null;
    try {
      artifact = await render({
        revision,
        signal: job.abort.signal,
        onProgress: (producedSamples, totalSamples) => {
          if (this.active !== job || job.abort.signal.aborted) return;
          const progress = totalSamples > 0 ? producedSamples / totalSamples : 0;
          this.patch({ producedSamples, totalSamples, progress: Math.min(1, progress) });
        },
      });
    } catch (error) {
      // 已被取消/替换的任务：静默丢弃，不改状态。
      if (this.active !== job || job.abort.signal.aborted) return false;
      this.active = null;
      this.patch({
        phase: 'error',
        progress: 0,
        producedSamples: 0,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }

    // 关键闸门：任务仍是当前任务且剪稿版本未变，才允许发布。
    if (artifact === null) {
      if (this.active === job) {
        this.active = null;
        this.patch({ phase: 'idle', progress: 0, producedSamples: 0 });
      }
      return false;
    }
    if (
      this.active !== job ||
      job.abort.signal.aborted ||
      job.revision !== this.state.revision
    ) {
      return false;
    }

    const fileName = this.fileNameFor(job.revision);
    const downloadUrl = this.createObjectUrl(artifact.bytes);
    this.active = null;
    this.patch({
      phase: 'ready',
      progress: 1,
      producedSamples: 0,
      downloadUrl,
      fileName,
      sizeBytes: artifact.bytes.byteLength,
      durationMs: artifact.durationMs,
      clipCount: artifact.clipCount,
      error: null,
    });
    return true;
  }

  /** 手动取消当前生成（不改动剪稿版本，也不影响已有下载入口——本就已撤下）。 */
  cancelActive(): void {
    if (!this.active) return;
    this.abortActive();
    this.revokeDownload();
    this.patch({
      phase: 'idle',
      progress: 0,
      producedSamples: 0,
      totalSamples: 0,
      downloadUrl: null,
      fileName: null,
      sizeBytes: 0,
      durationMs: null,
      clipCount: null,
      error: null,
    });
  }

  private abortActive(): void {
    if (!this.active) return;
    this.active.abort.abort();
    this.active = null;
  }

  private revokeDownload(): void {
    if (this.state.downloadUrl) {
      this.revokeObjectUrl(this.state.downloadUrl);
      this.state = { ...this.state, downloadUrl: null };
    }
  }

  private patch(partial: Partial<ExportState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) listener(this.state);
  }
}
