import { commandWindow } from '@workspace/ui/window';
// Where a document's view was left (how far it was scrolled, a PDF's page
// and zoom, an editor's cursor), for it to be shown the same way again. Two
// tiers, both bounded LRUs of createViewScrollStore (lib/viewScroll.ts):
// - by pane (machine, pane, path), in memory: what a pane showed last,
//   including what cannot be stored (Monaco's view state);
// - by file (machine, path), in localStorage: what any pane opening the
//   file starts from, after a reload too. Writes are debounced and flushed
//   when the page is hidden or left.
//
// The store knows no kind of view: each is defined where it is drawn
// (defineDocViewKind: the file editor's code and Markdown, the PDF viewer's,
// the preview's), and a state is read back only through its kind, which
// checks it, since what storage holds was written by any earlier release.
import { createViewScrollStore, type StorageLike, type ViewScrollBacking, type ViewScrollStore } from './viewScroll';

/** A kind of view's state: `kind` names it. */
export interface DocViewStateBase {
  kind: string;
}

/** A kind of view state, defined where views of that kind are drawn. */
export interface DocViewKind<S extends DocViewStateBase> {
  readonly kind: S['kind'];
  /** Whether a value of this kind is well-formed. A stored one holds only
   * what stored() keeps; one in memory may hold more (a view state). */
  valid(value: Record<string, unknown>, stored: boolean): boolean;
  /** Whether a state is how a view of this kind starts: nothing to keep. */
  isDefault(state: S): boolean;
  /** What of a state is stored: plain JSON, compact. */
  stored(state: S): S;
}

const kinds = new Map<string, DocViewKind<DocViewStateBase>>();

/** Defines a kind of view state: the store keeps states of a kind only once
 * it is defined. */
export function defineDocViewKind<S extends DocViewStateBase>(def: DocViewKind<S>): DocViewKind<S> {
  kinds.set(def.kind, def as unknown as DocViewKind<DocViewStateBase>);
  return def;
}

// Checks and rounding the kinds share.
export const isNonNegFinite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
export const isPosInt = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 1;
export const isRatio = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
export const roundNonNeg = (n: number) => (Number.isFinite(n) && n > 0 ? Math.round(n * 100) / 100 : 0);
export const roundRatio = (n: number) => (Number.isFinite(n) ? Math.min(1, Math.max(0, Math.round(n * 10000) / 10000)) : 0);

/** A document: on machine m, at path, in a pane when the state is the pane's. */
export interface DocKey {
  m: string;
  pane?: string;
  path: string;
}

export interface DocViewStateSetOptions {
  /** Keep it as the pane's when key.pane is given (default: true). */
  tier1?: boolean;
  /** Keep what kind.stored() keeps of it as the file's (default: true). */
  tier2?: boolean;
  /** Write the file's tier to storage now (a view going away). */
  flush?: boolean;
}

export interface DocViewStateStoreOptions {
  /** The storage namespace of the files' tier (default: DOC_VIEW_STATE_NAMESPACE). */
  namespace?: string;
  /** How many files' states are kept (default: DOC_VIEW_STATE_MAX_ENTRIES). */
  maxEntries?: number;
  /** How many panes' states are kept (default: DOC_VIEW_STATE_TIER1_MAX_ENTRIES). */
  maxTier1Entries?: number;
  backing?: ViewScrollBacking;
  /** Storage of the files' tier in place of backing's (tests). */
  storage?: StorageLike | null;
  /** How long writes to storage wait (default: DOC_VIEW_STATE_DEBOUNCE_MS). */
  debounceMs?: number;
  /** Flush on pagehide and when the page is hidden (default: true). */
  attachLifecycle?: boolean;
}

export interface DocViewStateStore {
  /** The pane's state of the document, else the file's. */
  get<S extends DocViewStateBase>(key: DocKey, kind: DocViewKind<S>): S | undefined;
  /** The pane's state of the document only. */
  getTier1<S extends DocViewStateBase>(m: string, pane: string, path: string, kind: DocViewKind<S>): S | undefined;
  /** The file's state only. */
  getTier2<S extends DocViewStateBase>(m: string, path: string, kind: DocViewKind<S>): S | undefined;
  /** The pane's state of the document, removed from the pane's tier. */
  takeTier1<S extends DocViewStateBase>(m: string, pane: string, path: string, kind: DocViewKind<S>): S | undefined;
  /** Keeps state (of a defined kind) as the pane's and the file's; undefined forgets them. */
  set<S extends DocViewStateBase>(key: DocKey, state: S | undefined, opts?: DocViewStateSetOptions): void;
  /** Forgets the pane's states; whether it had any. */
  deletePane(m: string, pane: string): boolean;
  /** Forgets the states of the panes isGone says are gone; whether there were any. */
  prunePanes(isGone: (m: string, pane: string) => boolean): boolean;
  clear(): void;
  /** Removes its listeners, flushing unless { flush: false }. */
  dispose(opts?: { flush?: boolean }): void;
  readonly tier1Size: number;
  readonly tier2Size: number;
  tier1Keys(): string[];
}

export const DOC_VIEW_STATE_NAMESPACE = 'docViewState';
export const DOC_VIEW_STATE_MAX_ENTRIES = 256;
export const DOC_VIEW_STATE_TIER1_MAX_ENTRIES = 128;
export const DOC_VIEW_STATE_DEBOUNCE_MS = 200;

const KEY_SEP = '\0';
const tier1Key = (m: string, pane: string, path: string): string => `${m}${KEY_SEP}${pane}${KEY_SEP}${path}`;
const tier2Key = (m: string, path: string): string => `${m}${KEY_SEP}${path}`;

const isStateShape = (v: unknown): v is DocViewStateBase =>
  !!v && typeof v === 'object' && typeof (v as { kind?: unknown }).kind === 'string';

/** Whether a state is its kind's default (an undefined kind's never is). */
const isDefaultState = (s: DocViewStateBase) => kinds.get(s.kind)?.isDefault(s) ?? false;

/** value as a state of kind, if it is a well-formed one. */
function asKind<S extends DocViewStateBase>(value: DocViewStateBase | undefined, kind: DocViewKind<S>, stored: boolean): S | undefined {
  if (!value || value.kind !== kind.kind) return undefined;
  return kind.valid(value as unknown as Record<string, unknown>, stored) ? (value as S) : undefined;
}

export function createDocViewStateStore(options: DocViewStateStoreOptions = {}): DocViewStateStore {
  const namespace = options.namespace ?? DOC_VIEW_STATE_NAMESPACE;
  const tier1: ViewScrollStore<DocViewStateBase> = createViewScrollStore<DocViewStateBase>({
    namespace: `${namespace}.mem`,
    maxEntries: options.maxTier1Entries ?? DOC_VIEW_STATE_TIER1_MAX_ENTRIES,
    backing: 'memory',
    isEmpty: isDefaultState,
  });
  // What is read back from storage is checked by its kind when it is asked
  // for, since the kinds are defined as their views load.
  const tier2: ViewScrollStore<DocViewStateBase> = createViewScrollStore<DocViewStateBase>({
    namespace,
    maxEntries: options.maxEntries ?? DOC_VIEW_STATE_MAX_ENTRIES,
    backing: options.backing ?? 'local',
    storage: options.storage,
    debounceMs: options.debounceMs ?? DOC_VIEW_STATE_DEBOUNCE_MS,
    validate: isStateShape,
    isEmpty: isDefaultState,
  });

  let detachLifecycle: (() => void) | undefined;
  if (options.attachLifecycle !== false && typeof globalThis.addEventListener === 'function') {
    const onPageHide = () => tier2.flush();
    const onVisibility = () => {
      if (typeof commandWindow()?.document !== 'undefined' && commandWindow()?.document.visibilityState === 'hidden') tier2.flush();
    };
    globalThis.addEventListener('pagehide', onPageHide);
    if (typeof commandWindow()?.document !== 'undefined') commandWindow()?.document.addEventListener('visibilitychange', onVisibility);
    detachLifecycle = () => {
      globalThis.removeEventListener('pagehide', onPageHide);
      if (typeof commandWindow()?.document !== 'undefined') commandWindow()?.document.removeEventListener('visibilitychange', onVisibility);
    };
  }

  const getTier1 = <S extends DocViewStateBase>(m: string, pane: string, path: string, kind: DocViewKind<S>) =>
    m && pane && path ? asKind(tier1.get(tier1Key(m, pane, path)), kind, false) : undefined;
  const getTier2 = <S extends DocViewStateBase>(m: string, path: string, kind: DocViewKind<S>) =>
    m && path ? asKind(tier2.get(tier2Key(m, path)), kind, true) : undefined;
  const prunePanes = (isGone: (m: string, pane: string) => boolean): boolean => {
    let removed = false;
    for (const k of tier1.keys()) {
      const [m, pane] = k.split(KEY_SEP, 2);
      if (pane !== undefined && isGone(m, pane)) {
        tier1.delete(k);
        removed = true;
      }
    }
    return removed;
  };

  return {
    get: (key, kind) => (key.pane ? getTier1(key.m, key.pane, key.path, kind) : undefined) ?? getTier2(key.m, key.path, kind),
    getTier1,
    getTier2,
    takeTier1(m, pane, path, kind) {
      const state = getTier1(m, pane, path, kind);
      if (state) tier1.delete(tier1Key(m, pane, path));
      return state;
    },

    set(key, state, opts) {
      if (!key.m || !key.path) return;
      const writeTier1 = opts?.tier1 !== false && !!key.pane;
      const writeTier2 = opts?.tier2 !== false;
      if (state === undefined) {
        if (writeTier1) tier1.delete(tier1Key(key.m, key.pane!, key.path));
        if (writeTier2) tier2.delete(tier2Key(key.m, key.path));
      } else {
        const kind = kinds.get(state.kind);
        if (!kind?.valid(state as unknown as Record<string, unknown>, false)) return;
        if (writeTier1) tier1.set(tier1Key(key.m, key.pane!, key.path), state);
        if (writeTier2) tier2.set(tier2Key(key.m, key.path), kind.stored(state));
      }
      if (writeTier2 && opts?.flush) tier2.flush();
    },

    deletePane: (m, pane) => prunePanes((km, kp) => km === m && kp === pane),
    prunePanes,

    clear() {
      tier1.clear();
      tier2.clear();
    },

    dispose(opts) {
      detachLifecycle?.();
      detachLifecycle = undefined;
      tier1.dispose({ flush: false });
      tier2.dispose(opts);
    },

    get tier1Size() {
      return tier1.size;
    },
    get tier2Size() {
      return tier2.size;
    },
    tier1Keys: () => tier1.keys(),
  };
}

/** The app's store: the file editor's, the PDF viewer's and previews' views. */
export const docViewState: DocViewStateStore = createDocViewStateStore();

/** Forgets every state (tests). */
export function resetDocViewState(): void {
  docViewState.clear();
}

if (import.meta.env.MODE === 'test') globalThis.registerRendererReset('state', resetDocViewState);
