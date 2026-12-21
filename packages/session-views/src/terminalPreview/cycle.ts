// Switch Agent Preview Layout (the agents plugin's command
// agents.preview.cycle; Cmd+Shift+V in the desktop app on macOS): steps the
// focused terminal's curtain through its forms, CLI, Split, Full and back
// (state.ts nextMode). The keyboard goes with it: to the terminal in CLI and
// Split, to the Send to Terminal bar in Full, where the terminal is out of
// sight.
import { agentKind } from '@workspace/client-core/agents';
import { agentOf } from '@workspace/terminal/agent';
import { paneHandle } from '@workspace/terminal/panes';
import { isLive, type TerminalRecord } from '@workspace/terminal/protocol';
import { CurtainMode, nextMode, previewKey, useTerminalPreviewState } from './state';

/** The command's id (backend/kernel/config/keybindings/commands.ts). */
export const PREVIEW_CYCLE_COMMAND = 'agents.preview.cycle';

/** Whether a terminal has a curtain: it runs, and its agent has a
 * transcript the preview reads. */
export function hasCurtain(record: TerminalRecord | undefined): boolean {
  return !!record && isLive(record) && !!agentKind(agentOf(record))?.transcript;
}

/** The curtain that takes the keyboard in its Send to Terminal bar once it
 * is drawn full (takeSendFocus). */
let sendFocus: string | undefined;

/** Shows the next form of the curtain of terminal on machine m, and moves
 * the keyboard with it; returns that form. */
export function cyclePreview(m: string, terminal: string): CurtainMode {
  const preview = useTerminalPreviewState.getState();
  const key = previewKey(m, terminal);
  const next = nextMode(preview.panes[key]?.mode ?? CurtainMode.Cli);
  sendFocus = next === CurtainMode.Fullscreen ? key : undefined;
  preview.setMode(m, terminal, next);
  if (next !== CurtainMode.Fullscreen) paneHandle(m, terminal)?.focus();
  return next;
}

/** Whether the curtain of key is to take the keyboard in its Send to
 * Terminal bar (once). */
export function takeSendFocus(key: string): boolean {
  if (sendFocus !== key) return false;
  sendFocus = undefined;
  return true;
}
