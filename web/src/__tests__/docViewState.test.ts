// @vitest-environment jsdom
//
// The two-tier store of where documents' views were left
// (web/src/lib/docViewState.ts): by pane in memory (with Monaco's whole view
// state), by file in storage (what each kind stores of it); states checked
// by their kinds (the file editor's code and Markdown, the PDF viewer's, a
// test's), debounced writes flushed when the page is hidden, default states
// not kept, panes pruned.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDocViewStateStore,
  defineDocViewKind,
  DOC_VIEW_STATE_MAX_ENTRIES,
  docViewState,
  isNonNegFinite,
  resetDocViewState,
} from '../lib/docViewState';
import { viewScrollStorageKey, type StorageLike } from '../lib/viewScroll';
import type { EditorViewState } from '../plugins/monaco';
import { codeDocView, markdownDocView, type CodeDocViewState, type MarkdownDocViewState } from '../plugins/files/editor/viewState';
import { isValidPdfScaleValue, pdfDocView, type PdfDocViewState } from '../plugins/pdf/viewState';
import { previewDocView } from '../components/PreviewPane';
import legacyVector from '../../../spec/vectors/docViewState/v1-legacy.json';

/** A kind of the tests' own: where a list was scrolled to. */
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

describe('DocViewStateStore', () => {
  afterEach(() => {
    vi.useRealTimers();
    resetDocViewState();
  });

  it('prefers Tier 1 per-pane state (with full Monaco viewState) and falls back to Tier 2 across panes/reloads', () => {
    const backing = memoryStorage();
    const store = createDocViewStateStore({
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
    expect(store.get({ m: 'box', pane: 'view:p1', path: '/repo/app.ts' }, codeDocView)).toEqual(codeState);
    expect(store.getTier1('box', 'view:p1', '/repo/app.ts', codeDocView)?.viewState).toBe(fullViewState);

    // Another pane opening the same file falls back to Tier 2 (serializable subset without viewState).
    expect(store.get({ m: 'box', pane: 'view:p2', path: '/repo/app.ts' }, codeDocView)).toEqual({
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
    expect(store.getTier1('box', 'view:p1', '/repo/app.ts', codeDocView)).toBeUndefined();
    expect(store.get({ m: 'box', pane: 'view:p1', path: '/repo/app.ts' }, codeDocView)).toEqual({
      kind: 'code',
      scrollTop: 480,
      scrollLeft: 16,
      line: 12,
      col: 4,
    });

    // Fresh store against the same storage (simulating app restart) rehydrates Tier 2 cleanly.
    const reloaded = createDocViewStateStore({
      namespace: 'doc-test',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });
    expect(reloaded.get({ m: 'box', pane: 'view:new', path: '/repo/app.ts' }, codeDocView)).toEqual({
      kind: 'code',
      scrollTop: 480,
      scrollLeft: 16,
      line: 12,
      col: 4,
    });
  });

  it('keeps states of every defined kind, each read back only through its kind', () => {
    const backing = memoryStorage();
    const store = createDocViewStateStore({
      namespace: 'kinds',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });

    const md: MarkdownDocViewState = { kind: 'markdown', mode: 'split', topLine: 42.5, scrollTop: 810, previewScrollTop: 1240 };
    const pdf: PdfDocViewState = { kind: 'pdf', page: 9, scaleValue: 'page-width', scrollTopRatio: 0.425, scrollLeftRatio: 0.1 };
    const list: ListDocViewState = { kind: 'test.list', scrollTop: 320 };

    store.set({ m: 'm1', pane: 'view:1', path: '/README.md' }, md);
    store.set({ m: 'm1', pane: 'preview:2', path: '/paper.pdf' }, pdf);
    store.set({ m: 'm1', pane: 'preview:3', path: '/notes.txt' }, list);

    // Kind mismatch returns undefined safely rather than leaking wrong shape.
    expect(store.get({ m: 'm1', pane: 'view:1', path: '/README.md' }, pdfDocView)).toBeUndefined();
    expect(store.get({ m: 'm1', pane: 'preview:2', path: '/paper.pdf' }, codeDocView)).toBeUndefined();

    const reloaded = createDocViewStateStore({
      namespace: 'kinds',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });
    expect(reloaded.get({ m: 'm1', path: '/README.md' }, markdownDocView)).toEqual(md);
    expect(reloaded.get({ m: 'm1', path: '/paper.pdf' }, pdfDocView)).toEqual(pdf);
    expect(reloaded.get({ m: 'm1', path: '/notes.txt' }, listDocView)).toEqual(list);
  });

  it('keeps the 256 files read or written last', () => {
    const backing = memoryStorage();
    const store = createDocViewStateStore({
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

    // doc-1 read, doc-2 is the one read or written longest ago.
    expect(store.get({ m: 'm', path: '/doc-1.pdf' }, pdfDocView)?.page).toBe(2);

    // Inserting entry 257 evicts doc-2 (least recently used), keeping doc-1.
    store.set({ m: 'm', path: '/doc-257.pdf' }, { kind: 'pdf', page: 5, scaleValue: '1.25', scrollTopRatio: 0.2, scrollLeftRatio: 0 });
    expect(store.tier2Size).toBe(256);
    expect(store.get({ m: 'm', path: '/doc-2.pdf' }, pdfDocView)).toBeUndefined();
    expect(store.get({ m: 'm', path: '/doc-1.pdf' }, pdfDocView)?.page).toBe(2);
    expect(store.get({ m: 'm', path: '/doc-257.pdf' }, pdfDocView)?.scaleValue).toBe('1.25');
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
    const store = createDocViewStateStore({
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
    expect(markdownDocView.isDefault({ kind: 'markdown', mode: 'preview', topLine: 1, scrollTop: 0, previewScrollTop: 0 })).toBe(true);
    expect(markdownDocView.isDefault({ kind: 'markdown', mode: 'split', topLine: 1 })).toBe(false);

    // Code state with Monaco viewState at scrollTop 0 is NOT treated as empty in Tier 1.
    const vs = { cursorState: [], viewState: { scrollTop: 0 }, contributionsState: {} } as unknown as EditorViewState;
    expect(codeDocView.isDefault({ kind: 'code', scrollTop: 0, scrollLeft: 0, viewState: vs })).toBe(false);
    expect(codeDocView.isDefault(codeDocView.stored({ kind: 'code', scrollTop: 0, scrollLeft: 0, viewState: vs }))).toBe(true);
  });

  it('strictly validates persisted entries and rejects corrupt or tampered Tier 2 payloads', () => {
    expect(isValidPdfScaleValue('auto')).toBe(true);
    expect(isValidPdfScaleValue('page-width')).toBe(true);
    expect(isValidPdfScaleValue('1.25')).toBe(true);
    expect(isValidPdfScaleValue('')).toBe(false);
    expect(isValidPdfScaleValue('javascript:alert(1)')).toBe(false);
    expect(isValidPdfScaleValue('999')).toBe(false);

    expect(codeDocView.valid({ kind: 'code', scrollTop: 10, scrollLeft: 0, line: 3, col: 2 }, true)).toBe(true);
    expect(codeDocView.valid({ kind: 'code', scrollTop: -1, scrollLeft: 0 }, false)).toBe(false);
    expect(codeDocView.valid({ kind: 'code', scrollTop: Number.NaN, scrollLeft: 0 }, false)).toBe(false);
    expect(codeDocView.valid({ kind: 'code', scrollTop: 10, scrollLeft: 0, viewState: {} }, false)).toBe(true);
    expect(codeDocView.valid({ kind: 'code', scrollTop: 10, scrollLeft: 0, viewState: {} }, true)).toBe(false);
    expect(markdownDocView.valid({ kind: 'markdown', mode: 'bad', topLine: 1 }, false)).toBe(false);
    expect(markdownDocView.valid({ kind: 'markdown', mode: 'split', topLine: 0 }, false)).toBe(false);
    expect(pdfDocView.valid({ kind: 'pdf', page: 0, scaleValue: 'auto', scrollTopRatio: 0, scrollLeftRatio: 0 }, false)).toBe(false);
    expect(pdfDocView.valid({ kind: 'pdf', page: 2, scaleValue: 'auto', scrollTopRatio: 1.5, scrollLeftRatio: 0 }, false)).toBe(false);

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
          ['m\0/ok.txt', { kind: 'test.list', scrollTop: 90 }],
          ['m\0/unknown.txt', { kind: 'test.unknown', scrollTop: 90 }],
        ],
      }),
    );

    const store = createDocViewStateStore({
      namespace: 'corrupt',
      storage: backing,
      attachLifecycle: false,
    });
    expect(store.get({ m: 'm', path: '/ok.pdf' }, pdfDocView)?.page).toBe(3);
    expect(store.get({ m: 'm', path: '/ok.txt' }, listDocView)?.scrollTop).toBe(90);
    expect(store.get({ m: 'm', path: '/bad-page.pdf' }, pdfDocView)).toBeUndefined();
    expect(store.get({ m: 'm', path: '/tampered.ts' }, codeDocView)).toBeUndefined();
    expect(store.get({ m: 'm', path: '/bad-mode.md' }, markdownDocView)).toBeUndefined();
    // A state of a kind nobody defined is never kept.
    store.set({ m: 'm', path: '/new.txt' }, { kind: 'test.unknown' });
    expect(store.get({ m: 'm', path: '/new.txt' }, listDocView)).toBeUndefined();
  });

  it('prunes closed panes from Tier 1 without dropping Tier 2, supports takeTier1, and resets singleton cleanly', () => {
    const backing = memoryStorage();
    const store = createDocViewStateStore({
      namespace: 'prune',
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });
    store.set({ m: 'm1', pane: 'view:keep', path: '/a.md' }, { kind: 'markdown', mode: 'split', topLine: 15 });
    store.set({ m: 'm1', pane: 'view:drop', path: '/b.md' }, { kind: 'markdown', mode: 'source', topLine: 30 });

    expect(store.prunePanes((_m, pane) => pane === 'view:drop')).toBe(true);
    expect(store.getTier1('m1', 'view:drop', '/b.md', markdownDocView)).toBeUndefined();
    expect(store.getTier2('m1', '/b.md', markdownDocView)?.topLine).toBe(30);
    expect(store.takeTier1('m1', 'view:keep', '/a.md', markdownDocView)?.topLine).toBe(15);
    expect(store.getTier1('m1', 'view:keep', '/a.md', markdownDocView)).toBeUndefined();
    expect(store.getTier2('m1', '/a.md', markdownDocView)?.topLine).toBe(15);

    docViewState.set({ m: 'm1', pane: 'p1', path: '/singleton.txt' }, { kind: 'test.list', scrollTop: 200 }, { flush: true });
    expect(docViewState.get({ m: 'm1', path: '/singleton.txt' }, listDocView)?.scrollTop).toBe(200);
    resetDocViewState();
    expect(docViewState.tier1Size).toBe(0);
    expect(docViewState.tier2Size).toBe(0);
    expect(docViewState.get({ m: 'm1', path: '/singleton.txt' }, listDocView)).toBeUndefined();
  });

  it('hydrates legacy v1 storage vector accurately across all kinds and safely rejects corrupt/tampered entries', () => {
    const backing = memoryStorage();
    const storageKey = viewScrollStorageKey(legacyVector.namespace);
    backing.data.set(storageKey, JSON.stringify(legacyVector.envelope));

    const store = createDocViewStateStore({
      namespace: legacyVector.namespace,
      storage: backing,
      debounceMs: 0,
      attachLifecycle: false,
    });

    // All valid legacy entries hydrate accurately through their refactored DocViewKinds.
    expect(store.get({ m: 'local', path: '/Users/dev/project/src/index.ts' }, codeDocView)).toEqual({
      kind: 'code',
      scrollTop: 480.25,
      scrollLeft: 16,
      line: 42,
      col: 7,
    });
    expect(store.get({ m: 'local', path: '/Users/dev/project/minimal.ts' }, codeDocView)).toEqual({
      kind: 'code',
      scrollTop: 120,
      scrollLeft: 0,
    });
    expect(store.get({ m: 'ssh-gpu', path: '/srv/app/README.md' }, markdownDocView)).toEqual({
      kind: 'markdown',
      mode: 'split',
      topLine: 18.375,
      scrollTop: 512.5,
      previewScrollTop: 740,
    });
    expect(store.get({ m: 'ssh-gpu', path: '/srv/app/notes with spaces/guide.md' }, markdownDocView)).toEqual({
      kind: 'markdown',
      mode: 'source',
      topLine: 1,
    });
    expect(store.get({ m: 'local', path: '/Users/dev/papers/architecture.pdf' }, pdfDocView)).toEqual({
      kind: 'pdf',
      page: 11,
      scaleValue: 'page-width',
      scrollTopRatio: 0.625,
      scrollLeftRatio: 0.05,
    });
    expect(store.get({ m: 'ssh-gpu', path: '/data/reports/2026-q1.pdf' }, pdfDocView)).toEqual({
      kind: 'pdf',
      page: 3,
      scaleValue: '1.25',
      scrollTopRatio: 0,
      scrollLeftRatio: 0,
    });
    expect(store.get({ m: 'local', path: '/Users/dev/logs/server.log' }, previewDocView)).toEqual({
      kind: 'preview',
      scrollTop: 1920,
      scrollLeft: 40,
      ratio: 0.8125,
    });

    // Cross-kind lookups on valid entries return undefined.
    expect(store.get({ m: 'local', path: '/Users/dev/papers/architecture.pdf' }, codeDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/Users/dev/logs/server.log' }, markdownDocView)).toBeUndefined();

    // Every corrupt or tampered entry in the legacy vector is rejected safely.
    expect(store.get({ m: 'local', path: '/tampered/code-with-viewstate.ts' }, codeDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/code-negative-scroll.ts' }, codeDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/code-zero-line.ts' }, codeDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/markdown-bad-mode.md' }, markdownDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/markdown-zero-line.md' }, markdownDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/pdf-xss-scale.pdf' }, pdfDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/pdf-huge-scale.pdf' }, pdfDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/pdf-bad-ratio.pdf' }, pdfDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/pdf-zero-page.pdf' }, pdfDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/preview-bad-ratio.txt' }, previewDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/unknown-kind.bin' }, previewDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/not-an-object.txt' }, previewDocView)).toBeUndefined();
    expect(store.get({ m: 'local', path: '/tampered/missing-kind.txt' }, previewDocView)).toBeUndefined();

    // Malformed top-level envelopes fail closed (empty store, never throwing).
    for (const raw of legacyVector.malformedPayloads) {
      const badBacking = memoryStorage();
      badBacking.data.set(storageKey, raw);
      const badStore = createDocViewStateStore({
        namespace: legacyVector.namespace,
        storage: badBacking,
        debounceMs: 0,
        attachLifecycle: false,
      });
      expect(badStore.tier2Size).toBe(0);
    }
  });
});
