// Actions on rows selected together (docs/features/53-mobile-pwa.md#selecting-rows):
// which of the rows each one applies to, how it is guarded, and running it
// on them. The Hub takes one chat or terminal per request, so each row is
// one call through the phone's operations, a few at a time (the kit's
// runBatch), a failure of one not stopping the others, and none tried once
// the session ended; what came of it is said once.
import { runBatch, type BatchResult } from '@workspace/ui/runBatch';
import { t } from '../i18n/index.ts';
import type { HubChatState, WorkspaceAgentItem, WorkspaceTerminalItem } from '../model/workspaces.ts';
import { HubOpError, type MobileOpsClient, type MobileWireReply } from '../ops/index.ts';

/** A row of a list whose rows are selected together: a chat or an agent in
 * a terminal, or a terminal. */
export type SelectedRow = WorkspaceAgentItem | WorkspaceTerminalItem;

export const isAgentRow = (r: SelectedRow): r is WorkspaceAgentItem => 'source' in r;

export interface ChatTarget {
  readonly machineId: string;
  readonly chatId: string;
  readonly title: string;
  /** Its agent is at work (starting, working, waiting on the user). */
  readonly running: boolean;
}

export interface SeenTarget {
  readonly machineId: string;
  readonly chatId: string;
  readonly seq: number;
}

export interface TerminalTarget {
  readonly machineId: string;
  readonly terminal: string;
  readonly title: string;
  /** An agent in it is at work (working, or waiting for an answer). */
  readonly atWork: boolean;
}

/** What each action applies to among the rows selected, in their order. */
export interface BatchTargets {
  /** Chats a turn of which finished unseen: marked seen. */
  readonly seen: readonly SeenTarget[];
  /** Chats in no pane: archived, with an Undo. */
  readonly archive: readonly ChatTarget[];
  /** Chats whose agent runs: the agent ended, the chat kept. */
  readonly stop: readonly ChatTarget[];
  /** Terminals, an agent CLI's among them: their programs ended. */
  readonly end: readonly TerminalTarget[];
}

export const chatRunning = (chat: HubChatState | undefined) =>
  chat?.state === 'starting' || chat?.state === 'working' || chat?.state === 'waiting';
export const agentAtWork = (status: unknown) => status === 'working' || status === 'blocked';

/** What each action applies to: archiving only where the list holds chats
 * in no pane (`archive`), as a row's sheet offers it. */
export function batchTargets(
  rows: readonly SelectedRow[],
  chats: Readonly<Record<string, Readonly<Record<string, HubChatState>>>>,
  { archive }: { readonly archive: boolean },
): BatchTargets {
  const seen: SeenTarget[] = [];
  const archived: ChatTarget[] = [];
  const stop: ChatTarget[] = [];
  const end: TerminalTarget[] = [];
  for (const r of rows) {
    if (!isAgentRow(r)) {
      end.push({ machineId: r.machineId, terminal: r.terminal, title: r.title, atWork: false });
      continue;
    }
    if (r.source === 'terminal') {
      if (r.terminal) {
        end.push({
          machineId: r.machineId,
          terminal: r.terminal,
          title: r.title,
          atWork: agentAtWork(r.status),
        });
      }
      continue;
    }
    if (!r.chatId) continue;
    const chat = chats[r.machineId]?.[r.chatId];
    const target: ChatTarget = { machineId: r.machineId, chatId: r.chatId, title: r.title, running: chatRunning(chat) };
    if (r.status === 'done' && r.seq !== undefined) seen.push({ machineId: r.machineId, chatId: r.chatId, seq: r.seq });
    if (archive && chat && !r.inPane) archived.push(target);
    if (chat && chat.state !== 'closed') stop.push(target);
  }
  return { seen, archive: archived, stop, end };
}

/** How an action on several rows is guarded (docs/features/52-ui-components.md#guards):
 * asked in a dialog when it ends agents at work, held when it ends running
 * programs (several agents, any terminal), else none. */
export type BatchGuard = 'none' | 'hold' | 'confirm';

export function stopGuard(targets: readonly ChatTarget[]): BatchGuard {
  if (targets.some((c) => c.running)) return 'confirm';
  return targets.length > 1 ? 'hold' : 'none';
}

export function endGuard(targets: readonly TerminalTarget[]): BatchGuard {
  return targets.some((x) => x.atWork) ? 'confirm' : 'hold';
}

/** How many names a confirmation lists before "and N more". */
const NAMED = 3;

/** The rows' titles as a confirmation names them. */
export function nameList(titles: readonly string[]): string {
  const quoted = titles.slice(0, NAMED).map((x) => `“${x}”`);
  const sep = t('select.listSep');
  return titles.length > NAMED ? t('select.more', { names: quoted.join(sep), count: titles.length - NAMED }) : quoted.join(sep);
}

/** Runs call on each item: an answer that refuses (`ok: false`) is a
 * failure; once the session ended nothing more is tried. */
export function runOnRows<T>(
  ops: MobileOpsClient,
  items: readonly T[],
  call: (item: T) => { readonly promise: Promise<MobileWireReply> },
): Promise<BatchResult<T>> {
  const id = ops.connectionId;
  const current = () => id !== null && id === ops.connectionId;
  return runBatch(
    items,
    async (item) => {
      if (!current()) throw new HubOpError('not_connected');
      const reply = await call(item).promise;
      if (!reply.ok) throw new HubOpError(reply.error ?? 'failed');
    },
    { concurrency: 3, stop: () => !current() },
  );
}

/** What came of an action on several rows: what was done (done, said of
 * the rows done), then what failed and the first failure's reason. */
export function outcomeText<T>(res: BatchResult<T>, done: (items: readonly T[]) => string, reason: (err: unknown) => string): string {
  const failed = res.failed.length + res.skipped.length;
  const parts: string[] = [];
  if (res.done.length) parts.push(done(res.done));
  if (failed) parts.push(t('select.failed', { count: failed, reason: reason(res.failed[0]?.error ?? 'not_connected') }));
  return parts.join(' · ');
}
