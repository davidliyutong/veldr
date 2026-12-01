// UI-side local-only state for the Terminal Advanced Preview Roll-Down Curtain.
// Persisted ONLY in the browser's localStorage under the branded key
// (`storage('terminalPreview')`); NEVER synced across machines or written into
// the workspace layout document.
import { create } from 'zustand';
import { storage } from '../../brand';

/** The curtain's forms, in the order Switch Preview Layout
 * (agents.preview.cycle) steps through them, back to the first after the
 * last: folded (the terminal alone), over the pane's top part, over all of
 * it. Their values are stored (TERMINAL_PREVIEW_STORAGE_KEY). */
export const CurtainMode = {
  Cli: 'cli',
  Split: 'split',
  Fullscreen: 'fullscreen',
} as const;
export type CurtainMode = (typeof CurtainMode)[keyof typeof CurtainMode];

export interface PaneCurtainState {
  mode: CurtainMode;
  /** Fraction of the terminal pane height occupied in 'split' mode (0.22..0.78). */
  splitRatio: number;
  /** Monotonic touch order for bounded LRU eviction. */
  updatedAt: number;
}

export const DEFAULT_SPLIT_RATIO = 0.5;
export const CURTAIN_MIN_SPLIT = 0.22;
export const CURTAIN_MAX_SPLIT = 0.78;
const MAX_PERSISTED_PANES = 200;
export const TERMINAL_PREVIEW_STORAGE_KEY = 'terminalPreview';

export function clampSplitRatio(ratio: number): number {
  if (!Number.isFinite(ratio)) return DEFAULT_SPLIT_RATIO;
  return Math.min(Math.max(ratio, CURTAIN_MIN_SPLIT), CURTAIN_MAX_SPLIT);
}

export function previewKey(m: string, terminal: string): string {
  return `${m}\0${terminal}`;
}

/** The forms in the order of the cycle (CurtainMode). */
const CYCLE: readonly CurtainMode[] = Object.values(CurtainMode);

/** The form after mode in the cycle. */
export function nextMode(mode: CurtainMode): CurtainMode {
  return CYCLE[(CYCLE.indexOf(mode) + 1) % CYCLE.length];
}

function isCurtainMode(v: unknown): v is CurtainMode {
  return (CYCLE as readonly unknown[]).includes(v);
}

function readPersisted(): Record<string, PaneCurtainState> {
  try {
    const raw = storage.get(TERMINAL_PREVIEW_STORAGE_KEY);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, PaneCurtainState> = {};
    let count = 0;
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (count >= MAX_PERSISTED_PANES) break;
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const obj = v as Record<string, unknown>;
      if (!isCurtainMode(obj.mode)) continue;
      out[k] = {
        mode: obj.mode,
        splitRatio: clampSplitRatio(typeof obj.splitRatio === 'number' ? obj.splitRatio : DEFAULT_SPLIT_RATIO),
        updatedAt: typeof obj.updatedAt === 'number' ? obj.updatedAt : count,
      };
      count++;
    }
    return out;
  } catch {
    return {};
  }
}

function writePersisted(panes: Record<string, PaneCurtainState>): void {
  const entries = Object.entries(panes);
  let trimmed = panes;
  if (entries.length > MAX_PERSISTED_PANES) {
    entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    trimmed = Object.fromEntries(entries.slice(0, MAX_PERSISTED_PANES));
  }
  storage.set(TERMINAL_PREVIEW_STORAGE_KEY, JSON.stringify(trimmed));
}

interface PreviewStore {
  panes: Record<string, PaneCurtainState>;
  setMode(m: string, terminal: string, mode: CurtainMode): void;
  setSplitRatio(m: string, terminal: string, ratio: number): void;
  toggle(m: string, terminal: string): void;
  clear(m: string, terminal: string): void;
  resetAll(): void;
}

export const useTerminalPreviewState = create<PreviewStore>((set) => ({
  panes: readPersisted(),

  setMode(m, terminal, mode) {
    const k = previewKey(m, terminal);
    set((s) => {
      const prev = s.panes[k];
      if (prev && prev.mode === mode) return s;
      const next: Record<string, PaneCurtainState> = {
        ...s.panes,
        [k]: {
          mode,
          splitRatio: prev?.splitRatio ?? DEFAULT_SPLIT_RATIO,
          updatedAt: Date.now(),
        },
      };
      writePersisted(next);
      return { panes: next };
    });
  },

  setSplitRatio(m, terminal, ratio) {
    const k = previewKey(m, terminal);
    const clamped = clampSplitRatio(ratio);
    set((s) => {
      const prev = s.panes[k];
      const next: Record<string, PaneCurtainState> = {
        ...s.panes,
        [k]: {
          mode: prev?.mode ?? CurtainMode.Split,
          splitRatio: clamped,
          updatedAt: Date.now(),
        },
      };
      writePersisted(next);
      return { panes: next };
    });
  },

  toggle(m, terminal) {
    const k = previewKey(m, terminal);
    set((s) => {
      const prev = s.panes[k];
      const nextMode: CurtainMode = !prev || prev.mode === CurtainMode.Cli ? CurtainMode.Split : CurtainMode.Cli;
      const next: Record<string, PaneCurtainState> = {
        ...s.panes,
        [k]: {
          mode: nextMode,
          splitRatio: prev?.splitRatio ?? DEFAULT_SPLIT_RATIO,
          updatedAt: Date.now(),
        },
      };
      writePersisted(next);
      return { panes: next };
    });
  },

  clear(m, terminal) {
    const k = previewKey(m, terminal);
    set((s) => {
      if (!(k in s.panes)) return s;
      const next = { ...s.panes };
      delete next[k];
      writePersisted(next);
      return { panes: next };
    });
  },

  resetAll() {
    set({ panes: {} });
    storage.remove(TERMINAL_PREVIEW_STORAGE_KEY);
  },
}));

/** Reloads persisted state from localStorage (used by tests after manipulating localStorage). */
export function reloadTerminalPreviewState(): void {
  useTerminalPreviewState.setState({ panes: readPersisted() });
}
