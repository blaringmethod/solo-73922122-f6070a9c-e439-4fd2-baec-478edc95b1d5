import type { Peaks } from './peaks';
import type { MuteRange, Clip } from './model';
import { formatDurationMs, formatMsValue } from './format';

export interface TimelineOptions {
  canvas: HTMLCanvasElement;
  durationMs: number;
  sampleRate: number;
  peaks: Peaks;
  /** 拖动选择完成时回调（毫秒，已排序） */
  onSelectRange: (startMs: number, endMs: number) => void;
  /** 单击空白处定位试听播放位置 */
  onSeek: (ms: number) => void;
  /** 悬停读数 */
  onHover?: (ms: number | null) => void;
}

interface DragState {
  startMs: number;
  currentMs: number;
  moved: boolean;
  pointerId: number;
}

const CLIP_COLORS = ['#6aa9ff', '#63d6a3', '#c9a5ff', '#f2c46d', '#7fd7e8', '#ffa9c9'];
const SELECTION_FILL = 'rgba(106, 169, 255, 0.18)';

/**
 * 源录音时间轴。横轴映射整段录音，支持：
 *  - 波形与静音区间叠加显示
 *  - 拖动框选一个毫秒区间（交给编辑器加入选段）
 *  - 单击定位试听
 *  - 显示当前选段在源录音上的位置与播放头
 */
export class Timeline {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private opts: TimelineOptions;
  private drag: DragState | null = null;
  private hoverMs: number | null = null;
  private playheadMs = 0;
  private highlightClipId: string | null = null;
  private clips: Clip[] = [];
  private mutes: MuteRange[] = [];
  private peaks: Peaks;
  private resizeObserver: ResizeObserver;

  constructor(options: TimelineOptions) {
    this.opts = options;
    this.canvas = options.canvas;
    this.peaks = options.peaks;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) throw new Error('浏览器不支持 Canvas 2D。');
    this.ctx = ctx;

    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerCancel);
    this.canvas.addEventListener('pointerleave', this.onPointerLeave);
    this.resizeObserver = new ResizeObserver(() => this.draw());
    this.resizeObserver.observe(this.canvas);
  }

  update(data: { clips?: Clip[]; mutes?: MuteRange[]; peaks?: Peaks; durationMs?: number; sampleRate?: number }): void {
    if (data.clips) this.clips = data.clips;
    if (data.mutes) this.mutes = data.mutes;
    if (data.peaks) this.peaks = data.peaks;
    if (data.durationMs !== undefined) this.opts.durationMs = data.durationMs;
    if (data.sampleRate !== undefined) this.opts.sampleRate = data.sampleRate;
    this.draw();
  }

  setPlayhead(ms: number): void {
    this.playheadMs = Math.min(this.opts.durationMs, Math.max(0, ms));
    this.draw();
  }

  setHighlight(clipId: string | null): void {
    this.highlightClipId = clipId;
    this.draw();
  }

  destroy(): void {
    this.resizeObserver.disconnect();
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerCancel);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
  }

  private drawRequested = false;

  /** 合并同一帧内的多次重绘请求。 */
  private scheduleDraw(): void {
    if (this.drawRequested) return;
    this.drawRequested = true;
    requestAnimationFrame(() => {
      this.drawRequested = false;
      this.draw();
    });
  }

  private timeFromEvent(event: PointerEvent): number {
    const rect = this.canvas.getBoundingClientRect();
    const ratio = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0;
    return Math.min(1, Math.max(0, ratio)) * this.opts.durationMs;
  }

  private onPointerDown = (event: PointerEvent): void => {
    if (event.button !== 0) return;
    this.canvas.setPointerCapture(event.pointerId);
    const ms = this.timeFromEvent(event);
    this.drag = { startMs: ms, currentMs: ms, moved: false, pointerId: event.pointerId };
    this.scheduleDraw();
  };

  private onPointerMove = (event: PointerEvent): void => {
    const ms = this.timeFromEvent(event);
    this.hoverMs = ms;
    this.opts.onHover?.(ms);
    if (this.drag && this.drag.pointerId === event.pointerId) {
      this.drag.currentMs = ms;
      if (Math.abs(ms - this.drag.startMs) > 0) this.drag.moved = true;
      this.scheduleDraw();
    } else if (this.hoverMs !== null) {
      this.scheduleDraw();
    }
  };

  private onPointerUp = (event: PointerEvent): void => {
    const drag = this.drag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    this.drag = null;
    try {
      this.canvas.releasePointerCapture(event.pointerId);
    } catch {
      /* 指针可能已释放 */
    }
    const end = this.timeFromEvent(event);
    const start = Math.min(drag.startMs, end);
    const stop = Math.max(drag.startMs, end);
    // 拖动不足 2px 或时间跨度不足 1ms 视为单击定位。
    const spanMs = stop - start;
    if (!drag.moved || spanMs < 1) {
      this.opts.onSeek(start);
    } else {
      this.opts.onSelectRange(start, stop);
    }
    this.draw();
  };

  private onPointerCancel = (event: PointerEvent): void => {
    if (this.drag?.pointerId === event.pointerId) {
      this.drag = null;
      this.scheduleDraw();
    }
  };

  private onPointerLeave = (): void => {
    this.hoverMs = null;
    this.opts.onHover?.(null);
    this.scheduleDraw();
  };

  draw(): void {
    const { canvas, ctx } = this;
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(320, Math.floor(rect.width || canvas.clientWidth || 800));
    const height = Math.floor(rect.height || 168);
    if (canvas.width !== Math.floor(width * dpr) || canvas.height !== Math.floor(height * dpr)) {
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);

    const duration = this.opts.durationMs || 1;
    const xFor = (ms: number) => (ms / duration) * width;

    // 背景网格与刻度线
    ctx.strokeStyle = 'rgba(255,255,255,0.045)';
    ctx.lineWidth = 1;
    const tickCount = Math.max(4, Math.min(12, Math.floor(width / 110)));
    ctx.fillStyle = 'rgba(255,255,255,0.12)';
    for (let i = 0; i <= tickCount; i++) {
      const x = (width * i) / tickCount;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, 0);
      ctx.lineTo(Math.round(x) + 0.5, height);
      ctx.stroke();
    }

    // 波形
    const mid = height / 2;
    const amp = height / 2 - 8;
    const buckets = this.peaks.buckets;
    ctx.fillStyle = 'rgba(196, 214, 245, 0.62)';
    for (let b = 0; b < buckets; b++) {
      const x = (b / buckets) * width;
      const w = Math.max(1, width / buckets + 0.3);
      const hi = Math.max(0.008, this.peaks.max[b]);
      const lo = Math.min(-0.008, this.peaks.min[b]);
      const y1 = mid - hi * amp;
      const y2 = mid - lo * amp;
      ctx.fillRect(x, y1, w, Math.max(1, y2 - y1));
    }

    // 选段在源录音上的投影
    this.clips.forEach((clip, index) => {
      const color = CLIP_COLORS[index % CLIP_COLORS.length];
      const highlighted = clip.id === this.highlightClipId;
      const x1 = xFor(clip.sourceStartMs);
      const x2 = xFor(clip.sourceEndMs);
      ctx.fillStyle = highlighted ? color + '55' : color + '26';
      ctx.fillRect(x1, 0, Math.max(1, x2 - x1), height);
      ctx.strokeStyle = highlighted ? color : color + 'aa';
      ctx.lineWidth = highlighted ? 2 : 1;
      ctx.strokeRect(x1 + 0.5, 1.5, Math.max(1, x2 - x1) - 1, height - 3);
      if (x2 - x1 > 18) {
        ctx.fillStyle = highlighted ? '#fff' : color;
        ctx.font = '600 10px ui-monospace, monospace';
        ctx.fillText(`#${index + 1}`, x1 + 4, 13);
      }
    });

    // 静音/遮盖区间
    for (const mute of this.mutes) {
      const x1 = xFor(mute.startMs);
      const x2 = xFor(mute.endMs);
      ctx.fillStyle = 'rgba(255, 157, 92, 0.24)';
      ctx.fillRect(x1, 0, Math.max(1, x2 - x1), height);
      ctx.strokeStyle = 'rgba(255, 157, 92, 0.75)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x1 + 0.5, 0);
      ctx.lineTo(x1 + 0.5, height);
      ctx.moveTo(x2 - 0.5, 0);
      ctx.lineTo(x2 - 0.5, height);
      ctx.stroke();
      // 在区间顶部标出人名
      if (mute.person && x2 - x1 > 24) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x1, 0, x2 - x1, 36);
        ctx.clip();
        ctx.fillStyle = '#ffc79a';
        ctx.font = '600 10px "Noto Sans SC", system-ui, sans-serif';
        ctx.fillText(mute.person, x1 + 4, 27);
        ctx.restore();
      }
      // 斜纹提示「此处会被静音」
      ctx.save();
      ctx.beginPath();
      ctx.rect(x1, height - 16, Math.max(1, x2 - x1), 16);
      ctx.clip();
      ctx.strokeStyle = 'rgba(255, 157, 92, 0.35)';
      for (let x = x1 - 16; x < x2 + 16; x += 7) {
        ctx.beginPath();
        ctx.moveTo(x, height);
        ctx.lineTo(x + 16, height - 16);
        ctx.stroke();
      }
      ctx.restore();
    }

    // 拖动中的选区
    if (this.drag) {
      const a = Math.min(this.drag.startMs, this.drag.currentMs);
      const b = Math.max(this.drag.startMs, this.drag.currentMs);
      ctx.fillStyle = SELECTION_FILL;
      ctx.fillRect(xFor(a), 0, Math.max(1, xFor(b) - xFor(a)), height);
      ctx.strokeStyle = '#9cc6ff';
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(xFor(a) + 0.5, 0);
      ctx.lineTo(xFor(a) + 0.5, height);
      ctx.moveTo(xFor(b) - 0.5, 0);
      ctx.lineTo(xFor(b) - 0.5, height);
      ctx.stroke();
      ctx.setLineDash([]);
      const label = `${formatMsValue(a)} → ${formatMsValue(b)} ms`;
      ctx.font = '600 11px ui-monospace, monospace';
      const textWidth = ctx.measureText(label).width;
      const labelX = Math.min(width - textWidth - 10, Math.max(4, xFor(a) + 4));
      ctx.fillStyle = 'rgba(10, 13, 18, 0.85)';
      ctx.fillRect(labelX - 4, height - 22, textWidth + 8, 18);
      ctx.fillStyle = '#dce9ff';
      ctx.fillText(label, labelX, height - 9);
    }

    // 播放头
    const px = xFor(this.playheadMs);
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px + 0.5, 0);
    ctx.lineTo(px + 0.5, height);
    ctx.stroke();
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.moveTo(px - 4, 0);
    ctx.lineTo(px + 4, 0);
    ctx.lineTo(px, 6);
    ctx.closePath();
    ctx.fill();

    // 悬停读数
    if (this.hoverMs !== null && !this.drag) {
      const hx = xFor(this.hoverMs);
      const label = `${formatMsValue(this.hoverMs)} ms · ${formatDurationMs(this.hoverMs)}`;
      ctx.font = '11px ui-monospace, monospace';
      const textWidth = ctx.measureText(label).width;
      const bx = Math.min(width - textWidth - 12, Math.max(4, hx + 6));
      ctx.fillStyle = 'rgba(10, 13, 18, 0.85)';
      ctx.fillRect(bx - 4, 4, textWidth + 8, 18);
      ctx.fillStyle = '#c8d3e6';
      ctx.fillText(label, bx, 17);
    }

    // 图例
    ctx.font = '11px "Noto Sans SC", system-ui, sans-serif';
    const legendY = 13;
    let lx = 8;
    const legend = [
      { color: 'rgba(196,214,245,0.62)', text: '原声' },
      { color: 'rgba(255,157,92,0.75)', text: '人名静音' },
    ];
    for (const item of legend) {
      ctx.fillStyle = item.color;
      ctx.fillRect(lx, legendY - 8, 8, 8);
      ctx.fillStyle = 'rgba(232,235,242,0.75)';
      ctx.fillText(item.text, lx + 12, legendY);
      lx += 12 + ctx.measureText(item.text).width + 14;
    }
  }
}
