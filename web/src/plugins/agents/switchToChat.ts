// Bidirectional Chat <-> Local CLI helper (CLI -> Chat side):
// Switches an actively running CLI coding agent session in a terminal into a
// native Chat pane by gracefully exiting the CLI first (so two processes never
// write the same session concurrently) and then importing the session via
// plugins/chat/imports.ts.
import { agentKind, chatAdapter, isSessionIdFor } from '../../conversation/kinds';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { agentOf, agentStatus, confirmedAgentSession } from '../../lib/machine';
import { paneHandle } from '../../state/panes';
import { useStore } from '../../state/store';
import { terms, useTerms } from '../../state/terms';
import { isLive, type TerminalRecord } from '../../term/protocol';
import { importSession } from '../chat/imports';

const encoder = new TextEncoder();
const DEFAULT_EXIT_TIMEOUT_MS = 5_000;

/** The active CLI agent and confirmed session that can be handed off from a
 * live terminal to a Chat pane; undefined if no supported agent is running or
 * its session is not unambiguously identified. */
export function activeChatTarget(record: TerminalRecord | undefined): { kind: string; session: string } | undefined {
  if (!record || !isLive(record)) return undefined;
  const confirmed = confirmedAgentSession(record);
  if (!confirmed) return undefined;
  if (!chatAdapter(confirmed.kind) || !isSessionIdFor(confirmed.kind, confirmed.session)) return undefined;
  return { kind: confirmed.kind, session: confirmed.session };
}

function sendExitSequence(m: string, terminal: string): boolean {
  const handle = paneHandle(m, terminal);
  if (!handle) return false;
  if (typeof handle.send === 'function') {
    // Ctrl+C to clear any partial prompt, followed by /exit + Enter (accepted
    // by Claude Code, Codex, Kimi, Grok, OpenCode) and Ctrl+D fallback.
    handle.send(encoder.encode('\x03'));
    window.setTimeout(() => {
      const h = paneHandle(m, terminal);
      if (!h) return;
      const rec = useTerms.getState().machines[m]?.terminals[terminal];
      if (!rec || !agentOf(rec)) return;
      if (typeof h.send === 'function') h.send(encoder.encode('/exit\r'));
      else h.type('/exit\r');
    }, 120);
  } else {
    handle.type('/exit\r');
  }
  return true;
}

function waitForAgentExit(m: string, terminal: string, timeoutMs: number): Promise<boolean> {
  const isExited = () => {
    const rec = useTerms.getState().machines[m]?.terminals[terminal];
    return !rec || !isLive(rec) || !agentOf(rec);
  };
  if (isExited()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      unsub();
      resolve(ok);
    };
    const unsub = useTerms.subscribe(() => {
      if (isExited()) finish(true);
    });
    const timer = window.setTimeout(() => finish(isExited()), timeoutMs);
  });
}

/** Switches an active CLI agent terminal to a Chat pane: confirms if a turn is
 * working/blocked, sends a graceful exit, waits for the CLI to detach, and
 * then opens the session in Chat. */
export async function switchActiveCliToChat(
  m: string,
  terminal: string,
  target: { kind: string; session: string },
  opts: { exitTimeoutMs?: number } = {},
): Promise<string | undefined> {
  const store = useStore.getState();
  if (store.viewOnly) return undefined;
  const rec = useTerms.getState().machines[m]?.terminals[terminal];
  const agentName = agentKind(target.kind)?.title ?? target.kind;
  const status = agentStatus(rec);

  if (rec && agentOf(rec)) {
    if (status === 'working' || status === 'blocked') {
      const ok = await confirmDialog({
        title: t('agents.switchToChat.confirmTitle', { agent: agentName }),
        message: t('agents.switchToChat.confirmMessage', { agent: agentName }),
        confirm: t('agents.switchToChat.confirmButton'),
      });
      if (!ok) return undefined;
    }
    sendExitSequence(m, terminal);
    const exited = await waitForAgentExit(m, terminal, opts.exitTimeoutMs ?? DEFAULT_EXIT_TIMEOUT_MS);
    if (!exited) {
      store.toast(t('agents.switchToChat.exitTimeout', { agent: agentName }), undefined, undefined, 'warning');
      return undefined;
    }
  }

  const cwd = terms.directory(m, terminal) ?? store.machines[m]?.info?.home ?? '';
  return importSession(m, { ...target, cwd }, terminal);
}
