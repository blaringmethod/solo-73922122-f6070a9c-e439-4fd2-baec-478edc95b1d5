import { computePeaks, type Peaks } from './peaks';
import { Timeline } from './timeline';
import { loadSourceFile, type LoadedSource } from './audio';
import {
  EditError,
  buildExportPlan,
  countMutedSamples,
  planDurationMs,
  validateSourceRange,
  type Clip,
  type EditDoc,
  type ExportPlan,
  type MuteRange,
  type PlanSource,
} from './model';
import { ExportController, type ExportState } from './exportController';
import { renderPlanToWavAsync } from './render';
import { clear, el } from './dom';
import {
  formatBytes,
  formatDurationMs,
  formatMsValue,
  formatNumber,
  formatPercent,
  parseMsInput,
} from './format';

type FlashKind = '' | 'ok' | 'warn' | 'error';

interface FlashMessage {
  kind: FlashKind;
  text: string;
}

function newId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `id-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

function planSourceOf(source: LoadedSource): PlanSource {
  return {
    sampleRate: source.sampleRate,
    lengthSamples: source.samples.length,
    durationMs: source.durationMs,
  };
}

export class App {
  private root: HTMLElement;
  private source: LoadedSource | null = null;
  private peaks: Peaks | null = null;
  private doc: EditDoc = { clips: [], mutes: [] };
  private selection: { startMs: number; endMs: number } | null = null;
  private flash: FlashMessage | null = null;
  private lastPublishedRevision: number | null = null;
  /** 自动化自测用的额外停顿钩子；正常运行时为 null。 */
  static renderDelayMs: number | null = null;
  private preview: { clipId: string; endMs: number } | null = null;
  private peakGeneration = 0;

  private exportCtl = new ExportController();

  private fileInput!: HTMLInputElement;
  private flashEl!: HTMLElement;
  private badgeEl!: HTMLElement;
  private sourceBody!: HTMLElement;
  private timelinePanel!: HTMLElement;
  private canvas!: HTMLCanvasElement;
  private timeline: Timeline | null = null;
  private axisStart!: HTMLElement;
  private axisEnd!: HTMLElement;
  private hoverReadout!: HTMLElement;
  private audio!: HTMLAudioElement;
  private selectionStartInput!: HTMLInputElement;
  private selectionEndInput!: HTMLInputElement;
  private selectionInfo!: HTMLElement;
  private clipsBody!: HTMLElement;
  private clipCountBadge!: HTMLElement;
  private mutesBody!: HTMLElement;
  private muteCountBadge!: HTMLElement;
  private mutePersonInput!: HTMLInputElement;
  private muteStartInput!: HTMLInputElement;
  private muteEndInput!: HTMLInputElement;
  private exportBody!: HTMLElement;

  constructor(root: HTMLElement) {
    this.root = root;
    this.buildShell();
    this.exportCtl.subscribe((state) => this.updateExportState(state));
    this.renderAll();
  }

  /* ============================ 外壳 ============================ */

  private buildShell(): void {
    clear(this.root);
    const header = el(
      'header',
      { class: 'topbar' },
      el(
        'div',
        {},
        el('h1', { text: '口述史录音剪辑' }),
        el('p', {
          class: 'sub',
          text: '载入原声 · 按起止毫秒选段 · 调序裁短 · 人名静音遮盖 · 导出成片 WAV',
        }),
      ),
      el('div', { class: 'row' }, (this.badgeEl = el('span', { class: 'badge', text: '未载入录音' }))),
    );

    this.flashEl = el('div', { class: 'stack', style: 'margin-bottom:12px' });
    this.flashEl.setAttribute('aria-live', 'polite');

    this.fileInput = el('input', { type: 'file', accept: 'audio/wav,.wav,audio/x-wav', style: 'display:none' });
    this.fileInput.addEventListener('change', () => {
      const file = this.fileInput.files?.[0];
      if (file) void this.handleFile(file);
      this.fileInput.value = '';
    });

    const sourcePanel = el(
      'section',
      { class: 'panel', 'aria-labelledby': 'source-heading' },
      el(
        'div',
        { class: 'panel-head' },
        el('h2', { id: 'source-heading', text: '1 · 原声录音' }),
        el('span', { class: 'tiny faint', text: '单声道 PCM16 WAV · 44.1 / 48 kHz · 最长 1 小时' }),
      ),
      (this.sourceBody = el('div', { class: 'source-body' })),
    );

    const timelineBody = el('div', { class: 'stack' });
    this.canvas = el('canvas', { 'aria-label': '原声波形，可拖动框选毫秒区间' });
    const timelineWrap = el('div', { class: 'timeline-wrap' }, this.canvas);
    this.axisStart = el('span', { text: '0:00.000' });
    this.axisEnd = el('span', { text: '—' });
    this.hoverReadout = el('span', { class: 'mono tiny faint', text: '在波形上拖动可框选区间，单击可定位试听' });
    this.audio = el('audio', { controls: true, preload: 'metadata' });
    this.audio.addEventListener('timeupdate', () => {
      this.timeline?.setPlayhead(this.audio.currentTime * 1000);
    });
    this.audio.addEventListener('play', () => {
      if (!this.preview) this.timeline?.setHighlight(null);
      this.startPlayheadLoop();
    });
    this.audio.addEventListener('pause', () => this.stopPlayheadLoop());
    this.audio.addEventListener('ended', () => this.stopPlayheadLoop());

    this.selectionStartInput = el('input', { type: 'number', step: '1', min: '0', placeholder: '起点 ms', 'data-testid': 'selection-start' });
    this.selectionEndInput = el('input', { type: 'number', step: '1', min: '0', placeholder: '终点 ms', 'data-testid': 'selection-end' });
    this.selectionInfo = el('span', { class: 'tiny faint', text: '尚未选段' });
    const selectionRow = el(
      'div',
      { class: 'row' },
      el('span', { class: 'tiny muted', text: '选区（毫秒）' }),
      el('div', { style: 'width:130px' }, this.selectionStartInput),
      el('span', { class: 'faint', text: '→' }),
      el('div', { style: 'width:130px' }, this.selectionEndInput),
      el('button', {
        class: 'primary',
        text: '加入选段',
        'data-testid': 'add-clip',
        onclick: () => this.addClipFromSelection(),
      }),
      el('button', {
        class: 'small',
        text: '设为静音区间',
        onclick: () => this.prefillMuteFromSelection(),
      }),
      el('span', { class: 'spacer' }),
      this.selectionInfo,
    );

    const timelinePanel = el(
      'section',
      { class: 'panel', 'aria-labelledby': 'timeline-heading' },
      el(
        'div',
        { class: 'panel-head' },
        el('h2', { id: 'timeline-heading', text: '2 · 原声与静音区间' }),
        el(
          'div',
          { class: 'timeline-legend' },
          el('span', {}, el('i', { class: 'legend-swatch', style: 'background:#c4d6f5' }), '原声'),
          el('span', {}, el('i', { class: 'legend-swatch', style: 'background:#ff9d5c' }), '人名静音'),
          el('span', {}, el('i', { class: 'legend-swatch', style: 'background:#6aa9ff' }), '已选段'),
        ),
      ),
      timelineBody,
    );
    timelineBody.append(
      timelineWrap,
      el('div', { class: 'timeline-axis' }, this.axisStart, this.hoverReadout, this.axisEnd),
      this.audio,
      selectionRow,
    );
    this.timelinePanel = timelinePanel;
    this.timelinePanel.hidden = true;

    this.clipCountBadge = el('span', { class: 'badge', text: '0 段' });
    const clipsPanel = el(
      'section',
      { class: 'panel', 'aria-labelledby': 'clips-heading' },
      el(
        'div',
        { class: 'panel-head' },
        el('h2', { id: 'clips-heading', text: '3 · 成片选段' }),
        el('div', { class: 'row' }, this.clipCountBadge, el('span', { class: 'tiny faint', text: '按列表顺序拼接' })),
      ),
      (this.clipsBody = el('div', { class: 'clip-list' })),
    );

    this.muteCountBadge = el('span', { class: 'badge', text: '0 处' });
    this.mutePersonInput = el('input', { type: 'text', placeholder: '人名', maxlength: '40', 'data-testid': 'mute-person' });
    this.muteStartInput = el('input', { type: 'number', step: '1', min: '0', placeholder: '起点 ms', 'data-testid': 'mute-start' });
    this.muteEndInput = el('input', { type: 'number', step: '1', min: '0', placeholder: '终点 ms', 'data-testid': 'mute-end' });
    const muteAddRow = el(
      'div',
      { class: 'row', style: 'align-items:end;margin-bottom:10px' },
      el('label', { class: 'tiny muted', style: 'flex:1;min-width:90px' }, '人名', this.mutePersonInput),
      el('label', { class: 'tiny muted', style: 'width:110px' }, '起 ms', this.muteStartInput),
      el('label', { class: 'tiny muted', style: 'width:110px' }, '止 ms', this.muteEndInput),
      el('button', { text: '添加静音区间', 'data-testid': 'add-mute', onclick: () => this.addMute() }),
    );
    const mutesPanel = el(
      'section',
      { class: 'panel', 'aria-labelledby': 'mutes-heading' },
      el(
        'div',
        { class: 'panel-head' },
        el('h2', { id: 'mutes-heading', text: '4 · 人名静音区间' }),
        this.muteCountBadge,
      ),
      el('p', {
        class: 'tiny faint',
        style: 'margin-bottom:10px',
        text: '静音区间标在原声上，只影响遮盖区间内的样点；成片时长不变，同一段被多次取用时每次都遮盖。',
      }),
      muteAddRow,
      (this.mutesBody = el('div', { class: 'mute-list' })),
    );

    const exportPanel = el(
      'section',
      { class: 'panel export-panel', 'aria-labelledby': 'export-heading' },
      el(
        'div',
        { class: 'panel-head' },
        el('h2', { id: 'export-heading', text: '5 · 生成与下载' }),
        el('span', { class: 'tiny faint', text: '生成期间仍可改稿' }),
      ),
      (this.exportBody = el('div', { class: 'stack' })),
    );

    const grid = el('div', { class: 'grid-2' }, el('div', { class: 'stack' }, clipsPanel), el('div', { class: 'stack' }, mutesPanel));

    this.root.append(header, this.flashEl, sourcePanel, this.timelinePanel, grid, exportPanel, this.fileInput);

    this.timeline = new Timeline({
      canvas: this.canvas,
      durationMs: 1,
      sampleRate: 44100,
      peaks: computePeaksSyncEmpty(),
      onSelectRange: (start, end) => this.setSelection(start, end),
      onSeek: (ms) => this.seekTo(ms),
      onHover: (ms) => {
        this.hoverReadout.textContent = ms === null ? '在波形上拖动可框选区间，单击可定位试听' : `${formatMsValue(ms)} ms · ${formatDurationMs(ms)}`;
      },
    });

    this.selectionStartInput.addEventListener('change', () => this.normalizeSelectionInputs());
    this.selectionEndInput.addEventListener('change', () => this.normalizeSelectionInputs());

    // 规格区支持直接拖入新文件；只注册一次，避免重复渲染后叠加监听。
    this.sourceBody.addEventListener('dragover', (event) => event.preventDefault());
    this.sourceBody.addEventListener('drop', (event) => {
      event.preventDefault();
      const file = event.dataTransfer?.files?.[0];
      if (file) void this.handleFile(file);
    });
  }

  /* ============================ 渲染 ============================ */

  private renderAll(): void {
    this.renderFlash();
    this.renderSource();
    this.renderTimelineState();
    this.renderClips();
    this.renderMutes();
    this.renderExportSummary();
    this.syncTimeline();
    this.badgeEl.textContent = this.source
      ? `${this.source.fileName} · ${(this.source.sampleRate / 1000).toFixed(1)} kHz`
      : '未载入录音';
    this.badgeEl.className = `badge${this.source ? ' ok' : ''}`;
  }

  private setFlash(kind: FlashKind, text: string): void {
    this.flash = text ? { kind, text } : null;
    this.renderFlash();
  }

  private renderFlash(): void {
    clear(this.flashEl);
    if (!this.flash) return;
    const kindClass = this.flash.kind ? ` ${this.flash.kind}` : '';
    this.flashEl.append(el('div', { class: `notice${kindClass}`, text: this.flash.text }));
  }

  private renderSource(): void {
    clear(this.sourceBody);
    if (!this.source) {
      const drop = el(
        'div',
        {
          class: 'dropzone',
          tabindex: '0',
          role: 'button',
          'aria-label': '选择或拖入 WAV 录音',
          onclick: () => this.fileInput.click(),
          onkeydown: (event: KeyboardEvent) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              this.fileInput.click();
            }
          },
        },
        el('strong', { text: '选择或拖入原声 WAV 文件' }),
        el('span', { class: 'tiny faint', text: '要求：未压缩 PCM16 · 单声道 · 44.1 kHz 或 48 kHz · 时长不超过 1 小时' }),
      );
      drop.addEventListener('dragover', (event) => {
        event.preventDefault();
        drop.classList.add('over');
      });
      drop.addEventListener('dragleave', () => drop.classList.remove('over'));
      drop.addEventListener('drop', (event) => {
        event.preventDefault();
        drop.classList.remove('over');
        const file = event.dataTransfer?.files?.[0];
        if (file) void this.handleFile(file);
      });
      this.sourceBody.append(drop);
      return;
    }

    const source = this.source;
    this.sourceBody.append(
      el(
        'div',
        { class: 'row' },
        el(
          'dl',
          { class: 'spec-list', style: 'flex:1' },
          spec('文件', source.fileName),
          spec('采样率', `${formatNumber(source.sampleRate)} Hz`),
          spec('声道 / 位深', '单声道 · PCM16'),
          spec('时长', formatDurationMs(source.durationMs)),
          spec('样点总数', formatNumber(source.samples.length)),
          spec('文件大小', formatBytes(source.fileSize)),
        ),
        el(
          'div',
          { class: 'stack', style: 'gap:6px' },
          el('button', { text: '更换录音…', onclick: () => this.fileInput.click() }),
          el('span', { class: 'tiny faint', text: '更换录音会清空当前剪稿' }),
        ),
      ),
    );
  }

  private renderTimelineState(): void {
    const hasSource = !!this.source;
    this.timelinePanel.hidden = !hasSource;
    if (!hasSource) {
      this.axisStart.textContent = '0:00.000';
      this.axisEnd.textContent = '—';
      return;
    }
    this.axisStart.textContent = `0:00.000 · 0 ms`;
    this.axisEnd.textContent = `${formatDurationMs(this.source!.durationMs)} · ${formatMsValue(this.source!.durationMs)} ms`;
    this.renderSelectionInfo();
  }

  private renderSelectionInfo(): void {
    if (!this.source) {
      this.selectionInfo.textContent = '尚未选段';
      return;
    }
    if (!this.selection) {
      this.selectionInfo.textContent = '尚未选段';
      return;
    }
    try {
      const span = validateSourceRange(this.selection.startMs, this.selection.endMs, planSourceOf(this.source));
      this.selectionInfo.textContent = `选区 ${formatMsValue(this.selection.startMs)} → ${formatMsValue(this.selection.endMs)} ms · ${formatNumber(span.endSample - span.startSample)} 样点`;
    } catch (error) {
      this.selectionInfo.textContent = error instanceof Error ? error.message : String(error);
    }
  }

  private renderClips(): void {
    clear(this.clipsBody);
    this.clipCountBadge.textContent = `${this.doc.clips.length} 段`;
    if (!this.source) {
      this.clipsBody.append(el('p', { class: 'empty-hint', text: '先载入原声，再在时间轴上框选起止毫秒并加入选段。' }));
      return;
    }
    if (this.doc.clips.length === 0) {
      this.clipsBody.append(
        el('p', {
          class: 'empty-hint',
          text: '剪稿为空。在时间轴上拖动框选，或在下方填写起止毫秒，然后点「加入选段」。同一区间可重复加入，成片中会各取一次。',
        }),
      );
      return;
    }

    const source = this.source;
    const planSource = planSourceOf(source);
    const rangeCounts = new Map<string, number>();
    for (const clip of this.doc.clips) {
      const key = `${clip.sourceStartMs}|${clip.sourceEndMs}`;
      rangeCounts.set(key, (rangeCounts.get(key) ?? 0) + 1);
    }

    this.doc.clips.forEach((clip, index) => {
      let spanText = '区间无效';
      let spanSamples = 0;
      try {
        const span = validateSourceRange(clip.sourceStartMs, clip.sourceEndMs, planSource);
        spanSamples = span.endSample - span.startSample;
        spanText = `${formatMsValue(spanSamples / source.sampleRate * 1000)} ms · ${formatNumber(spanSamples)} 样点`;
      } catch (error) {
        spanText = error instanceof Error ? error.message : String(error);
      }

      const startInput = el('input', {
        type: 'number',
        step: '1',
        min: '0',
        value: String(clip.sourceStartMs),
        'aria-label': `第 ${index + 1} 段起点毫秒`,
      });
      const endInput = el('input', {
        type: 'number',
        step: '1',
        min: '0',
        value: String(clip.sourceEndMs),
        'aria-label': `第 ${index + 1} 段终点毫秒`,
      });
      const apply = () => {
        try {
          const startMs = parseMsInput(startInput.value, '起点');
          const endMs = parseMsInput(endInput.value, '终点');
          this.updateClip(clip.id, { sourceStartMs: startMs, sourceEndMs: endMs });
        } catch (error) {
          this.setFlash('error', error instanceof Error ? error.message : String(error));
          this.renderClips();
        }
      };
      for (const input of [startInput, endInput]) {
        input.addEventListener('change', apply);
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            apply();
          }
        });
      }

      const count = rangeCounts.get(`${clip.sourceStartMs}|${clip.sourceEndMs}`) ?? 1;
      const isPreviewing = this.preview?.clipId === clip.id;

      const card = el(
        'div',
        { class: `clip-card${isPreviewing ? ' playing' : ''}`, dataset: { clipId: clip.id } },
        el(
          'div',
          { class: 'clip-top' },
          el('span', { class: 'clip-index', text: `#${index + 1}` }),
          el('span', { class: 'tiny muted', text: '源录音区间' }),
          count > 1 ? el('span', { class: 'badge stale reuse-flag', text: `同段复用 ×${count}` }) : null,
          el('span', { class: 'spacer' }),
          el('button', {
            class: 'small',
            text: isPreviewing ? '停止' : '试听',
            title: '从本段起点试听原声，到终点自动停止',
            onclick: () => this.previewClip(clip),
          }),
          el('button', {
            class: 'small icon',
            text: '↑',
            title: '上移',
            disabled: index === 0,
            onclick: () => this.moveClip(index, -1),
          }),
          el('button', {
            class: 'small icon',
            text: '↓',
            title: '下移',
            disabled: index === this.doc.clips.length - 1,
            onclick: () => this.moveClip(index, 1),
          }),
          el('button', {
            class: 'small',
            text: '复制',
            title: '再次取用同一段',
            'data-testid': 'duplicate-clip',
            onclick: () => this.duplicateClip(clip),
          }),
          el('button', {
            class: 'small danger',
            text: '删除',
            onclick: () => this.removeClip(clip.id),
          }),
        ),
        el(
          'div',
          { class: 'clip-nums' },
          el('label', {}, '起点 ms', startInput),
          el('label', {}, '终点 ms', endInput),
        ),
        el(
          'div',
          { class: 'meta-line' },
          el('span', { text: spanText }),
          el('span', { text: '起止毫秒换算样点时向下取整' }),
          el('span', { class: 'mono', text: `source[${sampleRangeLabel(clip, source.sampleRate, source.samples.length)}]` }),
        ),
      );
      this.clipsBody.append(card);
    });
  }

  private renderMutes(): void {
    clear(this.mutesBody);
    this.muteCountBadge.textContent = `${this.doc.mutes.length} 处`;
    if (!this.source) {
      this.mutesBody.append(el('p', { class: 'empty-hint', text: '载入原声后可标注人名静音区间。' }));
      return;
    }
    if (this.doc.mutes.length === 0) {
      this.mutesBody.append(el('p', { class: 'empty-hint', text: '还没有静音区间。添加后会在原声波形上以橙色标出，导出时区间内样点写 0。' }));
      return;
    }
    const planSource = planSourceOf(this.source);
    const sorted = [...this.doc.mutes].sort((a, b) => a.startMs - b.startMs);
    for (const mute of sorted) {
      const personInput = el('input', {
        type: 'text',
        value: mute.person,
        maxlength: '40',
        'aria-label': '人名',
        placeholder: '人名',
      });
      const startInput = el('input', { type: 'number', step: '1', min: '0', value: String(mute.startMs), 'aria-label': '静音起点毫秒' });
      const endInput = el('input', { type: 'number', step: '1', min: '0', value: String(mute.endMs), 'aria-label': '静音终点毫秒' });
      let overlapText = '';
      try {
        const span = validateSourceRange(mute.startMs, mute.endMs, planSource, '静音区间');
        overlapText = `样点 ${formatNumber(span.startSample)}–${formatNumber(span.endSample)}`;
      } catch (error) {
        overlapText = error instanceof Error ? error.message : String(error);
      }

      const apply = () => {
        try {
          const person = personInput.value.trim();
          const startMs = parseMsInput(startInput.value, '静音起点');
          const endMs = parseMsInput(endInput.value, '静音终点');
          this.updateMute(mute.id, { person, startMs, endMs });
        } catch (error) {
          this.setFlash('error', error instanceof Error ? error.message : String(error));
          this.renderMutes();
        }
      };
      for (const input of [personInput, startInput, endInput]) {
        input.addEventListener('change', apply);
        input.addEventListener('keydown', (event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            apply();
          }
        });
      }

      this.mutesBody.append(
        el(
          'div',
          { class: 'mute-card' },
          el('label', {}, '人名', personInput),
          el('label', {}, '起点 ms', startInput),
          el('label', {}, '终点 ms', endInput),
          el(
            'div',
            { class: 'stack', style: 'gap:2px;align-items:flex-end' },
            el('button', { class: 'small danger', text: '删除', onclick: () => this.removeMute(mute.id) }),
            el('span', { class: 'tiny faint mono', text: overlapText }),
          ),
        ),
      );
    }
  }

  private renderExportSummary(): void {
    this.renderExportBody();
  }

  private renderExportBody(): void {
    const state = this.exportCtl.getState();
    clear(this.exportBody);

    if (!this.source) {
      this.exportBody.append(el('p', { class: 'empty-hint', text: '载入录音并加入选段后即可生成成片。' }));
      return;
    }

    let plan: ExportPlan | null = null;
    let planError: string | null = null;
    if (this.doc.clips.length === 0) {
      planError = '剪稿为空，暂无成片计划。';
    } else {
      try {
        plan = buildExportPlan(this.doc, planSourceOf(this.source));
      } catch (error) {
        planError = error instanceof Error ? error.message : String(error);
      }
    }

    if (plan) {
      const muted = countMutedSamples(plan);
      const durationMs = planDurationMs(plan);
      this.exportBody.append(
        el(
          'dl',
          { class: 'kv', style: 'max-width:420px' },
          kv('成片时长', `${formatDurationMs(durationMs)}（${formatMsValue(durationMs)} ms）`),
          kv('成片样点', formatNumber(plan.totalSamples)),
          kv('选段数', `${plan.clipCount} 段`),
          kv('被遮盖样点', `${formatNumber(muted)}（${formatPercent(plan.totalSamples ? muted / plan.totalSamples : 0)}）`),
          kv('预计文件', formatBytes(44 + plan.totalSamples * 2)),
          kv('剪稿版本', `第 ${state.revision} 版`),
        ),
        el('p', {
          class: 'tiny faint',
          text: '遮盖样点会写 0，但成片长度不变；同一段被多次取用时，每次取用各自判定遮盖。',
        }),
      );
    } else {
      this.exportBody.append(el('div', { class: 'notice warn', text: planError ?? '暂无可生成的剪稿。' }));
    }

    const buttonRow = el(
      'div',
      { class: 'row' },
      el('button', {
        class: 'primary',
        text: state.phase === 'rendering' ? '生成中…' : state.phase === 'ready' ? '重新生成' : '生成成片 WAV',
        'data-testid': 'generate',
        disabled: !plan || state.phase === 'rendering',
        onclick: () => void this.onGenerate(),
      }),
      state.phase === 'rendering'
        ? el('button', { class: 'small', text: '取消本次生成', onclick: () => this.exportCtl.cancelActive() })
        : null,
      plan ? el('span', { class: 'tiny faint', text: `按第 ${state.revision} 版剪稿生成` }) : null,
    );
    this.exportBody.append(buttonRow);

    if (state.phase === 'rendering') {
      const fill = el('div', { class: 'progress-fill' });
      fill.style.width = formatPercent(state.progress);
      this.exportBody.append(
        el(
          'div',
          { class: 'stack', style: 'gap:6px' },
          el('div', { class: 'progress-track' }, fill),
          el('p', {
            class: 'tiny muted',
            text: `正在生成：${formatPercent(state.progress)}（${formatNumber(state.producedSamples)} / ${formatNumber(state.totalSamples)} 样点）。生成期间可继续剪辑；任何改动都会立即撤下旧下载入口并作废本次任务。`,
          }),
        ),
      );
    }

    if (state.phase === 'ready' && state.downloadUrl) {
      this.exportBody.append(
        el(
          'div',
          { class: 'download-box' },
          el(
            'div',
            { class: 'file-row' },
            el('span', { class: 'file-name mono', text: state.fileName ?? '成片.wav' }),
            el('span', { class: 'badge ok', text: '可下载' }),
          ),
          el('p', {
            class: 'tiny muted',
            text: `时长 ${state.durationMs !== null ? formatDurationMs(state.durationMs) : '—'} · ${state.clipCount ?? 0} 段 · ${formatBytes(state.sizeBytes)} · 由第 ${state.revision} 版剪稿生成`,
          }),
          el(
            'div',
            { class: 'row' },
            el('a', {
              class: 'download-button',
              'data-testid': 'download',
              href: state.downloadUrl,
              download: state.fileName ?? '成片.wav',
              text: '下载成片 WAV',
            }),
            el('span', { class: 'tiny faint', text: '剪稿一改动，此入口立即失效' }),
          ),
        ),
      );
    }

    if (state.phase === 'error') {
      this.exportBody.append(el('div', { class: 'notice error', text: `生成失败：${state.error ?? '未知错误'}` }));
    }

    if (state.phase === 'idle' && this.lastPublishedRevision !== null) {
      this.exportBody.append(
        el('div', {
          class: 'notice warn',
          text: `剪稿已改动（当前第 ${state.revision} 版），上一版成片已撤下。请重新生成；旧任务即使随后完成也不会恢复下载。`,
        }),
      );
    }

    this.exportBody.append(
      el(
        'details',
        { class: 'help' },
        el('summary', { text: '规则说明' }),
        el(
          'ul',
          {},
          el('li', { text: '起止毫秒换算为源录音样点时向下取整（floor(ms × 采样率 / 1000)）。' }),
          el('li', { text: '成片按选段列表顺序拼接；同一源区间可多次加入，每次都独立取用。' }),
          el('li', { text: '凡取自静音区间的样点，导出时写为 0；成片总时长与样点数按原选段计算，不缩短。' }),
          el('li', { text: '静音区间以源录音毫秒标注，与选段取用次数无关。' }),
          el('li', { text: '剪稿每次改动都会升级版本、撤下旧下载入口并作废正在生成的任务；旧产物晚到也不会再发布。' }),
        ),
      ),
    );
  }

  private updateExportState(state: ExportState): void {
    if (state.phase === 'ready') this.lastPublishedRevision = state.revision;
    this.renderExportBody();
  }

  /* ============================ 时间轴同步 ============================ */

  private syncTimeline(): void {
    if (!this.timeline || !this.source) return;
    this.timeline.update({
      durationMs: this.source.durationMs,
      sampleRate: this.source.sampleRate,
      peaks: this.peaks ?? computePeaksSyncEmpty(),
      clips: this.doc.clips,
      mutes: this.doc.mutes,
    });
  }

  private setSelection(startMs: number, endMs: number): void {
    const start = Math.round(Math.min(startMs, endMs) * 1000) / 1000;
    const end = Math.round(Math.max(startMs, endMs) * 1000) / 1000;
    if (end - start < 1) {
      this.setFlash('warn', '选区不足 1 毫秒，请重新框选。');
      return;
    }
    this.selection = { startMs: start, endMs: end };
    this.selectionStartInput.value = formatMsValue(start);
    this.selectionEndInput.value = formatMsValue(end);
    this.renderSelectionInfo();
    this.setFlash('', '');
  }

  private normalizeSelectionInputs(): void {
    try {
      const startMs = parseMsInput(this.selectionStartInput.value, '选区起点');
      const endMs = parseMsInput(this.selectionEndInput.value, '选区终点');
      if (!this.source) throw new Error('尚未载入录音。');
      validateSourceRange(startMs, endMs, planSourceOf(this.source));
      this.selection = { startMs, endMs };
      this.renderSelectionInfo();
    } catch (error) {
      this.setFlash('error', error instanceof Error ? error.message : String(error));
    }
  }

  private seekTo(ms: number): void {
    if (!this.source) return;
    this.audio.currentTime = Math.min(this.source.durationMs, Math.max(0, ms)) / 1000;
    this.timeline?.setPlayhead(ms);
  }

  private previewClip(clip: Clip): void {
    if (!this.source) return;
    if (this.preview?.clipId === clip.id) {
      this.audio.pause();
      this.preview = null;
      this.timeline?.setHighlight(null);
      this.renderClips();
      return;
    }
    validateSourceRange(clip.sourceStartMs, clip.sourceEndMs, planSourceOf(this.source));
    this.preview = { clipId: clip.id, endMs: clip.sourceEndMs };
    this.timeline?.setHighlight(clip.id);
    this.audio.currentTime = clip.sourceStartMs / 1000;
    this.audio.play().catch(() => {
      this.preview = null;
      this.timeline?.setHighlight(null);
      this.setFlash('warn', '浏览器不允许自动播放，请点播放器上的播放键。');
    });
    this.renderClips();
  }

  private playheadRaf = 0;

  /** 播放期间的播放头刷新与「试听到段尾自动停止」。 */
  private startPlayheadLoop(): void {
    this.stopPlayheadLoop();
    const tick = () => {
      const ms = this.audio.currentTime * 1000;
      this.timeline?.setPlayhead(ms);
      if (this.preview && ms >= this.preview.endMs) {
        this.audio.pause();
        this.preview = null;
        this.timeline?.setHighlight(null);
        this.renderClips();
        return;
      }
      this.playheadRaf = requestAnimationFrame(tick);
    };
    this.playheadRaf = requestAnimationFrame(tick);
  }

  private stopPlayheadLoop(): void {
    if (this.playheadRaf) cancelAnimationFrame(this.playheadRaf);
    this.playheadRaf = 0;
  }

  /* ============================ 载入 ============================ */

  private async handleFile(file: File): Promise<void> {
    this.setFlash('', '正在读取录音…');
    this.peakGeneration += 1;
    const gen = this.peakGeneration;
    try {
      const loaded = await loadSourceFile(file);
      if (gen !== this.peakGeneration) return;
      if (this.source) URL.revokeObjectURL(this.source.audioUrl);
      this.source = loaded;
      this.peaks = null;
      this.doc = { clips: [], mutes: [] };
      this.selection = null;
      this.preview = null;
      this.lastPublishedRevision = null;
      this.exportCtl.notifyDocChanged();
      this.audio.src = loaded.audioUrl;
      this.selectionStartInput.value = '';
      this.selectionEndInput.value = '';
      this.mutePersonInput.value = '';
      this.muteStartInput.value = '';
      this.muteEndInput.value = '';
      this.renderAll();
      this.setFlash('', '正在计算波形…');
      const peaks = await computePeaks(loaded.samples, 3600);
      if (gen !== this.peakGeneration) return;
      this.peaks = peaks;
      this.syncTimeline();
      this.setFlash('ok', `已载入「${loaded.fileName}」：${formatDurationMs(loaded.durationMs)}，${formatNumber(loaded.sampleRate)} Hz，单声道 PCM16。`);
    } catch (error) {
      if (gen !== this.peakGeneration) return;
      this.setFlash('error', error instanceof Error ? error.message : String(error));
    }
  }

  /* ============================ 剪稿操作 ============================ */

  private commitDoc(next: EditDoc): void {
    this.doc = next;
    this.exportCtl.notifyDocChanged();
    this.renderClips();
    this.renderMutes();
    this.renderExportBody();
    this.syncTimeline();
  }

  private addClipFromSelection(): void {
    if (!this.source) return;
    try {
      const startMs = parseMsInput(this.selectionStartInput.value, '选区起点');
      const endMs = parseMsInput(this.selectionEndInput.value, '选区终点');
      const span = validateSourceRange(startMs, endMs, planSourceOf(this.source));
      const clip: Clip = {
        id: newId(),
        sourceStartMs: startMs,
        sourceEndMs: endMs,
      };
      this.selection = { startMs, endMs };
      this.commitDoc({ ...this.doc, clips: [...this.doc.clips, clip] });
      this.setFlash('ok', `已加入第 ${this.doc.clips.length} 段：${formatMsValue(startMs)} → ${formatMsValue(endMs)} ms（${formatNumber(span.endSample - span.startSample)} 样点）。`);
    } catch (error) {
      this.setFlash('error', error instanceof Error ? error.message : String(error));
    }
  }

  private updateClip(id: string, patch: Partial<Pick<Clip, 'sourceStartMs' | 'sourceEndMs'>>): void {
    if (!this.source) return;
    const clip = this.doc.clips.find((c) => c.id === id);
    if (!clip) return;
    const next = { ...clip, ...patch };
    validateSourceRange(next.sourceStartMs, next.sourceEndMs, planSourceOf(this.source));
    this.commitDoc({
      ...this.doc,
      clips: this.doc.clips.map((c) => (c.id === id ? next : c)),
    });
    this.setFlash('ok', '选段已更新，旧下载入口已撤下。');
  }

  private removeClip(id: string): void {
    this.commitDoc({ ...this.doc, clips: this.doc.clips.filter((c) => c.id !== id) });
    this.setFlash('ok', '选段已删除。');
  }

  private moveClip(index: number, delta: number): void {
    const target = index + delta;
    if (target < 0 || target >= this.doc.clips.length) return;
    const clips = [...this.doc.clips];
    const [moved] = clips.splice(index, 1);
    clips.splice(target, 0, moved);
    this.commitDoc({ ...this.doc, clips });
    this.setFlash('ok', `第 ${index + 1} 段已移到第 ${target + 1} 位。`);
  }

  private duplicateClip(clip: Clip): void {
    if (!this.source) return;
    validateSourceRange(clip.sourceStartMs, clip.sourceEndMs, planSourceOf(this.source));
    const copy: Clip = { ...clip, id: newId() };
    this.commitDoc({ ...this.doc, clips: [...this.doc.clips, copy] });
    this.setFlash('ok', '已再次取用同一段；成片中两次取用各自独立。');
  }

  private addMute(): void {
    if (!this.source) return;
    try {
      const person = this.mutePersonInput.value.trim() || '未署名';
      const startMs = parseMsInput(this.muteStartInput.value, '静音起点');
      const endMs = parseMsInput(this.muteEndInput.value, '静音终点');
      validateSourceRange(startMs, endMs, planSourceOf(this.source), '静音区间');
      const mute: MuteRange = { id: newId(), person, startMs, endMs };
      this.commitDoc({ ...this.doc, mutes: [...this.doc.mutes, mute] });
      this.mutePersonInput.value = '';
      this.muteStartInput.value = '';
      this.muteEndInput.value = '';
      this.setFlash('ok', `已添加「${person}」的静音区间：${formatMsValue(startMs)} → ${formatMsValue(endMs)} ms。`);
    } catch (error) {
      this.setFlash('error', error instanceof Error ? error.message : String(error));
    }
  }

  private updateMute(id: string, patch: Partial<Omit<MuteRange, 'id'>>): void {
    if (!this.source) return;
    const mute = this.doc.mutes.find((m) => m.id === id);
    if (!mute) return;
    const next = { ...mute, ...patch };
    validateSourceRange(next.startMs, next.endMs, planSourceOf(this.source), '静音区间');
    this.commitDoc({
      ...this.doc,
      mutes: this.doc.mutes.map((m) => (m.id === id ? next : m)),
    });
    this.setFlash('ok', '静音区间已更新，旧下载入口已撤下。');
  }

  private removeMute(id: string): void {
    this.commitDoc({ ...this.doc, mutes: this.doc.mutes.filter((m) => m.id !== id) });
    this.setFlash('ok', '静音区间已删除。');
  }

  private prefillMuteFromSelection(): void {
    if (!this.source) return;
    try {
      const startMs = parseMsInput(this.selectionStartInput.value, '选区起点');
      const endMs = parseMsInput(this.selectionEndInput.value, '选区终点');
      validateSourceRange(startMs, endMs, planSourceOf(this.source), '静音区间');
      this.muteStartInput.value = formatMsValue(startMs);
      this.muteEndInput.value = formatMsValue(endMs);
      this.mutePersonInput.focus();
      this.muteStartInput.scrollIntoView({ block: 'center', behavior: 'smooth' });
      this.setFlash('', '已在静音区间表单中填入当前选区，补充人名后点「添加静音区间」。');
    } catch (error) {
      this.setFlash('error', error instanceof Error ? error.message : String(error));
    }
  }

  /* ============================ 生成 ============================ */

  private async onGenerate(): Promise<void> {
    if (!this.source) return;
    let plan: ExportPlan;
    try {
      plan = buildExportPlan(this.doc, planSourceOf(this.source));
    } catch (error) {
      this.setFlash('error', error instanceof Error ? error.message : String(error));
      if (error instanceof EditError) this.renderExportBody();
      return;
    }
    const sourceSamples = this.source.samples;
    const sourceRate = this.source.sampleRate;
    this.setFlash('', '正在生成成片…');

    const ok = await this.exportCtl.generate(async ({ signal, onProgress }) => {
      const bytes = await renderPlanToWavAsync(
        plan,
        sourceSamples,
        {
          onProgress,
          isCancelled: () => signal.aborted,
          chunkSamples: Math.max(120_000, Math.floor(sourceRate / 4)),
        },
      );
      if (!bytes) return null;
      if (App.renderDelayMs) await new Promise((r) => setTimeout(r, App.renderDelayMs ?? 0));
      return {
        bytes,
        durationMs: (plan.totalSamples / sourceRate) * 1000,
        clipCount: plan.clipCount,
      };
    }, plan.totalSamples);

    const state = this.exportCtl.getState();
    if (ok) {
      this.setFlash('ok', '成片已生成，下载入口见下方；剪稿一改动入口即失效。');
    } else if (state.phase === 'idle') {
      this.setFlash('warn', '本次生成已被取消或剪稿已改动，未发布成片。');
    } else if (state.phase === 'error') {
      this.setFlash('error', `生成失败：${state.error}`);
    }
  }

  /** 供调试与自动化检查读取当前剪稿（只读快照）。 */
  getSnapshot(): { doc: EditDoc; source: LoadedSource | null; exportState: ExportState } {
    return { doc: structuredClone(this.doc), source: this.source, exportState: this.exportCtl.getState() };
  }
}

/* ============================ 小工具 ============================ */

function spec(label: string, value: string): HTMLElement {
  return el('div', {}, el('span', { class: 'k', text: label }), el('span', { class: 'v', text: value }));
}

function kv(label: string, value: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  fragment.append(el('dt', { text: label }), el('dd', { text: value }));
  return fragment;
}

function sampleRangeLabel(clip: Clip, sampleRate: number, length: number): string {
  const start = Math.floor((clip.sourceStartMs * sampleRate) / 1000);
  const end = Math.min(length, Math.floor((clip.sourceEndMs * sampleRate) / 1000));
  return `${formatNumber(start)}…${formatNumber(end)}`;
}

function computePeaksSyncEmpty(): Peaks {
  return { buckets: 1, min: new Float32Array(1), max: new Float32Array(1) };
}
