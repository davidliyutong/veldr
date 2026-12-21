// A variable another part of the vault panel points at (a name in the
// access log): the panel shows its Variables tab, filtered to it.

import { create } from 'zustand';

export const useVaultFocus = create<{ variable?: string; seq: number }>(() => ({ seq: 0 }));

/** Shows variable name on the Variables tab. */
export function showVariable(name: string) {
  useVaultFocus.setState((s) => ({ variable: name, seq: s.seq + 1 }));
}

/** The variable pointed at, once: the tab that shows it takes it. */
export function takeFocusedVariable(): string | undefined {
  const v = useVaultFocus.getState().variable;
  if (v !== undefined) useVaultFocus.setState({ variable: undefined });
  return v;
}
