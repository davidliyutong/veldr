// @vitest-environment jsdom
//
// The two-tier store of where documents' views were left
// (renderer/src/lib/docViewState.ts): by pane in memory (with an ephemeral
// non-serializable field), by file in storage (stored subset), kind isolation,
// LRU-256 eviction, debounced writes flushed on pagehide/hidden, default-origin
// eviction, corrupt/unknown-kind rejection, pane pruning, and legacy envelope
// fail-closed parsing.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDocViewStateStore,
  defineDocViewKind,
  DOC_VIEW_STATE_MAX_ENTRIES,
  docViewState,
  isNonNegFinite,
  resetDocViewState,
} from '../../lib/docViewState';
import { memoryStorage } from './memoryStorage';
import { viewScrollStorageKey } from '../../lib/viewScroll';
import legacyVector from '../../../../spec/vectors/docViewState/v1-legacy.json';

interface ListDocViewState {
  kind: 'test.list';
  scrollTop: number;
}
const listDocView = defineDocViewKind<ListDocViewState>({
  kind: 'test.list',
  valid: (o) => isNonNegFinite(o.scrollTop),
  isDefault: (s) => s.scrollTop <= 0,
  stored: (s) => ({ kind: 'test.list', scrollTop: Math.round(s.scrollTop) }),
});

interface RichDocViewState {
  kind: 'test.rich';
  scrollTop: number;
  mode?: 'normal' | 'split';
  ephemeral?: { cursor: number };
}
const richDocView = defineDocViewKind<RichDocViewState>({
  kind: 'test.rich',
  valid: (o, persisted) =>
    isNonNegFinite(o.scrollTop) &&
    (o.mode === undefined || o.mode === 'normal' || o.mode === 'split') &&
    (!persisted || o.ephemeral === undefined),
  isDefault: (s) => s.scrollTop <= 0 && (s.mode === undefined || s.mode === 'normal') && s.ephemeral === undefined,
  stored: (s) => ({ kind: 'test.rich', scrollTop: s.scrollTop, ...(s.mode ? { mode: s.mode } : {}) }),
});

function openViewStore(namespace: string, storage = memoryStorage()) {
  return createDocViewStateStore({ namespace, storage, debounceMs: 0, attachLifecycle: false });
}

describe('DocViewStateStore', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetDocViewState();
  });

  it('prefers Tier 1 per-pane state (with ephemeral handle) and falls back to Tier 2 across panes/reloads', () => {
    const backing = memoryStorage();
    const store = openViewStore('doc-test', backing);

    const ephemeral = { cursor: 42 };
    const persisted: RichDocViewState = { kind: 'test.rich', scrollTop: 480, mode: 'split' };
    const fullState: RichDocViewState = { ...persisted, ephemeral };

    store.set({ m: 'box', pane: 'view:p1', path: '/repo/app.ts' }, fullState);

    // Tier 1 hit returns exact state including non-serializable ephemeral payload.
    expect(store.get({ m: 'box', pane: 'view:p1', path: '/repo/app.ts' }, richDocView)).toEqual(fullState);
    expect(store.getTier1('box', 'view:p1', '/repo/app.ts', richDocView)?.ephemeral).toBe(ephemeral);

    // Another pane opening the same file falls back to Tier 2 (serializable subset without ephemeral).
    expect(store.get({ m: 'box', pane: 'view:p2', path: '/repo/app.ts' }, richDocView)).toEqual(persisted);

    // Backing localStorage JSON never contains ephemeral payload.
    const raw = backing.data.get(viewScrollStorageKey('doc-test'))!;
    expect(raw).toBeDefined();
    expect(raw).not.toContain('ephemeral');

    // Deleting pane p1 removes Tier 1 while keeping Tier 2 intact.
    expect(store.deletePane('box', 'view:p1')).toBe(true);
    expect(store.getTier1('box', 'view:p1', '/repo/app.ts', richDocView)).toBeUndefined();
    expect(store.get({ m: 'box', pane: 'view:p1', path: '/repo/app.ts' }, richDocView)).toEqual(persisted);

    // Fresh store against the same storage (simulating app restart) rehydrates Tier 2 cleanly.
    const reloaded = openViewStore('doc-test', backing);
    expect(reloaded.get({ m: 'box', pane: 'view:new', path: '/repo/app.ts' }, richDocView)).toEqual(persisted);
  });

  it('keeps states of every defined kind, each read back only through its kind', () => {
    const backing = memoryStorage();
    const store = openViewStore('kinds', backing);

    const rich: RichDocViewState = { kind: 'test.rich', scrollTop: 810, mode: 'split' };
    const list: ListDocViewState = { kind: 'test.list', scrollTop: 320 };

    store.set({ m: 'm1', pane: 'view:1', path: '/README.md' }, rich);
    store.set({ m: 'm1', pane: 'preview:3', path: '/notes.txt' }, list);

    // Kind mismatch returns undefined safely rather than leaking wrong shape.
    expect(store.get({ m: 'm1', pane: 'view:1', path: '/README.md' }, listDocView)).toBeUndefined();
    expect(store.get({ m: 'm1', pane: 'preview:3', path: '/notes.txt' }, richDocView)).toBeUndefined();

    const reloaded = openViewStore('kinds', backing);
    expect(reloaded.get({ m: 'm1', path: '/README.md' }, richDocView)).toEqual(rich);
    expect(reloaded.get({ m: 'm1', path: '/notes.txt' }, listDocView)).toEqual(list);
  });

  it('keeps the 256 files read or written last', () => {
    const backing = memoryStorage();
    const store = openViewStore('lru-256', backing);

    for (let i = 1; i <= DOC_VIEW_STATE_MAX_ENTRIES; i++) {
      store.set({ m: 'm', path: `/doc-${i}.txt` }, { kind: 'test.list', scrollTop: i * 10 });
    }
    expect(store.tier2Size).toBe(256);

    // doc-1 read, doc-2 is the one read or written longest ago.
    expect(store.get({ m: 'm', path: '/doc-1.txt' }, listDocView)?.scrollTop).toBe(10);

    // Inserting entry 257 evicts doc-2 (least recently used), keeping doc-1.
    store.set({ m: 'm', path: '/doc-257.txt' }, { kind: 'test.list', scrollTop: 2570 });
    expect(store.tier2Size).toBe(256);
    expect(store.get({ m: 'm', path: '/doc-2.txt' }, listDocView)).toBeUndefined();
    expect(store.get({ m: 'm', path: '/doc-1.txt' }, listDocView)?.scrollTop).toBe(10);
    expect(store.get({ m: 'm', path: '/doc-257.txt' }, listDocView)?.scrollTop).toBe(2570);
  });

  it('debounces Tier 2 writes and flushes on explicit flush, pagehide, and hidden visibilitychange', () => {
    vi.useFakeTimers();
    const backing = memoryStorage();
    const store = createDocViewStateStore({
      namespace: 'debounce',
      storage: backing,
      debounceMs: 150,
      attachLifecycle: true,
    });

    try {
      store.set({ m: 'm', path: '/a.txt' }, { kind: 'test.list', scrollTop: 30 });
      store.set({ m: 'm', path: '/a.txt' }, { kind: 'test.list', scrollTop: 40 });
      expect(backing.writes).toBe(0);

      // pagehide flushes immediately without waiting for debounce timer.
      window.dispatchEvent(new Event('pagehide'));
      expect(backing.writes).toBe(1);

      // Next edit flushes on visibilitychange -> hidden.
      store.set({ m: 'm', path: '/a.txt' }, { kind: 'test.list', scrollTop: 50 });
      expect(backing.writes).toBe(1);
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(backing.writes).toBe(2);

      // Flush option on set writes synchronously.
      store.set({ m: 'm', path: '/a.txt' }, { kind: 'test.list', scrollTop: 60 }, { flush: true });
      expect(backing.writes).toBe(3);
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      store.dispose({ flush: false });
    }
  });

  it('evicts default origin states while keeping non-default modes and Tier 1 ephemeral state', () => {
    const backing = memoryStorage();
    const store = openViewStore('origin', backing);

    store.set({ m: 'm', path: '/p.txt' }, { kind: 'test.rich', scrollTop: 120, mode: 'split' });
    expect(store.tier2Size).toBe(1);
    store.set({ m: 'm', path: '/p.txt' }, { kind: 'test.rich', scrollTop: 0, mode: 'normal' });
    expect(store.tier2Size).toBe(0);

    // Non-default mode at scrollTop 0 stays saved.
    store.set({ m: 'm', path: '/p.txt' }, { kind: 'test.rich', scrollTop: 0, mode: 'split' });
    expect(store.tier2Size).toBe(1);

    // Ephemeral state at scrollTop 0 stays in Tier 1, while stored() drops it so Tier 2 stays empty.
    const ephemeral = { cursor: 7 };
    store.set({ m: 'm', pane: 'view:e1', path: '/ephemeral.txt' }, { kind: 'test.rich', scrollTop: 0, ephemeral });
    expect(store.getTier1('m', 'view:e1', '/ephemeral.txt', richDocView)?.ephemeral).toBe(ephemeral);
    expect(store.getTier2('m', '/ephemeral.txt', richDocView)).toBeUndefined();
  });

  it('strictly validates persisted entries and rejects corrupt, tampered, or unknown-kind Tier 2 payloads', () => {
    const backing = memoryStorage();
    backing.data.set(
      viewScrollStorageKey('corrupt'),
      JSON.stringify({
        v: 1,
        entries: [
          ['m\0/ok.txt', { kind: 'test.list', scrollTop: 90 }],
          ['m\0/bad-scroll.txt', { kind: 'test.list', scrollTop: -1 }],
          ['m\0/tampered.rich', { kind: 'test.rich', scrollTop: 10, ephemeral: { cursor: 1 } }],
          ['m\0/unknown.txt', { kind: 'test.unknown', scrollTop: 90 }],
        ],
      }),
    );

    const store = createDocViewStateStore({
      namespace: 'corrupt',
      storage: backing,
      attachLifecycle: false,
    });
    expect(store.get({ m: 'm', path: '/ok.txt' }, listDocView)?.scrollTop).toBe(90);
    expect(store.get({ m: 'm', path: '/bad-scroll.txt' }, listDocView)).toBeUndefined();
    expect(store.get({ m: 'm', path: '/tampered.rich' }, richDocView)).toBeUndefined();
    // A state of a kind nobody defined is never kept.
    store.set({ m: 'm', path: '/new.txt' }, { kind: 'test.unknown' });
    expect(store.get({ m: 'm', path: '/new.txt' }, listDocView)).toBeUndefined();
  });

  it('prunes closed panes from Tier 1 without dropping Tier 2, supports takeTier1, and resets singleton cleanly', () => {
    const backing = memoryStorage();
    const store = openViewStore('prune', backing);
    store.set({ m: 'm1', pane: 'view:keep', path: '/a.txt' }, { kind: 'test.rich', scrollTop: 15, mode: 'split' });
    store.set({ m: 'm1', pane: 'view:drop', path: '/b.txt' }, { kind: 'test.rich', scrollTop: 30, mode: 'normal' });

    expect(store.prunePanes((_m, pane) => pane === 'view:drop')).toBe(true);
    expect(store.getTier1('m1', 'view:drop', '/b.txt', richDocView)).toBeUndefined();
    expect(store.getTier2('m1', '/b.txt', richDocView)?.scrollTop).toBe(30);
    expect(store.takeTier1('m1', 'view:keep', '/a.txt', richDocView)?.scrollTop).toBe(15);
    expect(store.getTier1('m1', 'view:keep', '/a.txt', richDocView)).toBeUndefined();
    expect(store.getTier2('m1', '/a.txt', richDocView)?.scrollTop).toBe(15);

    docViewState.set({ m: 'm1', pane: 'p1', path: '/singleton.txt' }, { kind: 'test.list', scrollTop: 200 }, { flush: true });
    expect(docViewState.get({ m: 'm1', path: '/singleton.txt' }, listDocView)?.scrollTop).toBe(200);
    resetDocViewState();
    expect(docViewState.tier1Size).toBe(0);
    expect(docViewState.tier2Size).toBe(0);
    expect(docViewState.get({ m: 'm1', path: '/singleton.txt' }, listDocView)).toBeUndefined();
  });

  it('rejects unknown/corrupt legacy v1 entries and malformed top-level envelopes fail-closed', () => {
    const backing = memoryStorage();
    const storageKey = viewScrollStorageKey(legacyVector.namespace);
    backing.data.set(storageKey, JSON.stringify(legacyVector.envelope));
    const store = openViewStore(legacyVector.namespace, backing);

    for (const badPath of ['/tampered/unknown-kind.bin', '/tampered/not-an-object.txt', '/tampered/missing-kind.txt']) {
      expect(store.get({ m: 'local', path: badPath }, listDocView)).toBeUndefined();
    }

    // Malformed top-level envelopes fail closed (empty store, never throwing).
    for (const raw of legacyVector.malformedPayloads) {
      const badBacking = memoryStorage();
      badBacking.data.set(storageKey, raw);
      const badStore = openViewStore(legacyVector.namespace, badBacking);
      expect(badStore.tier2Size).toBe(0);
    }
  });
});
