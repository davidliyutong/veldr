// Bidirectional Chat <-> Local CLI helper (CLI -> Chat side):
// Switches an actively running CLI coding agent session in a terminal into a
// native Chat pane by gracefully exiting the CLI first (so two processes never
// write the same session concurrently) and then importing the session via
// plugins/chat/imports.ts.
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
import { actions } from '../../actions';
import { screenShowsMenu } from '../../components/terminalPreview/screenMenu';
import { CurtainMode, useTerminalPreviewState } from '../../components/terminalPreview/state';
import { agentKind, chatAdapter, isSessionIdFor } from '../../conversation/kinds';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { agentOf, agentStatus, confirmedAgentSession } from '../../lib/machine';
import { paneHandle } from '../../state/panes';
import { useStore } from '../../state/store';
import { terms, useTerms } from '../../state/terms';
import { isLive, type TerminalRecord } from '../../term/protocol';
import { ChatImportService, resolveService, serviceRegistry } from '../platform';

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
  if (!chatAdapter(confirmed.kind) || !isSessionIdFor(confirmed.kind, confirmed.session)) return undefined;
  return { kind: confirmed.kind, session: confirmed.session };
}

const recordOf = (m: string, terminal: string) => useTerms.getState().machines[m]?.terminals[terminal];

const foregroundPid = (r: TerminalRecord | undefined): number | undefined => {
  const pid = (r?.foreground as { pid?: unknown } | null | undefined)?.pid;
  return typeof pid === 'number' ? pid : undefined;
};

/** Resolves true once pred holds for the page's terminals, false when ms
 * pass first. */
function until(pred: () => boolean, ms: number): Promise<boolean> {
  if (pred()) return Promise.resolve(true);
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
      if (pred()) finish(true);
    });
    const timer = window.setTimeout(() => finish(pred()), ms);
  });
}

const pause = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

/** Makes the agent in terminal of machine m exit (the module's header):
 * resolves to the failure, undefined once the machine reports it gone. */
export async function exitAgent(
  m: string,
  terminal: string,
  o: { interruptMs?: number; exitMs?: number; gapMs?: number } = {},
): Promise<ExitFailure | undefined> {
  const gone = () => {
    const r = recordOf(m, terminal);
    return !r || !isLive(r) || !agentOf(r);
  };
  if (gone()) return undefined;
  const pid = foregroundPid(recordOf(m, terminal));
  /** The agent still holds the terminal's foreground: keys reach it. */
  const holds = () => !gone() && (pid === undefined || foregroundPid(recordOf(m, terminal)) === pid);
  const press = (text: string): boolean => {
    const h = paneHandle(m, terminal);
    if (!h) return false;
    if (typeof h.send === 'function') h.send(encoder.encode(text));
    else h.type(text);
    return true;
  };
  const gap = o.gapMs ?? KEY_GAP_MS;
  const waitGone = async (ms: number): Promise<ExitFailure | undefined> => ((await until(gone, ms)) ? undefined : 'timeout');

  if (!paneHandle(m, terminal)) return 'no_terminal';
  const busy = () => {
    const s = agentStatus(recordOf(m, terminal));
    return s === 'working' || s === 'blocked';
  };
  if (busy()) {
    press('\x03');
    const settled = await until(() => gone() || !busy(), o.interruptMs ?? INTERRUPT_WAIT_MS);
    if (gone()) return undefined;
    if (!settled) return 'still_working';
  }
  const exitMs = o.exitMs ?? EXIT_WAIT_MS;
  const menu = () => screenShowsMenu(paneHandle(m, terminal)?.screenText() ?? '');
  if (!holds()) return waitGone(exitMs);
  press('\x03');
  await pause(Math.min(gap, CLEAR_GAP_MS));
  if (gone()) return undefined;
  if (!holds()) return waitGone(exitMs);
  if (!paneHandle(m, terminal)) return 'no_terminal';
  if (menu()) return 'menu';
  press(EXIT_COMMAND);
  await pause(gap);
  if (gone()) return undefined;
  if (!holds()) return waitGone(exitMs);
  if (menu()) return 'menu';
  press('\r');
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
      return t('agents.switchToChat.exitTimeout', { agent, command: EXIT_COMMAND, seconds: Math.round(exitMs / 1000) });
  }
}

/** Switches an active CLI agent terminal to a Chat pane: confirms if a turn is
 * working/blocked, makes the agent exit (exitAgent), and then opens the
 * session in Chat; a failure is said in a toast that shows the terminal. */
export async function switchActiveCliToChat(
  m: string,
  terminal: string,
  target: { kind: string; session: string },
  opts: { exitTimeoutMs?: number; interruptMs?: number; gapMs?: number } = {},
): Promise<string | undefined> {
  const store = useStore.getState();
  if (store.viewOnly) return undefined;
  const rec = recordOf(m, terminal);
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
    const exitMs = opts.exitTimeoutMs ?? EXIT_WAIT_MS;
    const failed = await exitAgent(m, terminal, { exitMs, interruptMs: opts.interruptMs, gapMs: opts.gapMs });
    if (failed) {
      store.toast(
        exitFailureText(failed, agentName, exitMs),
        {
          label: t('agents.switchToChat.showTerminal'),
          run: () => {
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

  const cwd = terms.directory(m, terminal) ?? store.machines[m]?.info?.home ?? '';
  const chatImport = serviceRegistry.get(ChatImportService) ?? (await resolveService(ChatImportService));
  return chatImport?.importSession(m, { ...target, cwd }, terminal);
}
