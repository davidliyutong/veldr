// How the terminal page shown draws its terminal, which its menu changes
// (ui/SessionMenu.tsx) and its screen follows (ui/TerminalScreen.tsx): shown
// whole at the size another client gave it (the default), or sized by the
// phone ("Fit to phone") until the user restores its size or leaves.
import { create } from 'zustand';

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
