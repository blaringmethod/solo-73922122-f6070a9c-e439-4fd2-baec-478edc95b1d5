/**
 * 本机留稿（localStorage）。
 *
 * 只存剪稿信息：选段、静音标记、顺序与原声指纹；不存任何音频字节，
 * 也不存成片。每条记录对应一份可独立续剪的稿。
 *
 * 匹配规则：按原声完整字节的 SHA-256 指纹找稿。
 *  - 改名但内容相同：指纹一致，照常匹配；
 *  - 同名同大小但内容不同：指纹不同，互不套用。
 *
 * 两页并发：两页从同一已存版本各自改起，第二页保存时发现记录已被
 * 另一页推进（期望版本号对不上），就另存为一份新稿（fork），之后两份各存各的。
 */

import type { EditDoc } from './model';

export const DRAFT_STORAGE_KEY = 'oral-history.drafts.v1';
export const DRAFT_SCHEMA_VERSION = 1;

/** 与 localStorage 同构的最小存储接口，便于测试注入内存实现。 */
export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** 一份剪稿的持久化形态。注意：不含任何音频数据。 */
export interface DraftRecord {
  /** 本稿自身的 id（localStorage 内唯一）。 */
  id: string;
  schemaVersion: number;
  /** 原声完整字节的 SHA-256（小写十六进制）。 */
  sourceFingerprint: string;
  /** 最近一次载入时看到的文件名，仅用于列表辨识；不参与匹配。 */
  sourceName: string;
  sampleRate: number;
  sourceDurationMs: number;
  sourceLengthSamples: number;
  doc: EditDoc;
  /** 本稿自身的保存版本号，每次成功保存 +1。 */
  revision: number;
  /** 若由并发分叉产生，记录分叉自哪份稿的哪个版本。 */
  forkedFrom: { id: string; revision: number } | null;
  createdAt: number;
  updatedAt: number;
}

export type SaveOutcome =
  | { outcome: 'saved'; record: DraftRecord }
  | { outcome: 'forked'; record: DraftRecord; base: DraftRecord };

export class DraftStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DraftStoreError';
  }
}

export interface DraftStoreOptions {
  storage?: KeyValueStorage;
  now?: () => number;
  newId?: () => string;
}

interface IndexShape {
  schemaVersion: number;
  drafts: DraftRecord[];
}

function defaultStorage(): KeyValueStorage {
  if (typeof localStorage === 'undefined') {
    throw new DraftStoreError('当前环境不支持本机存储（localStorage 不可用）。');
  }
  return localStorage;
}

function defaultNewId(): string {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) return crypto.randomUUID();
  return `draft-${Math.random().toString(36).slice(2)}-${Date.now()}`;
}

/** 深拷贝剪稿，避免存进去之后被页面上的后续改动连带修改。 */
function cloneDoc(doc: EditDoc): EditDoc {
  return {
    clips: doc.clips.map((clip) => ({ ...clip })),
    mutes: doc.mutes.map((mute) => ({ ...mute })),
  };
}

export class DraftStore {
  private readonly storage: KeyValueStorage;
  private readonly now: () => number;
  private readonly newId: () => string;

  constructor(options: DraftStoreOptions = {}) {
    this.storage = options.storage ?? defaultStorage();
    this.now = options.now ?? (() => Date.now());
    this.newId = options.newId ?? defaultNewId;
  }

  /** 读出全部留稿。索引损坏时不抛错，按空索引处理（避免坏数据卡死页面）。 */
  list(): DraftRecord[] {
    let raw: string | null;
    try {
      raw = this.storage.getItem(DRAFT_STORAGE_KEY);
    } catch (error) {
      throw new DraftStoreError(`读取本机留稿失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (!raw) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    if (!isIndex(parsed)) return [];
    return parsed.drafts.filter(isRecord).map((record) => structuredClone(record));
  }

  /** 按原声指纹找匹配的稿，最近保存的排前面。 */
  findByFingerprint(sourceFingerprint: string): DraftRecord[] {
    return this.list()
      .filter((record) => record.sourceFingerprint === sourceFingerprint)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): DraftRecord | null {
    const found = this.list().find((record) => record.id === id);
    return found ? structuredClone(found) : null;
  }

  /**
   * 保存剪稿。
   * - id 为空：新建一份稿；
   * - id 存在且 expectedRevision 与记录当前版本一致：原地更新，版本 +1；
   * - 版本对不上（另一页已先存）：另存为一份新稿，返回 forked。
   *
   * 整次写入是单个 localStorage 键的一次 setItem，要么写进新值，
   * 要么抛错保留旧值，不会出现半份稿。
   */
  save(input: {
    id: string | null;
    expectedRevision: number | null;
    sourceFingerprint: string;
    sourceName: string;
    sampleRate: number;
    sourceDurationMs: number;
    sourceLengthSamples: number;
    doc: EditDoc;
  }): SaveOutcome {
    const drafts = this.list();
    const now = this.now();

    if (input.id !== null) {
      const index = drafts.findIndex((record) => record.id === input.id);
      if (index >= 0) {
        const current = drafts[index];
        if (current.revision !== input.expectedRevision) {
          // 另一个页面已经把这份稿推进了：不覆盖别人的改动，另列一份。
          const forked: DraftRecord = {
            id: this.newId(),
            schemaVersion: DRAFT_SCHEMA_VERSION,
            sourceFingerprint: input.sourceFingerprint,
            sourceName: input.sourceName,
            sampleRate: input.sampleRate,
            sourceDurationMs: input.sourceDurationMs,
            sourceLengthSamples: input.sourceLengthSamples,
            doc: cloneDoc(input.doc),
            revision: 1,
            forkedFrom: { id: current.id, revision: current.revision },
            createdAt: now,
            updatedAt: now,
          };
          this.writeAll([...drafts, forked]);
          return { outcome: 'forked', record: forked, base: structuredClone(current) };
        }
        const updated: DraftRecord = {
          ...current,
          sourceName: input.sourceName,
          sampleRate: input.sampleRate,
          sourceDurationMs: input.sourceDurationMs,
          sourceLengthSamples: input.sourceLengthSamples,
          doc: cloneDoc(input.doc),
          revision: current.revision + 1,
          updatedAt: now,
        };
        drafts[index] = updated;
        this.writeAll(drafts);
        return { outcome: 'saved', record: structuredClone(updated) };
      }
      // id 指向的记录已不在（例如用户清过站点数据）：当作新建处理，不丢当前改动。
    }

    const record: DraftRecord = {
      id: input.id ?? this.newId(),
      schemaVersion: DRAFT_SCHEMA_VERSION,
      sourceFingerprint: input.sourceFingerprint,
      sourceName: input.sourceName,
      sampleRate: input.sampleRate,
      sourceDurationMs: input.sourceDurationMs,
      sourceLengthSamples: input.sourceLengthSamples,
      doc: cloneDoc(input.doc),
      revision: 1,
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
    };
    this.writeAll([...drafts, record]);
    return { outcome: 'saved', record: structuredClone(record) };
  }

  /** 删除一份留稿（未提供界面入口，供测试与后续扩展使用）。 */
  remove(id: string): void {
    this.writeAll(this.list().filter((record) => record.id !== id));
  }

  private writeAll(drafts: DraftRecord[]): void {
    const payload: IndexShape = { schemaVersion: DRAFT_SCHEMA_VERSION, drafts };
    try {
      this.storage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(payload));
    } catch (error) {
      throw new DraftStoreError(`写入本机留稿失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function isIndex(value: unknown): value is IndexShape {
  return (
    typeof value === 'object' &&
    value !== null &&
    Array.isArray((value as IndexShape).drafts)
  );
}

function isRecord(value: unknown): value is DraftRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string' &&
    record.schemaVersion === DRAFT_SCHEMA_VERSION &&
    typeof record.sourceFingerprint === 'string' &&
    typeof record.sourceName === 'string' &&
    typeof record.sampleRate === 'number' &&
    typeof record.sourceDurationMs === 'number' &&
    typeof record.sourceLengthSamples === 'number' &&
    typeof record.revision === 'number' &&
    typeof record.createdAt === 'number' &&
    typeof record.updatedAt === 'number' &&
    isDoc(record.doc)
  );
}

function isDoc(value: unknown): value is EditDoc {
  if (typeof value !== 'object' || value === null) return false;
  const doc = value as Record<string, unknown>;
  return Array.isArray(doc.clips) && Array.isArray(doc.mutes);
}

/** 测试用内存存储；也可在 localStorage 彻底不可用时作为兜底。 */
export class MemoryStorage implements KeyValueStorage {
  private map = new Map<string, string>();
  /** 置 true 后所有写入抛错，用于模拟保存失败。 */
  failWrites = false;
  /** 写入时统一抛出的错误类型，模拟 QuotaExceededError。 */
  writeError: Error | null = null;

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  setItem(key: string, value: string): void {
    if (this.failWrites) {
      throw this.writeError ?? new Error('模拟写入失败（配额不足）');
    }
    this.map.set(key, value);
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }
}
