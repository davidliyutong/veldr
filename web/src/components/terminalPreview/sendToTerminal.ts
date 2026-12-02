// Fullscreen Roll-Down Curtain "Send to terminal" helper.
//
// Protocol (PLAN.md §11.1):
// 1. Recheck terminal state immediately before sending (live, not viewOnly,
//    agent NOT in `blocked` confirmation state, pane handle registered and
//    attached so what it is sent reaches the program, and
//    the screen not ending in a selection list or dialog, screenMenu.ts:
//    Enter there picks its selected option, as with Codex's question near a
//    rate limit, which switched the model).
// 2. Sanitize embedded bracketed-paste escape sequences (`\x1b[200~` / `\x1b[201~`)
//    and send payload wrapped in bracketed paste: `\x1b[200~<text>\x1b[201~`.
// 3. Wait 250ms (ENTER_DELAY_MS) so TUI agents finish ingesting the paste buffer.
// 4. Recheck terminal state AGAIN right before sending Enter (`\r`, 0x0d) so
//    we never submit into an exited terminal or a newly-arrived confirmation prompt.
import { agentStatus } from '../../lib/machine';
import { paneHandle, type PaneHandle } from '../../state/panes';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import { isLive } from '../../term/protocol';
import { screenShowsMenu } from './screenMenu';

export const BRACKETED_PASTE_START = '\x1b[200~';
export const BRACKETED_PASTE_END = '\x1b[201~';
export const ENTER_DELAY_MS = 250;

const encoder = new TextEncoder();

export type SendRejectReason = 'empty' | 'view_only' | 'not_live' | 'blocked' | 'menu' | 'no_handle' | 'aborted' | 'failed';

export interface SendToTerminalResult {
  ok: boolean;
  reason?: SendRejectReason;
}

/** Strips any embedded bracketed-paste markers and normalizes CRLF -> LF so
 * user text can never break out of the bracketed paste envelope. */
export function sanitizeForBracketedPaste(text: string): string {
  return text.replaceAll(BRACKETED_PASTE_START, '').replaceAll(BRACKETED_PASTE_END, '').replace(/\r\n?/g, '\n');
}

/** Rechecks whether `terminal` on machine `m` is currently safe to accept a
 * fullscreen prompt injection. */
export function checkTerminalSendState(
  m: string,
  terminal: string,
): { ok: true; handle: PaneHandle } | { ok: false; reason: SendRejectReason } {
  if (useStore.getState().viewOnly) return { ok: false, reason: 'view_only' };
  const record = useTerms.getState().machines[m]?.terminals[terminal];
  if (!record || !isLive(record)) return { ok: false, reason: 'not_live' };
  if (agentStatus(record) === 'blocked') return { ok: false, reason: 'blocked' };
  const handle = paneHandle(m, terminal);
  if (!handle) return { ok: false, reason: 'no_handle' };
  // A pane not attached (its connection gone, attaching again) drops what
  // it is sent: refused, the draft kept, rather than lost.
  if (handle.canSend?.() === false) return { ok: false, reason: 'failed' };
  if (screenShowsMenu(handle.screenText())) return { ok: false, reason: 'menu' };
  return { ok: true, handle };
}

function waitMs(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      window.clearTimeout(timer);
      resolve(false);
    };
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function writeBytes(handle: PaneHandle, text: string, bytes: Uint8Array, isEnter: boolean): void {
  if (typeof handle.send === 'function') {
    handle.send(bytes);
  } else if (isEnter) {
    handle.type('\r');
  } else {
    handle.paste(text);
  }
}

/** Sends text to the underlying CLI terminal using bracketed paste + 250ms
 * delayed Enter, rechecking terminal state right before BOTH steps. */
export async function sendToTerminal(
  m: string,
  terminal: string,
  rawText: string,
  opts: { signal?: AbortSignal; enterDelayMs?: number } = {},
): Promise<SendToTerminalResult> {
  const clean = sanitizeForBracketedPaste(rawText);
  if (clean.trim() === '') return { ok: false, reason: 'empty' };

  // Pre-paste recheck.
  const beforePaste = checkTerminalSendState(m, terminal);
  if (!beforePaste.ok) return beforePaste;

  const wrapped = `${BRACKETED_PASTE_START}${clean}${BRACKETED_PASTE_END}`;
  writeBytes(beforePaste.handle, clean, encoder.encode(wrapped), false);

  const delay = opts.enterDelayMs ?? ENTER_DELAY_MS;
  const waited = await waitMs(delay, opts.signal);
  if (!waited) return { ok: false, reason: 'aborted' };

  // Pre-Enter recheck: abort cleanly if terminal exited, became view-only, or
  // agent entered `blocked` confirmation state during the 250ms delay.
  const beforeEnter = checkTerminalSendState(m, terminal);
  if (!beforeEnter.ok) return beforeEnter;

  writeBytes(beforeEnter.handle, '\r', new Uint8Array([0x0d]), true);
  return { ok: true };
}
