import { commandWindow } from '@workspace/ui/window';
// @state cli-to-chat | Window, machine, terminal, program and confirmed session | connection change, new foreground, remount or provider retirement | request a fresh transfer | release the claim without retrying keystrokes | Terminal detection and chat import service
// @state-input write-context | A reconnect invalidates pending transfers
// @state-input terminal-layout | Connection replacement retires pending confirmations and delayed input
// @state-input pane-registration | A replacement cannot receive pending exit keys
// @state-input plugin-activation | Losing the chat import service stops this transfer
// Bidirectional Chat <-> Local CLI helper (CLI -> Chat side):
// Switches an actively running CLI coding agent session in a terminal into a
// native Chat pane by gracefully exiting the CLI first (so two processes never
// write the same session concurrently) and then importing the session via
// plugins/chat/ui/imports.ts.
//
// How the agent is asked to exit (exitAgent): a running turn or an open
// question is interrupted with Ctrl+C first, and the switch goes on once
// the machine no longer reports the agent working or blocked. Then Ctrl+C
// clears what the agent's prompt holds (and closes a list Codex shows),
// and the agent's own exit command (/exit: Claude Code, Codex, Antigravity,
// Kimi Code and Grok take it) is typed, and its Enter sent apart, after
// KEY_GAP_MS: an Enter in the same write as the text, or close behind it,
// is a new line of the prompt to these programs (Codex's paste-burst
// detection, Claude Code reading one chunk as pasted text), not a submit,
// which is why the command and Enter of one write never made Codex exit.
// Nothing is typed into a screen that ends in a selection list or dialog
// (screenMenu.ts: Enter there picks its selected option), nor once the
// terminal's foreground program is no longer the agent's (keys would reach
// the shell). The session goes to a chat only once the machine reports the
// agent gone; each step that fails says which and why.
import { captureWrite, writeClaims } from '@host/writeContext';
import { findLeaf, isTerminalLeaf } from '@host/layout';
import { onHubActivation } from '@host/registry';
import { captureServiceTarget } from '@host/actionContext';
import { actions } from '@host/workspace';
import { screenShowsMenu } from '@workspace/session-views/terminalPreview/screenMenu';
import { CurtainMode, useTerminalPreviewState } from '@workspace/session-views/terminalPreview/state';
import { agentKind, sharesTerminalSessions, isSessionIdFor } from '@workspace/client-core/agents';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { agentOf, agentStatus, confirmedAgentSession } from '@host/machine';
import { capturePane, type PaneHandle } from '@workspace/terminal/panes';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import { isLive, type TerminalRecord } from '@workspace/terminal/protocol';
import { ChatImportService } from '@host/services';

const encoder = new TextEncoder();

/** The command every kind with a chat exits on. */
export const EXIT_COMMAND = '/exit';
/** The pause after Ctrl+C clears the prompt, and between the exit command
 * and its Enter. */
export const CLEAR_GAP_MS = 200;
export const KEY_GAP_MS = 300;
/** How long an interrupted turn has to stop, and the agent to exit after
 * its command. */
export const INTERRUPT_WAIT_MS = 4_000;
export const EXIT_WAIT_MS = 12_000;

/** Why the agent was not made to exit: its terminal is not on the page,
 * its turn went on after Ctrl+C, its screen ends in a list or dialog, or it
 * was still there EXIT_WAIT_MS after its exit command. */
export type ExitFailure = 'no_terminal' | 'still_working' | 'menu' | 'timeout';

/** The active CLI agent and confirmed session that can be handed off from a
 * live terminal to a Chat pane; undefined if no supported agent is running or
 * its session is not unambiguously identified. */
export function activeChatTarget(record: TerminalRecord | undefined): { kind: string; session: string } | undefined {
  if (!record || !isLive(record)) return undefined;
  const confirmed = confirmedAgentSession(record);
  if (!confirmed) return undefined;
  if (!sharesTerminalSessions(confirmed.kind) || !isSessionIdFor(confirmed.kind, confirmed.session)) return undefined;
  return { kind: confirmed.kind, session: confirmed.session };
}

const recordOf = (m: string, terminal: string) =>
  terms.isSubscribed(m) ? terms.terminal(m, terminal) : useTerms.getState().machines[m]?.terminals[terminal];

const foregroundPid = (r: TerminalRecord | undefined): number | undefined => {
  const pid = (r?.foreground as { pid?: unknown } | null | undefined)?.pid;
  return typeof pid === 'number' ? pid : undefined;
};

/** Resolves true once pred holds for the page's terminals, false when ms
 * pass first or signal aborts. */
function until(pred: () => boolean, ms: number, signal?: AbortSignal): Promise<boolean> {
  if (pred()) return Promise.resolve(true);
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      commandWindow().clearTimeout(timer);
      unsub();
      signal?.removeEventListener('abort', onAbort);
      resolve(ok);
    };
    const onAbort = () => finish(false);
    const unsub = useTerms.subscribe(() => {
      if (pred()) finish(true);
    });
    signal?.addEventListener('abort', onAbort, { once: true });
    const timer = commandWindow().setTimeout(() => finish(pred()), ms);
  });
}

function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      commandWindow().clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    signal?.addEventListener('abort', finish, { once: true });
    const timer = commandWindow().setTimeout(finish, ms);
  });
}

/** Makes the agent in terminal of machine m exit (the module's header):
 * resolves to the failure, undefined once the machine reports it gone. */
async function exitAgent(
  m: string,
  terminal: string,
  pid: number | undefined,
  pane: () => PaneHandle | undefined,
  o: { interruptMs?: number; exitMs?: number; gapMs?: number; signal?: AbortSignal },
): Promise<ExitFailure | undefined> {
  const { signal } = o;
  const gone = () => {
    const r = recordOf(m, terminal);
    return !r || !isLive(r) || !agentOf(r);
  };
  if (gone() || signal?.aborted) return undefined;
  /** The agent still holds the terminal's foreground: keys reach it. */
  const holds = () => !gone() && (pid === undefined || foregroundPid(recordOf(m, terminal)) === pid);
  const press = (text: string): boolean => {
    const h = pane();
    if (!h || h.canSend?.() === false) return false;
    if (typeof h.send === 'function') h.send(encoder.encode(text));
    else h.type(text);
    return true;
  };
  const gap = o.gapMs ?? KEY_GAP_MS;
  const waitGone = async (ms: number): Promise<ExitFailure | undefined> => {
    const ok = await until(gone, ms, signal);
    return ok || signal?.aborted ? undefined : 'timeout';
  };

  if (!pane()) return 'no_terminal';
  const busy = () => {
    const s = agentStatus(recordOf(m, terminal));
    return s === 'working' || s === 'blocked';
  };
  if (!holds()) return waitGone(o.exitMs ?? EXIT_WAIT_MS);
  if (busy()) {
    if (!press('\x03')) return 'no_terminal';
    const settled = await until(() => gone() || !busy(), o.interruptMs ?? INTERRUPT_WAIT_MS, signal);
    if (gone() || signal?.aborted) return undefined;
    if (!settled) return 'still_working';
  }
  const exitMs = o.exitMs ?? EXIT_WAIT_MS;
  const menu = () => screenShowsMenu(pane()?.screenText() ?? '');
  if (!holds()) return waitGone(exitMs);
  if (!press('\x03')) return 'no_terminal';
  await pause(Math.min(gap, CLEAR_GAP_MS), signal);
  if (gone() || signal?.aborted) return undefined;
  if (!holds()) return waitGone(exitMs);
  if (!pane()) return 'no_terminal';
  if (menu()) return 'menu';
  if (!press(EXIT_COMMAND)) return 'no_terminal';
  await pause(gap, signal);
  if (gone() || signal?.aborted) return undefined;
  if (!holds()) return waitGone(exitMs);
  if (menu()) return 'menu';
  if (!press('\r')) return 'no_terminal';
  return waitGone(exitMs);
}

/** The text of an exit's failure, for the agent's name. */
function exitFailureText(why: ExitFailure, agent: string, exitMs: number): string {
  switch (why) {
    case 'no_terminal':
      return t('agents.switchToChat.noTerminal', { agent });
    case 'still_working':
      return t('agents.switchToChat.stillWorking', { agent });
    case 'menu':
      return t('agents.switchToChat.menu', { agent });
    case 'timeout':
      return t('agents.switchToChat.exitTimeout', {
        agent,
        command: EXIT_COMMAND,
        seconds: Math.round(exitMs / 1000),
      });
  }
}

const claimTransfer = writeClaims<string>();
type Target = { kind: string; session: string };
type Timing = { exitTimeoutMs?: number; interruptMs?: number; gapMs?: number };

export function switchActiveCliToChat(m: string, terminal: string, target: Target, opts: Timing = {}) {
  return transfer(m, terminal, target, true, opts);
}

export function continueInChat(m: string, terminal: string, target: Target) {
  return transfer(m, terminal, target, false, {});
}

// The header and preview can start the same operation. Resolve the receiving
// plugin before interrupting the CLI and retire the attempt on provider loss.
async function transfer(m: string, terminal: string, target: Target, live: boolean, opts: Timing): Promise<string | undefined> {
  const receiver = captureServiceTarget(m, 'agents', ChatImportService);
  if (!receiver) return;
  const canWrite = captureWrite(m);
  const permitted = () => canWrite() && receiver.current();
  const claim = claimTransfer(JSON.stringify([m, terminal]), permitted);
  if (!claim) return;
  const model = terms;
  const sameProgram = model.guardProgram(m, terminal);
  const pane = capturePane(m, terminal);
  const pid = foregroundPid(recordOf(m, terminal));
  const hadPane = !!pane();
  const store = useStore.getState();
  const matches = () => {
    if (!live) {
      const layout = model.layout(m);
      const leaf = layout && findLeaf(layout, terminal);
      return (
        !!leaf && isTerminalLeaf(leaf) && leaf.agent === target.kind && leaf.session === target.session && !agentOf(recordOf(m, terminal))
      );
    }
    const running = activeChatTarget(recordOf(m, terminal));
    return running?.kind === target.kind && running.session === target.session;
  };
  // A different session can briefly occupy the same terminal while the
  // confirmation is open. Sampling only after the await would miss it.
  let retired = false;
  let departed = false;
  const retire = new AbortController();
  const checkRetired = () => {
    if (retired || !claim.current() || terms !== model || !sameProgram()) {
      retired = true;
      retire.abort();
    }
  };
  const observe = () => {
    if (!retired) {
      const record = recordOf(m, terminal);
      if (!sameProgram()) retired = true;
      else if (live && !agentOf(record)) departed = true;
      else if (departed || !matches()) retired = true;
    }
    checkRetired();
  };
  const stopTerms = useTerms.subscribe(observe);
  const stopStore = useStore.subscribe(checkRetired);
  const stopChat = onHubActivation(ChatImportService.pluginId, checkRetired);
  const stopAgents = onHubActivation('agents', checkRetired);
  try {
    if (!matches() || !sameProgram()) return;
    const chatImport = receiver.peek() ?? (await receiver.resolve(retire.signal));
    if (!chatImport) return;
    const current = () => !retired && claim.current() && terms === model && (!live || !hadPane || !!pane()) && sameProgram();
    const rec = recordOf(m, terminal);
    if (!current() || !matches()) return;
    const cwd = terms.directory(m, terminal) ?? store.machines[m]?.info?.home ?? '';
    if (live) {
      const agentName = agentKind(target.kind)?.title ?? target.kind;
      const status = agentStatus(rec);
      if (status === 'working' || status === 'blocked') {
        const confirmAc = new AbortController();
        const abortConfirm = () => confirmAc.abort();
        retire.signal.addEventListener('abort', abortConfirm, { once: true });
        const stopConfirmWatch = useTerms.subscribe(() => {
          if (!current() || !matches()) confirmAc.abort();
        });
        let ok: boolean;
        try {
          if (!current() || !matches()) confirmAc.abort();
          ok = await confirmDialog(
            {
              title: t('agents.switchToChat.confirmTitle', { agent: agentName }),
              message: t('agents.switchToChat.confirmMessage', {
                agent: agentName,
              }),
              confirm: t('agents.switchToChat.confirmButton'),
            },
            confirmAc.signal,
          );
        } finally {
          retire.signal.removeEventListener('abort', abortConfirm);
          stopConfirmWatch();
        }
        if (!ok || !current() || !matches()) return;
      }
      const exitMs = opts.exitTimeoutMs ?? EXIT_WAIT_MS;
      const failed = await exitAgent(m, terminal, pid, () => (current() && matches() ? pane() : undefined), {
        exitMs,
        interruptMs: opts.interruptMs,
        gapMs: opts.gapMs,
        signal: retire.signal,
      });
      if (!current() || (agentOf(recordOf(m, terminal)) && !matches())) return;
      if (failed) {
        store.toast(
          exitFailureText(failed, agentName, exitMs),
          {
            label: t('agents.switchToChat.showTerminal'),
            run: () => {
              if (!permitted() || !sameProgram()) return;
              useTerminalPreviewState.getState().setMode(m, terminal, CurtainMode.Cli);
              actions.focusPane(m, terminal);
            },
          },
          undefined,
          'warning',
        );
        return undefined;
      }
    }

    if (!current() || agentOf(recordOf(m, terminal))) return;
    return await chatImport.importSession(m, { ...target, cwd }, terminal);
  } finally {
    stopTerms();
    stopStore();
    stopChat();
    stopAgents();
    claim.release();
  }
}
