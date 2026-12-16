// Cycle-free leaf registry allowing TerminalView instances to expose the
// currently focused visible terminal as a voice-dictation target (bracketed
// paste insert + single-line backspace undo) without importing any plugin.
import { focusTargets } from '@workspace/client-core/focusTargets';
import { create } from 'zustand';

export interface TerminalDictationTarget {
  id: string;
  machine: string;
  terminal: string;
  label: string;
  el: HTMLElement | null;
  focusedAt: number;
  /** Whether the terminal's foreground program has bracketed paste (DEC 2004) enabled. */
  bracketedPaste?: () => boolean;
  insertText: (text: string) => void;
  sendBackspaces: (count: number) => void;
  focus: () => void;
}

interface TerminalAiHooksState {
  targets: Record<string, TerminalDictationTarget>;
  lastUserInput?: { id: string; at: number };
}

export const useTerminalAiHooks = create<TerminalAiHooksState>(() => ({
  targets: {},
}));

const targets = focusTargets(
  () => useTerminalAiHooks.getState().targets,
  (targets) => useTerminalAiHooks.setState({ targets }),
);
export const terminalRegistration = targets.registration;

export function registerTerminalDictationTarget(target: TerminalDictationTarget) {
  const handle = targets.register(target);
  return Object.assign(handle, {
    input() {
      if (handle.current()) useTerminalAiHooks.setState({ lastUserInput: { id: handle.id, at: Date.now() } });
    },
  });
}
