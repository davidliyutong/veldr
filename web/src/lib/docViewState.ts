// Unified two-tier document view-state store built on top of `createViewScrollStore`
// (`lib/viewScroll.ts`).
//
// - Tier 1: bounded in-memory LRU keyed by `(m, pane, path)` for exact per-pane
//   session recall, including heavyweight non-serializable Monaco `EditorViewState`.
// - Tier 2: `localStorage`-backed 256-entry LRU keyed by `(m, path)` storing only
//   compact JSON-serializable reading/scroll state that survives pane close and
//   full page/app reloads.
//
// Writes to Tier 2 are debounced and flushed automatically on `pagehide` and
// when the document transitions to `hidden`, as well as on explicit unmount flushes.

import type { editor as MonacoEditorNs } from 'monaco-editor';
import { createViewScrollStore, type StorageLike, type ViewScrollBacking, type ViewScrollStore } from './viewScroll';

export type EditorViewState = MonacoEditorNs.ICodeEditorViewState;

export type MarkdownViewMode = 'preview' | 'split' | 'source';

export interface CodeDocViewState {
  kind: 'code';
  scrollTop: number;
  scrollLeft: number;
  line?: number;
  col?: number;
  /** Full Monaco editor view state (kept in Tier 1 memory only; omitted in Tier 2). */
  viewState?: EditorViewState;
}

export interface MarkdownDocViewState {
  kind: 'markdown';
  mode: MarkdownViewMode;
  /** 1-based fractional top visible source line anchor. */
  topLine: number;
  scrollTop?: number;
  previewScrollTop?: number;
}

export interface PdfDocViewState {
  kind: 'pdf';
  page: number;
  scaleValue: string;
  scrollTopRatio: number;
  scrollLeftRatio: number;
}

export interface PreviewDocViewState {
  kind: 'preview';
  scrollTop: number;
  scrollLeft?: number;
  ratio?: number;
}

export type DocumentViewState = CodeDocViewState | MarkdownDocViewState | PdfDocViewState | PreviewDocViewState;
export type DocumentViewStateKind = DocumentViewState['kind'];

export type DocumentViewStateByKind<K extends DocumentViewStateKind> = Extract<DocumentViewState, { kind: K }>;

export interface DocKey {
  m: string;
  pane?: string;
  path: string;
}

export interface DocumentViewStateSetOptions {
  /** Write into Tier 1 in-memory per-pane map when `key.pane` is provided (default: true). */
  tier1?: boolean;
  /** Write serializable subset into Tier 2 persistent LRU (default: true). */
  tier2?: boolean;
  /** Flush Tier 2 immediately to backing storage (e.g. on unmount). */
  flush?: boolean;
}

export interface DocumentViewStateStoreOptions {
  /** Namespace for Tier 2 `createViewScrollStore` (default: 'docViewState'). */
  namespace?: string;
  /** Maximum Tier 2 entries persisted in LRU order (default: 256). */
  maxEntries?: number;
  /** Maximum Tier 1 in-memory per-pane entries (default: 128). */
  maxTier1Entries?: number;
  /** Tier 2 persistence target (default: 'local'). */
  backing?: ViewScrollBacking;
  /** Explicit StorageLike for Tier 2 (useful in tests). */
  storage?: StorageLike | null;
  /** Debounce delay in ms before writing Tier 2 to storage (default: 200). */
  debounceMs?: number;
  /** Attach global `pagehide` / `visibilitychange` flush hooks (default: true). */
  attachLifecycle?: boolean;
}

export interface DocumentViewStateStore {
  /** Reads the saved state for `key` (Tier 1 first, falling back to Tier 2). */
  get(key: DocKey): DocumentViewState | undefined;
  get<K extends DocumentViewStateKind>(key: DocKey, kind: K): DocumentViewStateByKind<K> | undefined;
  /** Reads without promoting LRU recency (Tier 1 first, falling back to Tier 2). */
  peek(key: DocKey): DocumentViewState | undefined;
  peek<K extends DocumentViewStateKind>(key: DocKey, kind: K): DocumentViewStateByKind<K> | undefined;
  /** Reads directly from Tier 1 `(m, pane, path)`. */
  getTier1(m: string, pane: string, path: string): DocumentViewState | undefined;
  getTier1<K extends DocumentViewStateKind>(m: string, pane: string, path: string, kind: K): DocumentViewStateByKind<K> | undefined;
  /** Reads directly from Tier 2 `(m, path)`. */
  getTier2(m: string, path: string): DocumentViewState | undefined;
  getTier2<K extends DocumentViewStateKind>(m: string, path: string, kind: K): DocumentViewStateByKind<K> | undefined;
  /** Reads and removes the Tier 1 entry for `(m, pane, path)` without touching Tier 2. */
  takeTier1(m: string, pane: string, path: string): DocumentViewState | undefined;
  takeTier1<K extends DocumentViewStateKind>(m: string, pane: string, path: string, kind: K): DocumentViewStateByKind<K> | undefined;
  /** Stores state in Tier 1 (if `key.pane` is set) and its serializable subset in Tier 2. */
  set(key: DocKey, state: DocumentViewState | undefined, opts?: DocumentViewStateSetOptions): void;
  /** Removes all Tier 1 entries belonging to `(m, pane)` while keeping Tier 2 `(m, path)` entries intact. */
  deletePane(m: string, pane: string): boolean;
  /** Removes Tier 1 entries for any `(m, pane)` where `isGone(m, pane)` returns true. */
  prunePanes(isGone: (m: string, pane: string) => boolean): boolean;
  /** Removes `(m, path)` from both Tier 2 and any matching Tier 1 entries. */
  deleteDoc(m: string, path: string): void;
  /** Immediately flushes any pending debounced Tier 2 writes to backing storage. */
  flush(): void;
  /** Clears both Tier 1 and Tier 2 (including backing storage). */
  clear(): void;
  /** Disposes lifecycle listeners and flushes (unless `{ flush: false }`). */
  dispose(opts?: { flush?: boolean }): void;
  readonly tier1Size: number;
  readonly tier2Size: number;
  tier1Keys(): string[];
  tier2Keys(): string[];
}

export const DOC_VIEW_STATE_NAMESPACE = 'docViewState';
export const DOC_VIEW_STATE_MAX_ENTRIES = 256;
export const DOC_VIEW_STATE_TIER1_MAX_ENTRIES = 128;
export const DOC_VIEW_STATE_DEBOUNCE_MS = 200;

const PDF_PRESET_SCALES = new Set(['auto', 'page-width', 'page-fit', 'page-actual', 'page-height']);
const KEY_SEP = '\0';

const isNonNegFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;
const isRatio = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;

/** Whether `s` is a valid pdf.js `currentScaleValue` preset or finite zoom factor. */
export function isValidPdfScaleValue(s: unknown): s is string {
  if (typeof s !== 'string' || s.length === 0 || s.length > 64) return false;
  if (PDF_PRESET_SCALES.has(s)) return true;
  if (!/^\d+(?:\.\d+)?$/.test(s)) return false;
  const n = Number(s);
  return Number.isFinite(n) && n >= 0.05 && n <= 20;
}

/** Validates an unknown value as a well-formed `DocumentViewState`. */
export function isDocumentViewState(value: unknown, opts?: { allowViewState?: boolean }): value is DocumentViewState {
  if (!value || typeof value !== 'object') return false;
  const o = value as Record<string, unknown>;
  switch (o.kind) {
    case 'code': {
      if (!isNonNegFinite(o.scrollTop) || !isNonNegFinite(o.scrollLeft)) return false;
      if (o.line !== undefined && !isPosInt(o.line)) return false;
      if (o.col !== undefined && !isPosInt(o.col)) return false;
      if (o.viewState !== undefined) {
        if (!opts?.allowViewState) return false;
        if (typeof o.viewState !== 'object' || o.viewState === null) return false;
      }
      return true;
    }
    case 'markdown': {
      if (o.mode !== 'preview' && o.mode !== 'split' && o.mode !== 'source') return false;
      if (typeof o.topLine !== 'number' || !Number.isFinite(o.topLine) || o.topLine < 1) return false;
      if (o.scrollTop !== undefined && !isNonNegFinite(o.scrollTop)) return false;
      if (o.previewScrollTop !== undefined && !isNonNegFinite(o.previewScrollTop)) return false;
      return true;
    }
    case 'pdf': {
      if (!isPosInt(o.page)) return false;
      if (!isValidPdfScaleValue(o.scaleValue)) return false;
      if (!isRatio(o.scrollTopRatio) || !isRatio(o.scrollLeftRatio)) return false;
      return true;
    }
    case 'preview': {
      if (!isNonNegFinite(o.scrollTop)) return false;
      if (o.scrollLeft !== undefined && !isNonNegFinite(o.scrollLeft)) return false;
      if (o.ratio !== undefined && !isRatio(o.ratio)) return false;
      return true;
    }
    default:
      return false;
  }
}

/** Strict validator for Tier 2 persisted entries (never hydrates heavyweight `viewState`). */
export function isPersistedDocumentViewState(value: unknown): value is DocumentViewState {
  return isDocumentViewState(value, { allowViewState: false });
}

/** Whether a state represents the default un-scrolled origin (no need to keep in storage). */
export function isDefaultDocumentViewState(state: DocumentViewState): boolean {
  switch (state.kind) {
    case 'code':
      return (
        state.viewState === undefined &&
        state.scrollTop <= 0 &&
        state.scrollLeft <= 0 &&
        (state.line === undefined || state.line <= 1) &&
        (state.col === undefined || state.col <= 1)
      );
    case 'markdown':
      return state.mode === 'preview' && state.topLine <= 1 && (state.scrollTop ?? 0) <= 0 && (state.previewScrollTop ?? 0) <= 0;
    case 'pdf':
      return state.page <= 1 && state.scaleValue === 'auto' && state.scrollTopRatio <= 0 && state.scrollLeftRatio <= 0;
    case 'preview':
      return state.scrollTop <= 0 && (state.scrollLeft ?? 0) <= 0 && (state.ratio ?? 0) <= 0;
  }
}

const clampNonNeg = (n: number) => (Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0);
const clampRatio = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, Math.round(n * 10000) / 10000)) : 0);

/** Produces the compact JSON-serializable Tier 2 projection of `state`. */
export function toPersistedDocumentViewState(state: DocumentViewState): DocumentViewState {
  switch (state.kind) {
    case 'code': {
      const out: CodeDocViewState = {
        kind: 'code',
        scrollTop: clampNonNeg(state.scrollTop),
        scrollLeft: clampNonNeg(state.scrollLeft),
      };
      if (state.line !== undefined && Number.isFinite(state.line) && state.line >= 1) out.line = Math.floor(state.line);
      if (state.col !== undefined && Number.isFinite(state.col) && state.col >= 1) out.col = Math.floor(state.col);
      return out;
    }
    case 'markdown': {
      const topLine = Number.isFinite(state.topLine) && state.topLine >= 1 ? Math.round(state.topLine * 1000) / 1000 : 1;
      const out: MarkdownDocViewState = {
        kind: 'markdown',
        mode: state.mode,
        topLine,
      };
      if (state.scrollTop !== undefined) out.scrollTop = clampNonNeg(state.scrollTop);
      if (state.previewScrollTop !== undefined) out.previewScrollTop = clampNonNeg(state.previewScrollTop);
      return out;
    }
    case 'pdf':
      return {
        kind: 'pdf',
        page: Number.isFinite(state.page) && state.page >= 1 ? Math.floor(state.page) : 1,
        scaleValue: isValidPdfScaleValue(state.scaleValue) ? state.scaleValue : 'auto',
        scrollTopRatio: clampRatio(state.scrollTopRatio),
        scrollLeftRatio: clampRatio(state.scrollLeftRatio),
      };
    case 'preview': {
      const out: PreviewDocViewState = {
        kind: 'preview',
        scrollTop: clampNonNeg(state.scrollTop),
      };
      if (state.scrollLeft !== undefined && state.scrollLeft > 0) out.scrollLeft = clampNonNeg(state.scrollLeft);
      if (state.ratio !== undefined) out.ratio = clampRatio(state.ratio);
      return out;
    }
  }
}

export const docTier1Key = (m: string, pane: string, path: string): string => `${m}${KEY_SEP}${pane}${KEY_SEP}${path}`;
export const docTier2Key = (m: string, path: string): string => `${m}${KEY_SEP}${path}`;

function matchKind<K extends DocumentViewStateKind>(
  value: DocumentViewState | undefined,
  kind?: K,
): DocumentViewStateByKind<K> | undefined {
  if (!value) return undefined;
  if (kind && value.kind !== kind) return undefined;
  return value as DocumentViewStateByKind<K>;
}

/** Creates a two-tier DocumentViewStateStore backed by `createViewScrollStore`. */
export function createDocumentViewStateStore(options: DocumentViewStateStoreOptions = {}): DocumentViewStateStore {
  const tier1: ViewScrollStore<DocumentViewState> = createViewScrollStore<DocumentViewState>({
    namespace: `${options.namespace ?? DOC_VIEW_STATE_NAMESPACE}.mem`,
    maxEntries: options.maxTier1Entries ?? DOC_VIEW_STATE_TIER1_MAX_ENTRIES,
    backing: 'memory',
    isEmpty: isDefaultDocumentViewState,
  });

  const tier2: ViewScrollStore<DocumentViewState> = createViewScrollStore<DocumentViewState>({
    namespace: options.namespace ?? DOC_VIEW_STATE_NAMESPACE,
    maxEntries: options.maxEntries ?? DOC_VIEW_STATE_MAX_ENTRIES,
    backing: options.backing ?? 'local',
    storage: options.storage,
    debounceMs: options.debounceMs ?? DOC_VIEW_STATE_DEBOUNCE_MS,
    validate: isPersistedDocumentViewState,
    isEmpty: isDefaultDocumentViewState,
  });

  let detachLifecycle: (() => void) | undefined;
  if (options.attachLifecycle !== false && typeof globalThis.addEventListener === 'function') {
    const onPageHide = () => tier2.flush();
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') tier2.flush();
    };
    globalThis.addEventListener('pagehide', onPageHide);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility);
    }
    detachLifecycle = () => {
      globalThis.removeEventListener('pagehide', onPageHide);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility);
      }
    };
  }

  function get(key: DocKey): DocumentViewState | undefined;
  function get<K extends DocumentViewStateKind>(key: DocKey, kind: K): DocumentViewStateByKind<K> | undefined;
  function get(key: DocKey, kind?: DocumentViewStateKind): DocumentViewState | undefined {
    if (!key.m || !key.path) return undefined;
    if (key.pane) {
      const hit = matchKind(tier1.get(docTier1Key(key.m, key.pane, key.path)), kind);
      if (hit) return hit;
    }
    return matchKind(tier2.get(docTier2Key(key.m, key.path)), kind);
  }

  function peek(key: DocKey): DocumentViewState | undefined;
  function peek<K extends DocumentViewStateKind>(key: DocKey, kind: K): DocumentViewStateByKind<K> | undefined;
  function peek(key: DocKey, kind?: DocumentViewStateKind): DocumentViewState | undefined {
    if (!key.m || !key.path) return undefined;
    if (key.pane) {
      const hit = matchKind(tier1.peek(docTier1Key(key.m, key.pane, key.path)), kind);
      if (hit) return hit;
    }
    return matchKind(tier2.peek(docTier2Key(key.m, key.path)), kind);
  }

  function getTier1(m: string, pane: string, path: string): DocumentViewState | undefined;
  function getTier1<K extends DocumentViewStateKind>(
    m: string,
    pane: string,
    path: string,
    kind: K,
  ): DocumentViewStateByKind<K> | undefined;
  function getTier1(m: string, pane: string, path: string, kind?: DocumentViewStateKind): DocumentViewState | undefined {
    if (!m || !pane || !path) return undefined;
    return matchKind(tier1.get(docTier1Key(m, pane, path)), kind);
  }

  function getTier2(m: string, path: string): DocumentViewState | undefined;
  function getTier2<K extends DocumentViewStateKind>(m: string, path: string, kind: K): DocumentViewStateByKind<K> | undefined;
  function getTier2(m: string, path: string, kind?: DocumentViewStateKind): DocumentViewState | undefined {
    if (!m || !path) return undefined;
    return matchKind(tier2.get(docTier2Key(m, path)), kind);
  }

  function takeTier1(m: string, pane: string, path: string): DocumentViewState | undefined;
  function takeTier1<K extends DocumentViewStateKind>(
    m: string,
    pane: string,
    path: string,
    kind: K,
  ): DocumentViewStateByKind<K> | undefined;
  function takeTier1(m: string, pane: string, path: string, kind?: DocumentViewStateKind): DocumentViewState | undefined {
    if (!m || !pane || !path) return undefined;
    const k = docTier1Key(m, pane, path);
    const val = matchKind(tier1.peek(k), kind);
    if (val) tier1.delete(k);
    return val;
  }

  return {
    get,
    peek,
    getTier1,
    getTier2,
    takeTier1,

    set(key: DocKey, state: DocumentViewState | undefined, opts?: DocumentViewStateSetOptions): void {
      if (!key.m || !key.path) return;
      const writeTier1 = opts?.tier1 !== false && !!key.pane;
      const writeTier2 = opts?.tier2 !== false;
      if (state === undefined) {
        if (writeTier1 && key.pane) tier1.delete(docTier1Key(key.m, key.pane, key.path));
        if (writeTier2) {
          tier2.delete(docTier2Key(key.m, key.path));
          if (opts?.flush) tier2.flush();
        }
        return;
      }
      if (!isDocumentViewState(state, { allowViewState: true })) return;
      if (writeTier1 && key.pane) {
        tier1.set(docTier1Key(key.m, key.pane, key.path), state);
      }
      if (writeTier2) {
        tier2.set(docTier2Key(key.m, key.path), toPersistedDocumentViewState(state));
        if (opts?.flush) tier2.flush();
      }
    },

    deletePane(m: string, pane: string): boolean {
      if (!m || !pane) return false;
      const prefix = `${m}${KEY_SEP}${pane}${KEY_SEP}`;
      let removed = false;
      for (const k of tier1.keys()) {
        if (k.startsWith(prefix)) {
          tier1.delete(k);
          removed = true;
        }
      }
      return removed;
    },

    prunePanes(isGone: (m: string, pane: string) => boolean): boolean {
      let removed = false;
      for (const k of tier1.keys()) {
        const first = k.indexOf(KEY_SEP);
        const second = first >= 0 ? k.indexOf(KEY_SEP, first + 1) : -1;
        if (first < 0 || second < 0) continue;
        const m = k.slice(0, first);
        const pane = k.slice(first + 1, second);
        if (isGone(m, pane)) {
          tier1.delete(k);
          removed = true;
        }
      }
      return removed;
    },

    deleteDoc(m: string, path: string): void {
      if (!m || !path) return;
      const prefix = `${m}${KEY_SEP}`;
      const suffix = `${KEY_SEP}${path}`;
      for (const k of tier1.keys()) {
        if (k.startsWith(prefix) && k.endsWith(suffix)) tier1.delete(k);
      }
      tier2.delete(docTier2Key(m, path));
    },

    flush(): void {
      tier2.flush();
    },

    clear(): void {
      tier1.clear();
      tier2.clear();
    },

    dispose(opts?: { flush?: boolean }): void {
      detachLifecycle?.();
      detachLifecycle = undefined;
      tier1.dispose({ flush: false });
      tier2.dispose(opts);
    },

    get tier1Size(): number {
      return tier1.size;
    },

    get tier2Size(): number {
      return tier2.size;
    },

    tier1Keys(): string[] {
      return tier1.keys();
    },

    tier2Keys(): string[] {
      return tier2.keys();
    },
  };
}

/** Shared singleton store for file editor, Markdown, PDF and preview view states. */
export const docViewState: DocumentViewStateStore = createDocumentViewStateStore();

/** Clears all Tier 1 and Tier 2 document view states (for tests). */
export function resetDocViewState(): void {
  docViewState.clear();
}
