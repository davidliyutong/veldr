// The form a terminal's curtain shows (state.ts CurtainMode): the one the
// user picked for the terminal, else the client's default for it (host.ts
// defaultMode: cli on the desktop); cli while it is folded for an agent that
// waits in the terminal (state.ts folded) or held folded by the client until
// the user opens it (state.ts held); and of the forms the client
// offers now (host.ts useModes: no split on a phone held upright), the one
// nearest to it. The curtain draws it, and a client's own controls (the
// phone's title bar) read and pick it here, so both show the same form.
import type { TerminalRecord } from '@workspace/terminal/protocol';
import { terminalPreviewHost } from './host';
import { CurtainMode, previewKey, useTerminalPreviewState } from './state';

const ALL_MODES: readonly CurtainMode[] = Object.values(CurtainMode);
const allModes = () => ALL_MODES;

/** The form of the curtain that can be shown of those offered: a split not
 * offered is shown full (the preview), anything else not offered folded. */
export function offeredMode(mode: CurtainMode, modes: readonly CurtainMode[]): CurtainMode {
  if (modes.includes(mode)) return mode;
  if (mode === CurtainMode.Split && modes.includes(CurtainMode.Fullscreen)) return CurtainMode.Fullscreen;
  return CurtainMode.Cli;
}

export interface CurtainForm {
  /** The form shown. */
  mode: CurtainMode;
  /** The forms offered now, in the cycle's order. */
  modes: readonly CurtainMode[];
  /** Folded while the agent waits in the terminal. */
  folded: boolean;
  /** Held folded by the client, where it would show the preview (cli
   * otherwise), until the user picks a form. */
  held: boolean;
}

/** The form of the curtain of terminal on machine m, its record as the
 * client follows it; a hook. */
export function useCurtainForm(m: string, terminal: string, record: TerminalRecord | undefined): CurtainForm {
  const key = previewKey(m, terminal);
  const picked = useTerminalPreviewState((s) => s.panes[key]?.mode);
  const folded = useTerminalPreviewState((s) => key in s.folded);
  const holding = useTerminalPreviewState((s) => key in s.held);
  const useModes = terminalPreviewHost.useModes ?? allModes;
  const modes = useModes();
  const chosen = picked ?? terminalPreviewHost.defaultMode?.(record) ?? CurtainMode.Cli;
  const mode = offeredMode(chosen, modes);
  const held = holding && !folded && mode !== CurtainMode.Cli;
  return { mode: folded || holding ? CurtainMode.Cli : mode, modes, folded, held };
}

/** Picks the form of the curtain of terminal on machine m (and unfolds it). */
export function pickCurtainForm(m: string, terminal: string, mode: CurtainMode): void {
  useTerminalPreviewState.getState().setMode(m, terminal, mode);
}
