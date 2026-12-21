// @state mobile-terminal-font | Client, machine and terminal | hub removal | use the default size | forget zoom for this hub | Local pinch gesture
// @state-input client-scope | Forget only entries for the removed account and hub
// How the terminal page shown draws its terminal, which its menu changes
// (ui/SessionMenu.tsx) and its screen follows (ui/TerminalScreen.tsx): shown
// whole at the size another client gave it (the default), or sized by the
// phone ("Fit to phone") until the user restores its size or leaves.
// Also remembers per-terminal pinch-zoom text size in memory (bounded LRU,
// scoped per Hub and cleared on Hub removal).
import { create } from 'zustand';
import { inClientScope, onForgetClientScope, scopedKey } from '@workspace/client-core/clientScope';
import { sessionKey } from '../state/mobileStore.ts';

export const terminalViewKey = (machineId: string, terminal: string) => scopedKey(sessionKey(machineId, terminal));

export interface TerminalViewState {
  /** The terminals the phone sizes, by session key (machine and terminal). */
  readonly fitted: Readonly<Record<string, true>>;
}

export const useTerminalView = create<TerminalViewState>(() => ({ fitted: {} }));

/** Sizes the terminal of key to the phone (on), or gives it back its size. */
export function setFitted(key: string, on: boolean): void {
  useTerminalView.setState((s) => {
    if (!!s.fitted[key] === on) return s;
    const fitted = { ...s.fitted };
    if (on) fitted[key] = true;
    else delete fitted[key];
    return { fitted };
  });
}

/** How many terminals' pinch-zoom text sizes are kept in memory. */
export const MAX_ZOOM_ENTRIES = 32;
const userFonts = new Map<string, number>();

onForgetClientScope((scope) => {
  for (const k of [...userFonts.keys()]) {
    if (inClientScope(k, scope)) userFonts.delete(k);
  }
});

/** The pinch-zoom text size kept for a terminal in the active Hub's scope, or null. */
export function getRememberedTerminalFont(machineId: string, terminal: string): number | null {
  const k = terminalViewKey(machineId, terminal);
  const v = userFonts.get(k);
  if (v === undefined) return null;
  userFonts.delete(k);
  userFonts.set(k, v);
  return v;
}

/** Keeps the pinch-zoom text size for a terminal in the active Hub's scope (bounded LRU). */
export function setRememberedTerminalFont(machineId: string, terminal: string, font: number | null): void {
  const k = terminalViewKey(machineId, terminal);
  userFonts.delete(k);
  if (font === null || !Number.isFinite(font) || font <= 0) return;
  userFonts.set(k, font);
  while (userFonts.size > MAX_ZOOM_ENTRIES) {
    const oldest = userFonts.keys().next().value;
    if (oldest === undefined) break;
    userFonts.delete(oldest);
  }
}

/** Clears every remembered pinch-zoom text size (for tests). */
export function clearRememberedTerminalFonts(): void {
  userFonts.clear();
}
