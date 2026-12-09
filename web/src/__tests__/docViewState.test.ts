// @vitest-environment jsdom
//
// Unified two-tier DocumentViewStateStore (web/src/lib/docViewState.ts):
// - Tier 1: bounded in-memory per-pane `(m, pane, path)` session store (full EditorViewState)
// - Tier 2: localStorage-backed 256-entry LRU `(m, path)` store (serializable subset)
// - Validation, debounced persistence, lifecycle flush (`pagehide`/`visibilitychange`),
//   origin eviction, pane pruning, and test reset helper.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDocumentViewStateStore,
  DOC_VIEW_STATE_MAX_ENTRIES,
  docViewState,
  isDefaultDocumentViewState,
  isDocumentViewState,
  isPersistedDocumentViewState,
  isValidPdfScaleValue,
  resetDocViewState,
  toPersistedDocumentViewState,
  type CodeDocViewState,
  type EditorViewState,
  type MarkdownDocViewState,
  type PdfDocViewState,
  type PreviewDocViewState,
} from '../lib/docViewState';
import { viewScrollStorageKey, type StorageLike } from '../lib/viewScroll';

function memoryStorage(): StorageLike & { data: Map<string, string>; writes: number } {
  const data = new Map<string, string>();
  const adapter = {
    data,
    writes: 0,
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      adapter.writes++;
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
  return adapter;
}

describe('DocumentViewStateStore', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetDocViewState();
  });

  it('prefers Tier 1 per-pane state (with full Monaco viewState) and falls back to Tier 2 across panes/reloads', () => {
    const backing = memoryStorage();
    const store = createDocumentViewStateStore({
      namespace: 'doc-test',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });

    const fullViewState = {
      cursorState: [{ inSelectionMode: false, selectionStart: { lineNumber: 12, column: 4 }, position: { lineNumber: 12, column: 4 } }],
      viewState: { scrollTop: 480, scrollLeft: 16 },
      contributionsState: { 'editor.contrib.folding': { collapsedRegions: [{ startLineNumber: 2, endLineNumber: 8 }] } },
    } as unknown as EditorViewState;

    const codeState: CodeDocViewState = {
      kind: 'code',
      scrollTop: 480,
      scrollLeft: 16,
      line: 12,
      col: 4,
      viewState: fullViewState,
    };

    store.set({ m: 'box', pane: 'view:p1', path: '/repo/app.ts' }, codeState);

    // Tier 1 hit returns exact state including non-serializable Monaco viewState.
    expect(store.get({ m: 'box', pane: 'view:p1', path: '/repo/app.ts' }, 'code')).toEqual(codeState);
    expect(store.getTier1('box', 'view:p1', '/repo/app.ts', 'code')?.viewState).toBe(fullViewState);

    // Another pane opening the same file falls back to Tier 2 (serializable subset without viewState).
    expect(store.get({ m: 'box', pane: 'view:p2', path: '/repo/app.ts' }, 'code')).toEqual({
      kind: 'code',
      scrollTop: 480,
      scrollLeft: 16,
      line: 12,
      col: 4,
    });

    // Backing localStorage JSON never contains Monaco's heavyweight viewState.
    const raw = backing.data.get(viewScrollStorageKey('doc-test'))!;
    expect(raw).toBeDefined();
    expect(raw).not.toContain('contributionsState');
    expect(raw).not.toContain('viewState');

    // Deleting pane p1 removes Tier 1 while keeping Tier 2 intact.
    expect(store.deletePane('box', 'view:p1')).toBe(true);
    expect(store.getTier1('box', 'view:p1', '/repo/app.ts')).toBeUndefined();
    expect(store.get({ m: 'box', pane: 'view:p1', path: '/repo/app.ts' }, 'code')).toEqual({
      kind: 'code',
      scrollTop: 480,
      scrollLeft: 16,
      line: 12,
      col: 4,
    });

    // Fresh store against the same storage (simulating app restart) rehydrates Tier 2 cleanly.
    const reloaded = createDocumentViewStateStore({
      namespace: 'doc-test',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });
    expect(reloaded.get({ m: 'box', pane: 'view:new', path: '/repo/app.ts' }, 'code')).toEqual({
      kind: 'code',
      scrollTop: 480,
      scrollLeft: 16,
      line: 12,
      col: 4,
    });
  });

  it('persists and validates all four state kinds (code, markdown, pdf, preview) with kind-safe lookup', () => {
    const backing = memoryStorage();
    const store = createDocumentViewStateStore({
      namespace: 'kinds',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });

    const md: MarkdownDocViewState = { kind: 'markdown', mode: 'split', topLine: 42.5, scrollTop: 810, previewScrollTop: 1240 };
    const pdf: PdfDocViewState = { kind: 'pdf', page: 9, scaleValue: 'page-width', scrollTopRatio: 0.425, scrollLeftRatio: 0.1 };
    const preview: PreviewDocViewState = { kind: 'preview', scrollTop: 320, scrollLeft: 12, ratio: 0.55 };

    store.set({ m: 'm1', pane: 'view:1', path: '/README.md' }, md);
    store.set({ m: 'm1', pane: 'preview:2', path: '/paper.pdf' }, pdf);
    store.set({ m: 'm1', pane: 'preview:3', path: '/notes.txt' }, preview);

    // Kind mismatch returns undefined safely rather than leaking wrong shape.
    expect(store.get({ m: 'm1', pane: 'view:1', path: '/README.md' }, 'pdf')).toBeUndefined();
    expect(store.get({ m: 'm1', pane: 'preview:2', path: '/paper.pdf' }, 'code')).toBeUndefined();

    const reloaded = createDocumentViewStateStore({
      namespace: 'kinds',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });
    expect(reloaded.get({ m: 'm1', path: '/README.md' }, 'markdown')).toEqual(md);
    expect(reloaded.get({ m: 'm1', path: '/paper.pdf' }, 'pdf')).toEqual(pdf);
    expect(reloaded.get({ m: 'm1', path: '/notes.txt' }, 'preview')).toEqual(preview);
  });

  it('enforces 256-entry LRU eviction in Tier 2 and promotes accessed entries on get (not peek)', () => {
    const backing = memoryStorage();
    const store = createDocumentViewStateStore({
      namespace: 'lru-256',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });

    for (let i = 1; i <= DOC_VIEW_STATE_MAX_ENTRIES; i++) {
      store.set(
        { m: 'm', path: `/doc-${i}.pdf` },
        { kind: 'pdf', page: i + 1, scaleValue: 'auto', scrollTopRatio: 0.1, scrollLeftRatio: 0 },
      );
    }
    expect(store.tier2Size).toBe(256);

    // Promote doc-1 via get; peek doc-2 without promoting.
    expect(store.get({ m: 'm', path: '/doc-1.pdf' }, 'pdf')?.page).toBe(2);
    expect(store.peek({ m: 'm', path: '/doc-2.pdf' }, 'pdf')?.page).toBe(3);

    // Inserting entry 257 evicts doc-2 (least recently used), keeping doc-1.
    store.set({ m: 'm', path: '/doc-257.pdf' }, { kind: 'pdf', page: 5, scaleValue: '1.25', scrollTopRatio: 0.2, scrollLeftRatio: 0 });
    expect(store.tier2Size).toBe(256);
    expect(store.get({ m: 'm', path: '/doc-2.pdf' }, 'pdf')).toBeUndefined();
    expect(store.get({ m: 'm', path: '/doc-1.pdf' }, 'pdf')?.page).toBe(2);
    expect(store.get({ m: 'm', path: '/doc-257.pdf' }, 'pdf')?.scaleValue).toBe('1.25');
  });

  it('debounces Tier 2 writes and flushes on explicit flush, pagehide, and hidden visibilitychange', () => {
    vi.useFakeTimers();
    const backing = memoryStorage();
    const store = createDocumentViewStateStore({
      namespace: 'debounce',
      storage: backing,
      debounceMs: 150,
      attachLifecycle: true,
    });

    try {
      store.set({ m: 'm', path: '/a.pdf' }, { kind: 'pdf', page: 3, scaleValue: 'auto', scrollTopRatio: 0.3, scrollLeftRatio: 0 });
      store.set({ m: 'm', path: '/a.pdf' }, { kind: 'pdf', page: 4, scaleValue: 'auto', scrollTopRatio: 0.4, scrollLeftRatio: 0 });
      expect(backing.writes).toBe(0);

      // pagehide flushes immediately without waiting for debounce timer.
      window.dispatchEvent(new Event('pagehide'));
      expect(backing.writes).toBe(1);

      // Next edit flushes on visibilitychange -> hidden.
      store.set({ m: 'm', path: '/a.pdf' }, { kind: 'pdf', page: 5, scaleValue: 'page-width', scrollTopRatio: 0.5, scrollLeftRatio: 0 });
      expect(backing.writes).toBe(1);
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
      expect(backing.writes).toBe(2);

      // Flush option on set writes synchronously.
      store.set(
        { m: 'm', path: '/a.pdf' },
        { kind: 'pdf', page: 6, scaleValue: '1.5', scrollTopRatio: 0.6, scrollLeftRatio: 0 },
        { flush: true },
      );
      expect(backing.writes).toBe(3);
    } finally {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      store.dispose({ flush: false });
    }
  });

  it('evicts default origin states while keeping non-default modes, zoom levels, and Tier 1 viewStates', () => {
    const backing = memoryStorage();
    const store = createDocumentViewStateStore({
      namespace: 'origin',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });

    // Save non-origin PDF state, then return to page 1 auto 0/0 -> removed from Tier 2.
    store.set({ m: 'm', path: '/p.pdf' }, { kind: 'pdf', page: 4, scaleValue: 'page-width', scrollTopRatio: 0.5, scrollLeftRatio: 0 });
    expect(store.tier2Size).toBe(1);
    store.set({ m: 'm', path: '/p.pdf' }, { kind: 'pdf', page: 1, scaleValue: 'auto', scrollTopRatio: 0, scrollLeftRatio: 0 });
    expect(store.tier2Size).toBe(0);

    // Page 1 with non-default zoom stays saved.
    store.set({ m: 'm', path: '/p.pdf' }, { kind: 'pdf', page: 1, scaleValue: 'page-width', scrollTopRatio: 0, scrollLeftRatio: 0 });
    expect(store.tier2Size).toBe(1);

    // Markdown split mode at line 1 stays saved; preview mode at line 1 scroll 0 is default.
    expect(isDefaultDocumentViewState({ kind: 'markdown', mode: 'preview', topLine: 1, scrollTop: 0, previewScrollTop: 0 })).toBe(true);
    expect(isDefaultDocumentViewState({ kind: 'markdown', mode: 'split', topLine: 1 })).toBe(false);

    // Code state with Monaco viewState at scrollTop 0 is NOT treated as empty in Tier 1.
    const vs = { cursorState: [], viewState: { scrollTop: 0 }, contributionsState: {} } as unknown as EditorViewState;
    expect(isDefaultDocumentViewState({ kind: 'code', scrollTop: 0, scrollLeft: 0, viewState: vs })).toBe(false);
    expect(isDefaultDocumentViewState(toPersistedDocumentViewState({ kind: 'code', scrollTop: 0, scrollLeft: 0, viewState: vs }))).toBe(
      true,
    );
  });

  it('strictly validates persisted entries and rejects corrupt or tampered Tier 2 payloads', () => {
    expect(isValidPdfScaleValue('auto')).toBe(true);
    expect(isValidPdfScaleValue('page-width')).toBe(true);
    expect(isValidPdfScaleValue('1.25')).toBe(true);
    expect(isValidPdfScaleValue('')).toBe(false);
    expect(isValidPdfScaleValue('javascript:alert(1)')).toBe(false);
    expect(isValidPdfScaleValue('999')).toBe(false);

    expect(isDocumentViewState({ kind: 'code', scrollTop: 10, scrollLeft: 0, line: 3, col: 2 })).toBe(true);
    expect(isDocumentViewState({ kind: 'code', scrollTop: -1, scrollLeft: 0 })).toBe(false);
    expect(isDocumentViewState({ kind: 'code', scrollTop: Number.NaN, scrollLeft: 0 })).toBe(false);
    expect(isPersistedDocumentViewState({ kind: 'code', scrollTop: 10, scrollLeft: 0, viewState: {} })).toBe(false);
    expect(isDocumentViewState({ kind: 'markdown', mode: 'bad', topLine: 1 })).toBe(false);
    expect(isDocumentViewState({ kind: 'markdown', mode: 'split', topLine: 0 })).toBe(false);
    expect(isDocumentViewState({ kind: 'pdf', page: 0, scaleValue: 'auto', scrollTopRatio: 0, scrollLeftRatio: 0 })).toBe(false);
    expect(isDocumentViewState({ kind: 'pdf', page: 2, scaleValue: 'auto', scrollTopRatio: 1.5, scrollLeftRatio: 0 })).toBe(false);
    expect(isDocumentViewState({ kind: 'preview', scrollTop: 10, ratio: -0.1 })).toBe(false);

    const backing = memoryStorage();
    backing.data.set(
      viewScrollStorageKey('corrupt'),
      JSON.stringify({
        v: 1,
        entries: [
          ['m\0/ok.pdf', { kind: 'pdf', page: 3, scaleValue: 'page-width', scrollTopRatio: 0.2, scrollLeftRatio: 0 }],
          ['m\0/bad-page.pdf', { kind: 'pdf', page: -2, scaleValue: 'auto', scrollTopRatio: 0, scrollLeftRatio: 0 }],
          ['m\0/tampered.ts', { kind: 'code', scrollTop: 10, scrollLeft: 0, viewState: { evil: true } }],
          ['m\0/bad-mode.md', { kind: 'markdown', mode: 'hacked', topLine: 5 }],
          ['m\0/ok.txt', { kind: 'preview', scrollTop: 90, ratio: 0.4 }],
        ],
      }),
    );

    const store = createDocumentViewStateStore({
      namespace: 'corrupt',
      storage: backing,
      attachLifecycle: false,
    });
    expect(store.tier2Size).toBe(2);
    expect(store.get({ m: 'm', path: '/ok.pdf' }, 'pdf')?.page).toBe(3);
    expect(store.get({ m: 'm', path: '/ok.txt' }, 'preview')?.scrollTop).toBe(90);
    expect(store.get({ m: 'm', path: '/tampered.ts' })).toBeUndefined();
    expect(store.get({ m: 'm', path: '/bad-mode.md' })).toBeUndefined();
  });

  it('prunes closed panes from Tier 1 without dropping Tier 2, supports takeTier1, and resets singleton cleanly', () => {
    const backing = memoryStorage();
    const store = createDocumentViewStateStore({
      namespace: 'prune',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });
    store.set({ m: 'm1', pane: 'view:keep', path: '/a.md' }, { kind: 'markdown', mode: 'split', topLine: 15 });
    store.set({ m: 'm1', pane: 'view:drop', path: '/b.md' }, { kind: 'markdown', mode: 'source', topLine: 30 });

    expect(store.prunePanes((_m, pane) => pane === 'view:drop')).toBe(true);
    expect(store.getTier1('m1', 'view:drop', '/b.md')).toBeUndefined();
    expect(store.getTier2('m1', '/b.md', 'markdown')?.topLine).toBe(30);
    expect(store.takeTier1('m1', 'view:keep', '/a.md', 'markdown')?.topLine).toBe(15);
    expect(store.getTier1('m1', 'view:keep', '/a.md')).toBeUndefined();
    expect(store.getTier2('m1', '/a.md', 'markdown')?.topLine).toBe(15);

    docViewState.set({ m: 'm1', pane: 'p1', path: '/singleton.txt' }, { kind: 'preview', scrollTop: 200 }, { flush: true });
    expect(docViewState.get({ m: 'm1', path: '/singleton.txt' }, 'preview')?.scrollTop).toBe(200);
    resetDocViewState();
    expect(docViewState.tier1Size).toBe(0);
    expect(docViewState.tier2Size).toBe(0);
    expect(docViewState.get({ m: 'm1', path: '/singleton.txt' })).toBeUndefined();
  });
});
