// Paste and Enter can target different programs even in the same pane.
// Check both the mount and the foreground recipient before each write.
import { waitForDelay } from '@workspace/client-core/retry';
import { agentStatus, confirmedAgentSession } from '@workspace/terminal/agent';
import { capturePane, paneHandle, type PaneHandle } from '@workspace/terminal/panes';
import { isLive, runningProgram } from '@workspace/terminal/protocol';
import { terminalPreviewHost } from './host';
import { screenShowsMenu } from './screenMenu';

export const BRACKETED_PASTE_START = '\x1b[200~';
export const BRACKETED_PASTE_END = '\x1b[201~';
export const ENTER_DELAY_MS = 250;

const encoder = new TextEncoder();

export type SendRejectReason = 'empty' | 'not_live' | 'blocked' | 'menu' | 'no_handle' | 'aborted' | 'failed';

type Rejection = { ok: false; reason: SendRejectReason };
export type SendToTerminalResult = { ok: true } | Rejection;

/** Strips any embedded bracketed-paste markers and normalizes CRLF -> LF so
 * user text can never break out of the bracketed paste envelope. */
export function sanitizeForBracketedPaste(text: string): string {
  return text.replaceAll(BRACKETED_PASTE_START, '').replaceAll(BRACKETED_PASTE_END, '').replace(/\r\n?/g, '\n');
}

/** Rechecks whether `terminal` on machine `m` is currently safe to accept a
 * fullscreen prompt injection. */
export function checkTerminalSendState(m: string, terminal: string): { ok: true; handle: PaneHandle } | Rejection {
  const record = terminalPreviewHost.record(m, terminal);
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

export function captureTerminalRecipient(m: string, terminal: string) {
  // Restarting a shell can preserve its pane. Even returning to the shell
  // prompt changes who would receive Enter.
  const target = () => {
    const record = terminalPreviewHost.record(m, terminal);
    return JSON.stringify([
      runningProgram(record),
      record?.agent,
      record?.agent_session,
      record?.agent_session_source,
      record?.agent_session_status,
    ]);
  };
  const original = target();
  return () => target() === original;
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

  const registered = capturePane(m, terminal);
  const current = captureTerminalRecipient(m, terminal);
  function recipient() {
    if (opts.signal?.aborted) return { ok: false, reason: 'aborted' } as const;
    const target = checkTerminalSendState(m, terminal);
    if (!target.ok) return target;
    if (!confirmedAgentSession(terminalPreviewHost.record(m, terminal))) return { ok: false, reason: 'aborted' } as const;
    if (opts.signal?.aborted || registered() !== target.handle || !current()) return { ok: false, reason: 'aborted' } as const;
    return target;
  }

  const paste = recipient();
  if (!paste.ok) return paste;
  if (paste.handle.send) paste.handle.send(encoder.encode(BRACKETED_PASTE_START + clean + BRACKETED_PASTE_END));
  else paste.handle.paste(clean);

  if (!(await waitForDelay(opts.enterDelayMs ?? ENTER_DELAY_MS, opts.signal))) return { ok: false, reason: 'aborted' };
  const enter = recipient();
  if (!enter.ok) return enter;
  if (enter.handle.send) enter.handle.send(encoder.encode('\r'));
  else enter.handle.type('\r');
  return { ok: true };
}
