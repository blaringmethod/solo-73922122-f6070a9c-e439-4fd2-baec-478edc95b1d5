import { describe, expect, it } from 'vitest';
import { fingerprintBytes, shortFingerprint, toHex } from '../src/fingerprint';
import { DraftStore, DRAFT_STORAGE_KEY, MemoryStorage, type DraftRecord } from '../src/draftStore';
import type { EditDoc } from '../src/model';

function doc(clips: number, mutes = 0): EditDoc {
  return {
    clips: Array.from({ length: clips }, (_, i) => ({
      id: `c${i}`,
      sourceStartMs: i * 100,
      sourceEndMs: i * 100 + 50,
    })),
    mutes: Array.from({ length: mutes }, (_, i) => ({
      id: `m${i}`,
      person: `人${i}`,
      startMs: i * 200,
      endMs: i * 200 + 80,
    })),
  };
}

let clock = 1_700_000_000_000;
let counter = 0;
function makeStore(storage = new MemoryStorage()) {
  clock = 1_700_000_000_000;
  counter = 0;
  const store = new DraftStore({
    storage,
    now: () => clock,
    newId: () => `draft-${++counter}`,
  });
  return { store, storage, advance: (ms: number) => (clock += ms) };
}

const sourceInfo = {
  sourceName: '访谈甲.wav',
  sampleRate: 44100,
  sourceDurationMs: 3000,
  sourceLengthSamples: 132300,
};

describe('fingerprint：按完整文件内容认原声', () => {
  it('相同字节得到相同指纹；改一个字节指纹就不同；与文件名无关', async () => {
    const a = new Uint8Array([1, 2, 3, 4, 5]).buffer;
    const b = new Uint8Array([1, 2, 3, 4, 5]).buffer;
    const c = new Uint8Array([1, 2, 3, 4, 6]).buffer;
    const fa = await fingerprintBytes(a);
    const fb = await fingerprintBytes(b);
    const fc = await fingerprintBytes(c);
    expect(fa).toBe(fb);
    expect(fa).not.toBe(fc);
    expect(fa).toMatch(/^[0-9a-f]{64}$/);
    expect(shortFingerprint(fa)).toBe(`${fa.slice(0, 12)}…`);
    expect(toHex(new Uint8Array([0, 15, 255]))).toBe('000fff');
  });

  it('同样长度（同名同大小场景）内容不同也不会误认', async () => {
    const x = new Uint8Array(1024);
    const y = new Uint8Array(1024);
    y[1023] = 1;
    expect(await fingerprintBytes(x.buffer)).not.toBe(await fingerprintBytes(y.buffer));
  });
});

describe('DraftStore：本机留稿', () => {
  it('新建保存：生成 id、版本从 1 起，且只写一个 localStorage 键（剪稿信息，无音频）', () => {
    const { store, storage, advance } = makeStore();
    advance(10);
    const outcome = store.save({
      id: null,
      expectedRevision: null,
      sourceFingerprint: 'fp-a',
      ...sourceInfo,
      doc: doc(2, 1),
    });
    expect(outcome.outcome).toBe('saved');
    if (outcome.outcome !== 'saved') return;
    expect(outcome.record.id).toBe('draft-1');
    expect(outcome.record.revision).toBe(1);
    expect(outcome.record.sourceFingerprint).toBe('fp-a');
    expect(outcome.record.forkedFrom).toBeNull();

    const raw = storage.getItem(DRAFT_STORAGE_KEY)!;
    const parsed = JSON.parse(raw) as { drafts: DraftRecord[] };
    expect(parsed.drafts).toHaveLength(1);
    // 明确保证：落盘内容不含任何样点/音频字节字段（sourceLengthSamples 只是样点计数元数据）。
    const serialized = raw.toLowerCase();
    expect(serialized).not.toContain('"samples"');
    expect(serialized).not.toContain('audiourl');
    expect(serialized).not.toContain('"pcm"');
    expect(serialized).not.toContain('arraybuffer');
    expect(parsed.drafts[0].doc.clips).toHaveLength(2);
    expect(parsed.drafts[0].doc.mutes).toHaveLength(1);
  });

  it('再次保存同稿：版本递增，不新增记录', () => {
    const { store, advance } = makeStore();
    const first = store.save({ id: null, expectedRevision: null, sourceFingerprint: 'fp-a', ...sourceInfo, doc: doc(1) });
    expect(first.outcome).toBe('saved');
    if (first.outcome !== 'saved') return;
    advance(100);
    const second = store.save({
      id: first.record.id,
      expectedRevision: 1,
      sourceFingerprint: 'fp-a',
      ...sourceInfo,
      doc: doc(3),
    });
    expect(second.outcome).toBe('saved');
    if (second.outcome !== 'saved') return;
    expect(second.record.id).toBe(first.record.id);
    expect(second.record.revision).toBe(2);
    expect(second.record.doc.clips).toHaveLength(3);
    expect(store.list()).toHaveLength(1);
  });

  it('按指纹匹配：改名的同一文件照用；同名同大小内容不同不套稿', async () => {
    const { store } = makeStore();
    const sameBytes = new Uint8Array([9, 8, 7]).buffer;
    const renamedBytes = new Uint8Array([9, 8, 7]).buffer;
    const differentBytes = new Uint8Array([9, 8, 6]).buffer;
    const fpOriginal = await fingerprintBytes(sameBytes);
    const fpRenamed = await fingerprintBytes(renamedBytes);
    const fpDifferent = await fingerprintBytes(differentBytes);
    expect(fpOriginal).toBe(fpRenamed);
    expect(fpOriginal).not.toBe(fpDifferent);

    store.save({ id: null, expectedRevision: null, sourceFingerprint: fpOriginal, ...sourceInfo, doc: doc(1) });

    // 改名 → 仍匹配同一份稿
    const renamedMatches = store.findByFingerprint(fpRenamed);
    expect(renamedMatches).toHaveLength(1);

    // 内容不同（即便文件同名同大小）→ 零匹配
    expect(store.findByFingerprint(fpDifferent)).toHaveLength(0);
  });

  it('两份不同原声的稿互不干扰', () => {
    const { store } = makeStore();
    store.save({ id: null, expectedRevision: null, sourceFingerprint: 'fp-a', ...sourceInfo, doc: doc(1) });
    store.save({ id: null, expectedRevision: null, sourceFingerprint: 'fp-b', ...sourceInfo, sourceName: '访谈乙.wav', doc: doc(2) });
    expect(store.findByFingerprint('fp-a')).toHaveLength(1);
    expect(store.findByFingerprint('fp-b')).toHaveLength(1);
    expect(store.list()).toHaveLength(2);
  });

  it('两页并发：后存的一份另列为分叉稿，之后各存各的', () => {
    const { store, advance } = makeStore();
    const base = store.save({ id: null, expectedRevision: null, sourceFingerprint: 'fp-a', ...sourceInfo, doc: doc(1) });
    expect(base.outcome).toBe('saved');
    if (base.outcome !== 'saved') return;

    // 页面 A 先存：版本 1 → 2
    advance(50);
    const a = store.save({
      id: base.record.id,
      expectedRevision: 1,
      sourceFingerprint: 'fp-a',
      ...sourceInfo,
      doc: doc(2),
    });
    expect(a.outcome).toBe('saved');
    if (a.outcome !== 'saved') return;
    expect(a.record.revision).toBe(2);

    // 页面 B 仍基于版本 1 保存：期望版本对不上 → 分叉新稿
    advance(50);
    const b = store.save({
      id: base.record.id,
      expectedRevision: 1,
      sourceFingerprint: 'fp-a',
      ...sourceInfo,
      doc: doc(4),
    });
    expect(b.outcome).toBe('forked');
    if (b.outcome !== 'forked') return;
    expect(b.record.id).not.toBe(base.record.id);
    expect(b.record.revision).toBe(1);
    expect(b.record.forkedFrom).toEqual({ id: base.record.id, revision: 2 });
    expect(b.record.doc.clips).toHaveLength(4);

    // 两份稿都在，且之后各自继续保存互不影响
    const all = store.findByFingerprint('fp-a');
    expect(all).toHaveLength(2);
    advance(50);
    const b2 = store.save({
      id: b.record.id,
      expectedRevision: 1,
      sourceFingerprint: 'fp-a',
      ...sourceInfo,
      doc: doc(5),
    });
    expect(b2.outcome).toBe('saved');
    if (b2.outcome !== 'saved') return;
    expect(b2.record.revision).toBe(2);
    expect(store.get(a.record.id)?.revision).toBe(2);
    expect(store.get(b.record.id)?.revision).toBe(2);
  });

  it('get / remove / 按更新时间倒序', () => {
    const { store, advance } = makeStore();
    const r1 = store.save({ id: null, expectedRevision: null, sourceFingerprint: 'fp-a', ...sourceInfo, doc: doc(1) });
    advance(1000);
    const r2 = store.save({ id: null, expectedRevision: null, sourceFingerprint: 'fp-a', ...sourceInfo, doc: doc(2) });
    if (r1.outcome !== 'saved' || r2.outcome !== 'saved') throw new Error('前置保存失败');
    const matches = store.findByFingerprint('fp-a');
    expect(matches[0].id).toBe(r2.record.id);
    expect(store.get(r1.record.id)?.id).toBe(r1.record.id);
    store.remove(r1.record.id);
    expect(store.get(r1.record.id)).toBeNull();
    expect(store.list()).toHaveLength(1);
  });

  it('保存的是深拷贝：之后再改页面上的剪稿不影响已存记录', () => {
    const { store } = makeStore();
    const d = doc(1);
    const saved = store.save({ id: null, expectedRevision: null, sourceFingerprint: 'fp-a', ...sourceInfo, doc: d });
    if (saved.outcome !== 'saved') throw new Error('前置保存失败');
    d.clips.push({ id: 'extra', sourceStartMs: 1, sourceEndMs: 2 });
    expect(store.get(saved.record.id)?.doc.clips).toHaveLength(1);
  });

  it('写入失败时抛 DraftStoreError 且旧数据原样保留', () => {
    const storage = new MemoryStorage();
    const { store } = makeStore(storage);
    const first = store.save({ id: null, expectedRevision: null, sourceFingerprint: 'fp-a', ...sourceInfo, doc: doc(1) });
    if (first.outcome !== 'saved') throw new Error('前置保存失败');

    storage.failWrites = true;
    expect(() =>
      store.save({ id: first.record.id, expectedRevision: 1, sourceFingerprint: 'fp-a', ...sourceInfo, doc: doc(2) }),
    ).toThrow(/写入本机留稿失败/);
    storage.failWrites = false;

    // 上次存好的稿仍可打开，内容是旧版
    const remaining = store.get(first.record.id)!;
    expect(remaining.revision).toBe(1);
    expect(remaining.doc.clips).toHaveLength(1);
  });

  it('索引损坏（非法 JSON）不抛错，按空索引处理并可重新写入', () => {
    const storage = new MemoryStorage();
    storage.setItem(DRAFT_STORAGE_KEY, '{不是合法 json');
    const { store } = makeStore(storage);
    expect(store.list()).toEqual([]);
    const saved = store.save({ id: null, expectedRevision: null, sourceFingerprint: 'fp-a', ...sourceInfo, doc: doc(1) });
    expect(saved.outcome).toBe('saved');
    expect(store.list()).toHaveLength(1);
  });

  it('读存储抛错时 list 转为 DraftStoreError', () => {
    const throwing: MemoryStorage = new MemoryStorage();
    const origGet = throwing.getItem.bind(throwing);
    throwing.getItem = (key: string) => {
      if (key === DRAFT_STORAGE_KEY) throw new Error('存储被禁用');
      return origGet(key);
    };
    const { store } = makeStore(throwing);
    expect(() => store.list()).toThrow(/读取本机留稿失败/);
  });
});
