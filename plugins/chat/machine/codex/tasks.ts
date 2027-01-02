// Background terminal polling, Chat.tasks publication, and task termination
// for a Codex app-server session.
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { ChatProtoError, Code } from '../../../../backend/shared/proto/chatproto/index.ts';
import type { Sink } from '../adapter.ts';
import type { ReadonlySessionLifecycle } from '../session-lifecycle.ts';
import type { ClientRequests, ThreadBackgroundTerminal } from './appserver.gen.ts';
import { MAX_TITLE, cutText, isObj, shellScript, strOf } from './mapping.ts';
import { RpcError } from './rpc.ts';
import { type CodexTiming, callError, errEnded, perr, type AppServer, type Child } from './protocol.ts';

/** Narrow session surface needed for background task tracking and termination. */
export interface TasksHost {
  readonly timing: CodexTiming;
  readonly session: ReadonlySessionLifecycle;
  readonly thread: string;
  readonly srv: AppServer | null;
  readonly signal: AbortSignal;
  readonly children: ReadonlyMap<string, Child>;
  readonly sink: Sink;
}

type BgPollState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'scheduled'; readonly timer: ReturnType<typeof setTimeout> }
  | { readonly kind: 'syncing'; readonly rerun: boolean };

const IDLE_POLL: Extract<BgPollState, { kind: 'idle' }> = { kind: 'idle' };

/** Tracks live Codex background terminals, publishes combined shell and
 * subagent tasks to Chat.tasks, and handles stopTask requests. */
export class BackgroundTasks {
  private readonly host: TasksHost;
  private readonly bgTerminals = new Map<string, ThreadBackgroundTerminal>();
  private hasProcessIds = false;
  private poll: BgPollState = IDLE_POLL;
  private lastTasksJson = '';

  constructor(host: TasksHost) {
    this.host = host;
  }

  /** Notes that the session observed a command with a background processId
   * and triggers a sync. */
  noteProcessIds(): void {
    this.hasProcessIds = true;
    void this.syncBackgroundTerminals();
  }

  /** Syncs background terminals when any are currently tracked. */
  syncIfActive(): void {
    if (this.bgTerminals.size > 0) void this.syncBackgroundTerminals();
  }

  /** Syncs background terminals at a turn's end if any processIds were seen. */
  syncAfterTurn(): void {
    if (this.hasProcessIds || this.bgTerminals.size > 0) void this.syncBackgroundTerminals();
  }

  /** Clears background terminal state after a rewind and updates Chat.tasks. */
  clearForRewind(): void {
    this.bgTerminals.clear();
    this.publishTasks();
  }

  /** Resets background terminal tracking across an app-server restart. */
  resetForRestart(): void {
    this.bgTerminals.clear();
    this.hasProcessIds = false;
    this.clearScheduledPoll();
    this.publishTasks();
  }

  /** Stops polling and removes published tasks when the session finishes. */
  finish(): void {
    this.clearScheduledPoll();
    this.bgTerminals.clear();
    if (this.lastTasksJson !== '') {
      this.lastTasksJson = '';
      this.host.sink.update((c) => {
        delete c.tasks;
      });
    }
  }

  private clearScheduledPoll(): void {
    if (this.poll.kind !== 'scheduled') return;
    clearTimeout(this.poll.timer);
    this.poll = IDLE_POLL;
  }

  /** Queries thread/backgroundTerminals/list (coalescing concurrent calls)
   * and updates Chat.tasks. Best-effort: older app-servers or recordings
   * without this RPC are ignored quietly. */
  async syncBackgroundTerminals(): Promise<void> {
    if (!this.host.session.isLive || this.host.thread === '' || !this.host.srv) return;
    if (this.poll.kind === 'syncing') {
      this.poll = { kind: 'syncing', rerun: true };
      return;
    }
    this.clearScheduledPoll();
    this.poll = { kind: 'syncing', rerun: false };
    try {
      const c = this.host.srv;
      if (!c || this.host.session.isStopping) return;
      const found = new Map<string, ThreadBackgroundTerminal>();
      let cursor = '';
      const signal = AbortSignal.any([this.host.signal, AbortSignal.timeout(5000)]);
      for (let page = 0; page < 10; page++) {
        const res = await c.conn.call(
          'thread/backgroundTerminals/list',
          { threadId: this.host.thread, limit: 100, ...(cursor ? { cursor } : {}) },
          signal,
        );
        for (const t of Array.isArray(res?.data) ? res.data : []) {
          if (isObj(t) && typeof t.processId === 'string' && t.processId !== '') found.set(t.processId, t);
        }
        if (!res?.nextCursor) break;
        cursor = res.nextCursor;
      }
      if (!this.host.session.isLive || this.host.srv !== c) return;
      this.bgTerminals.clear();
      for (const [k, v] of found) this.bgTerminals.set(k, v);
      this.publishTasks();
    } catch {
      // Best-effort: app-servers without backgroundTerminals/list or closed connections.
    } finally {
      const again = this.poll.kind === 'syncing' && this.poll.rerun;
      this.poll = IDLE_POLL;
      if (this.host.session.isLive) {
        if (again) void this.syncBackgroundTerminals();
        else if (this.bgTerminals.size > 0) {
          // A shell can exit between notifications, including after the turn ends.
          const timer = setTimeout(() => void this.syncBackgroundTerminals(), this.host.timing.backgroundPollMs).unref();
          this.poll = { kind: 'scheduled', timer };
        }
      }
    }
  }

  /** Publishes the current live set of background terminals and running
   * subagents to Chat.tasks when it changed. */
  publishTasks(): void {
    if (this.host.session.isStopping) return;
    const tasks: chat.BackgroundTask[] = [];
    for (const term of this.bgTerminals.values()) {
      const cmd = cutText(shellScript(term.command, null) || strOf(term.command), MAX_TITLE);
      tasks.push({
        id: term.processId,
        kind: chat.TaskKind.Shell,
        status: chat.TaskStatus.Running,
        description: cmd || term.processId,
        ...(cmd ? { command: cmd } : {}),
        ...(strOf(term.itemId) ? { toolCallId: term.itemId } : {}),
        ...(typeof term.osPid === 'number' && term.osPid > 0 ? { pid: term.osPid } : {}),
        backgrounded: true,
        stoppable: true,
      });
    }
    for (const [threadId, ch] of this.host.children) {
      if (!ch.running) continue;
      const desc = cutText(ch.agentPath || 'subagent', MAX_TITLE);
      tasks.push({
        id: threadId,
        kind: chat.TaskKind.Subagent,
        status: chat.TaskStatus.Running,
        description: desc,
        agentType: desc,
        toolCallId: ch.call,
        backgrounded: true,
        stoppable: ch.turnId !== '',
        ...(ch.startedAt ? { startedAt: ch.startedAt } : {}),
      });
    }
    const json = tasks.length > 0 ? JSON.stringify(tasks) : '';
    if (json === this.lastTasksJson) return;
    this.lastTasksJson = json;
    if (tasks.length > 0) this.host.sink.update((c) => void (c.tasks = tasks));
    else
      this.host.sink.update((c) => {
        delete c.tasks;
      });
  }

  /** Terminates a running background terminal (by processId) or interrupts a
   * running subagent thread (by agentThreadId). */
  async stopTask(taskId: string, signal: AbortSignal): Promise<void> {
    if (this.host.session.isStopping) throw errEnded();
    if (!taskId) throw perr(Code.BadRequest, 'codex: empty task id');
    const c = this.host.srv!;
    if (this.bgTerminals.has(taskId)) {
      let res: ClientRequests['thread/backgroundTerminals/terminate']['result'];
      try {
        res = await c.conn.call('thread/backgroundTerminals/terminate', { threadId: this.host.thread, processId: taskId }, signal);
      } catch (e) {
        throw new ChatProtoError(callError(e));
      }
      if (!res?.terminated) {
        void this.syncBackgroundTerminals();
        throw perr(Code.NotFound, 'no such background terminal');
      }
      this.bgTerminals.delete(taskId);
      this.publishTasks();
      void this.syncBackgroundTerminals();
      return;
    }
    const ch = this.host.children.get(taskId);
    if (ch) {
      if (!ch.running) throw perr(Code.NotFound, 'subagent is no longer running');
      if (!ch.turnId) throw perr(Code.Busy, 'subagent turn is not ready to interrupt');
      try {
        await c.conn.call('turn/interrupt', { threadId: taskId, turnId: ch.turnId }, signal);
      } catch (e) {
        throw new ChatProtoError(callError(e));
      }
      return;
    }
    if (this.hasProcessIds) {
      try {
        const res = await c.conn.call('thread/backgroundTerminals/terminate', { threadId: this.host.thread, processId: taskId }, signal);
        if (res?.terminated) {
          void this.syncBackgroundTerminals();
          return;
        }
      } catch (e) {
        if (!(e instanceof RpcError)) throw new ChatProtoError(callError(e));
      }
    }
    throw perr(Code.NotFound, 'no such running task');
  }
}
