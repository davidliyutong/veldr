// Cycle-free leaf registry allowing TerminalView instances to expose the
// currently focused visible terminal as a voice-dictation target (bracketed
// paste insert + single-line backspace undo) without importing any plugin.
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
  activeId?: string;
  lastUserInput?: { id: string; at: number };
}

export const useTerminalAiHooks = create<TerminalAiHooksState>(() => ({
  targets: {},
}));

const targetTokens = new WeakMap<TerminalDictationTarget, symbol>();

function cloneWithFocusedAt(target: TerminalDictationTarget, focusedAt: number): TerminalDictationTarget {
  const token = targetTokens.get(target);
  const descriptors = Object.getOwnPropertyDescriptors(target);
  descriptors.focusedAt = { value: focusedAt, enumerable: true, writable: true, configurable: true };
  const copy = Object.defineProperties({}, descriptors) as TerminalDictationTarget;
  if (token) targetTokens.set(copy, token);
  return copy;
}

export function registerTerminalDictationTarget(target: TerminalDictationTarget, active: boolean): () => void {
  const token = Symbol('terminal-dictation-target');
  targetTokens.set(target, token);
  useTerminalAiHooks.setState((cur) => ({
    targets: { ...cur.targets, [target.id]: target },
    activeId: active ? target.id : cur.activeId,
  }));
  return () => {
    useTerminalAiHooks.setState((cur) => {
      const current = cur.targets[target.id];
      if (!current || targetTokens.get(current) !== token) return cur;
      const next = { ...cur.targets };
      delete next[target.id];
      return {
        targets: next,
        activeId: cur.activeId === target.id ? undefined : cur.activeId,
      };
    });
  };
}

export function markTerminalDictationActive(id: string): void {
  useTerminalAiHooks.setState((cur) => {
    const t = cur.targets[id];
    if (!t) return cur;
    return {
      targets: { ...cur.targets, [id]: cloneWithFocusedAt(t, Date.now()) },
      activeId: id,
    };
  });
}

/** Records user typing/input in a terminal so pending post-dictation Undo clears. */
export function notifyTerminalUserInput(id: string): void {
  useTerminalAiHooks.setState({ lastUserInput: { id, at: Date.now() } });
}
