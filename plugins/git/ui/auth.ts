// @state git-auth-prompt | Active interactive Git SSH prompt queue for this Git activation | plugin deactivation, access change or machine loss | resolve one prompt at a time and cancel superseded or detached remote ops | abort in-flight requests, cancel remote ops on hub and clear prompt queue | Interactive remote Git operation
// @state-input plugin-activation | Deactivating Git cancels active remote prompts and operations
// @state-input window-access | Access changes cancel active remote prompts and operations
// @state-input machine-list | Removing or replacing a machine cancels only its active remote prompts and operations
import { create } from 'zustand';
import { subscribeAccessChanges } from '@host/access';
import type { PluginContext } from '@host/services';
import { useStore } from '@host/windowState';
import { gitApi, GitError } from './api';
import { isRemoteAction, requiresRemoteName, type RemoteAction, type RemotePrompt, type RemoteReply } from '../shared/contract.ts';

export interface GitAuthEntry {
  readonly key: string;
  readonly m: string;
  readonly root: string;
  readonly action: RemoteAction;
  readonly op: string;
  readonly prompt: RemotePrompt;
  readonly sending: boolean;
}

interface ActiveRemoteRun {
  readonly key: string;
  readonly m: string;
  readonly ac: AbortController;
  op?: string;
}

/** Whether a user-initiated Git action talks to a remote and should use the
 * interactive SSH askpass route. Background `autoFetch.ts` intentionally bypasses
 * this helper and calls `gitApi.run` directly. */
export function isRemoteGitAction(action: string, params: Record<string, unknown>): action is RemoteAction {
  return isRemoteAction(action) && (!requiresRemoteName(action) || (typeof params.remote === 'string' && params.remote.length > 0));
}

export const useGitAuth = create<{ queue: GitAuthEntry[] }>(() => ({ queue: [] }));

let nextRunId = 0;
const activeRuns = new Map<string, ActiveRemoteRun>();

function upsertEntry(entry: GitAuthEntry) {
  useGitAuth.setState((s) => {
    const idx = s.queue.findIndex((e) => e.key === entry.key);
    if (idx < 0) return { queue: [...s.queue, entry] };
    const next = [...s.queue];
    next[idx] = entry;
    return { queue: next };
  });
}

function removeEntry(key: string) {
  useGitAuth.setState((s) => {
    if (!s.queue.some((e) => e.key === key)) return s;
    return { queue: s.queue.filter((e) => e.key !== key) };
  });
}

function cancelRun(run: ActiveRemoteRun, reason = new GitError('cancelled', 'cancelled')) {
  if (run.ac.signal.aborted) return;
  run.ac.abort(reason);
  if (run.op) void gitApi.cancelRemote(run.m, run.op);
  removeEntry(run.key);
}

function cancelAllRuns(machine?: string) {
  for (const run of [...activeRuns.values()]) {
    if (machine === undefined || run.m === machine) cancelRun(run);
  }
}

function reply(entry: GitAuthEntry, body: RemoteReply) {
  const run = activeRuns.get(entry.key);
  if (!run || entry.sending || useGitAuth.getState().queue[0] !== entry) return;
  upsertEntry({ ...entry, sending: true });
  void gitApi.remoteReply(entry.m, body, run.ac.signal).catch((e) => {
    // A prompt can expire in transit. The run stream owns its successor and outcome.
    if (e instanceof GitError && e.code === 'op_gone') return;
    if (useGitAuth.getState().queue.some((x) => x.key === entry.key && x.prompt.id === entry.prompt.id)) cancelRun(run, e);
  });
}

export function submitGitAuth(entry: GitAuthEntry, value: string): void {
  if (entry.prompt.kind !== 'hostkey') reply(entry, { op: entry.op, id: entry.prompt.id, value });
}

export function acceptGitHostKey(entry: GitAuthEntry): void {
  const { id, kind, fingerprint } = entry.prompt;
  if (kind === 'hostkey' && fingerprint) reply(entry, { op: entry.op, id, acceptHostKey: fingerprint });
}

export function skipGitAuth(entry: GitAuthEntry): void {
  reply(entry, { op: entry.op, id: entry.prompt.id, decline: true });
}

/** Cancels the currently shown remote Git operation and closes its prompt. */
export function cancelGitAuth(entry: GitAuthEntry): void {
  if (useGitAuth.getState().queue[0] !== entry) return;
  const run = activeRuns.get(entry.key);
  if (run) cancelRun(run);
}

/** Runs a user-initiated remote Git operation through `/api/m/:id/p/git/remote`,
 * opening `GitAuthDialog` only if the machine's SSH emits a prompt. */
export async function runRemoteWithAuth(
  m: string,
  root: string,
  action: RemoteAction,
  params: Record<string, unknown> = {},
): Promise<{ output?: string }> {
  const key = `git-remote-${++nextRunId}`;
  const ac = new AbortController();
  const run: ActiveRemoteRun = { key, m, ac };
  activeRuns.set(key, run);
  try {
    const result = await gitApi.remoteRun(m, { ...params, action, repo: root }, ac.signal, ({ op, prompt }) => {
      run.op = op;
      if (prompt) upsertEntry({ key, m, root, action, op, prompt, sending: false });
      else removeEntry(key);
    });
    if (!result.ok) throw new GitError(result.code, result.message ?? result.code, result.detail);
    return result.output ? { output: result.output } : {};
  } catch (e) {
    if (ac.signal.aborted) throw ac.signal.reason;
    throw e;
  } finally {
    activeRuns.delete(key);
    removeEntry(key);
  }
}

/** Binds prompt cleanup to Git plugin deactivation, access changes, hub disconnect and machine loss/replacement. */
export function bindGitAuth(ctx: PluginContext): void {
  ctx.onDeactivate(() => cancelAllRuns());
  ctx.onDeactivate(subscribeAccessChanges(() => cancelAllRuns()));
  ctx.onDeactivate(
    useStore.subscribe((st, prev) => {
      if (prev.connected && !st.connected) {
        cancelAllRuns();
        return;
      }
      if (st.machines === prev.machines) return;
      for (const id of Object.keys(prev.machines)) {
        const prevM = prev.machines[id]!;
        const next = st.machines[id];
        if (
          !next ||
          next.status !== 'ready' ||
          next.target !== prevM.target ||
          next.kind !== prevM.kind ||
          next.info?.hostname !== prevM.info?.hostname ||
          next.info?.run_dir !== prevM.info?.run_dir ||
          next.info?.data_dir !== prevM.info?.data_dir ||
          next.info?.user !== prevM.info?.user
        ) {
          cancelAllRuns(id);
        }
      }
    }),
  );
}

/** Cancels active prompts and clears store state (tests). */
export function resetGitAuth(): void {
  cancelAllRuns();
  useGitAuth.setState({ queue: [] });
}
