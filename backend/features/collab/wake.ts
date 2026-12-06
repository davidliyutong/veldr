// Automatic wake controller for inter-agent messages (PLAN.md §9.4):
//   - per-recipient opt-in toggle (wakeEnabled defaults OFF)
//   - delivery ID deduplication
//   - low-perm -> high-perm suppression (mailbox only, no wake)
//   - max 3 automatic wakes per collaboration chain
//   - max 1 queued auto-turn per agent at a time
//   - immediate cancellation when workspace Collaboration MCP is disabled
import { isPrivilegeEscalation } from './policy.ts';
import type { CollabStore } from './store.ts';
import { MAX_CHAIN_WAKES, MAX_QUEUED_TURNS_PER_AGENT, type CollabSession, type MailboxMessage, type WakeRecord } from './types.ts';

export type WakeOutcomeStatus =
  | 'queued'
  | 'deduplicated'
  | 'opt_in_disabled'
  | 'workspace_disabled'
  | 'privilege_escalation'
  | 'chain_limit_reached'
  | 'agent_queue_full';

/** The prompt a wake gives the recipient's chat: the message, with who
 * sent it in which chain, so that the agent can reply. */
export function wakePrompt(m: Pick<MailboxMessage, 'id' | 'fromSessionId' | 'chainId' | 'subject' | 'body'>): string {
  return `[collab message ${m.id} from ${m.fromSessionId} (chain ${m.chainId})]${m.subject ? ` ${m.subject}:` : ''}\n${m.body}`;
}

export interface WakeOutcome {
  woken: boolean;
  status: WakeOutcomeStatus;
  wakeId?: string;
}

export interface QueuedWakeTask {
  wake: WakeRecord;
  target: CollabSession;
  message: MailboxMessage;
  controller: AbortController;
}

export interface WakeControllerOptions {
  store: CollabStore;
  isWorkspaceMcpEnabled: (nodeId: string, workspaceId: string) => boolean;
  /** Runs the wake auto-turn on the target agent. If omitted, queued tasks
   * stay queued until drained or dispatched explicitly (useful for tests). */
  dispatch?: (task: QueuedWakeTask) => Promise<void>;
  onWakeEvent?: (ev: { kind: string; wakeId?: string; targetSessionId: string; workspaceKey: string; status: string }) => void;
}

export class WakeController {
  private readonly store: CollabStore;
  private readonly isWorkspaceMcpEnabled: (nodeId: string, workspaceId: string) => boolean;
  private readonly dispatch?: (task: QueuedWakeTask) => Promise<void>;
  private readonly onWakeEvent?: WakeControllerOptions['onWakeEvent'];
  /** At most MAX_QUEUED_TURNS_PER_AGENT queued task per target session. */
  private readonly queuedBySession = new Map<string, QueuedWakeTask>();
  /** Currently executing auto-turn per session (so new wakes wait in the 1-slot queue). */
  private readonly runningBySession = new Map<string, QueuedWakeTask>();

  constructor(opts: WakeControllerOptions) {
    this.store = opts.store;
    this.isWorkspaceMcpEnabled = opts.isWorkspaceMcpEnabled;
    this.dispatch = opts.dispatch;
    this.onWakeEvent = opts.onWakeEvent;
  }

  /** Evaluates all §9.4 wake rules for a delivered message and enqueues an
   * automatic wake turn if permitted. */
  considerWake(input: { sender: CollabSession; receiver: CollabSession; message: MailboxMessage; deliveryId: string }): WakeOutcome {
    const { sender, receiver, message, deliveryId } = input;

    // 1. Both sender and receiver workspaces must have Collaboration MCP enabled.
    if (
      !this.isWorkspaceMcpEnabled(sender.nodeId, sender.workspaceId) ||
      !this.isWorkspaceMcpEnabled(receiver.nodeId, receiver.workspaceId)
    ) {
      return { woken: false, status: 'workspace_disabled' };
    }

    // 2. Low-permission -> high-permission messages NEVER wake the recipient (§9.2).
    if (isPrivilegeEscalation(sender.effectivePermissions, receiver.effectivePermissions)) {
      this.onWakeEvent?.({
        kind: 'wake_suppressed',
        targetSessionId: receiver.sessionId,
        workspaceKey: receiver.workspaceKey,
        status: 'privilege_escalation',
      });
      return { woken: false, status: 'privilege_escalation' };
    }

    // 3. Recipient must have explicitly opted into automatic wakes (§9.4).
    if (!receiver.wakeEnabled) {
      return { woken: false, status: 'opt_in_disabled' };
    }

    // 4. Delivery ID deduplication (§9.4).
    const dup = this.store.getWakeByDelivery(receiver.sessionId, deliveryId);
    if (dup) {
      return { woken: false, status: 'deduplicated', wakeId: dup.id };
    }

    // 5. Max 3 automatic wakes per collaboration chain (§9.4).
    const chainWakes = this.store.countChainWakes(message.chainId);
    if (chainWakes >= MAX_CHAIN_WAKES) {
      this.onWakeEvent?.({
        kind: 'wake_suppressed',
        targetSessionId: receiver.sessionId,
        workspaceKey: receiver.workspaceKey,
        status: 'chain_limit_reached',
      });
      return { woken: false, status: 'chain_limit_reached' };
    }

    // 6. Max 1 queued auto-turn per agent at a time (§9.4).
    const queuedCount = (this.queuedBySession.has(receiver.sessionId) ? 1 : 0) + this.store.countQueuedWakesForSession(receiver.sessionId);
    if (queuedCount >= MAX_QUEUED_TURNS_PER_AGENT) {
      this.onWakeEvent?.({
        kind: 'wake_suppressed',
        targetSessionId: receiver.sessionId,
        workspaceKey: receiver.workspaceKey,
        status: 'agent_queue_full',
      });
      return { woken: false, status: 'agent_queue_full' };
    }

    const wake = this.store.insertWake({
      deliveryId,
      chainId: message.chainId,
      targetSessionId: receiver.sessionId,
      sourceSessionId: sender.sessionId,
      messageId: message.id,
      status: 'queued',
    });

    const task: QueuedWakeTask = {
      wake,
      target: receiver,
      message,
      controller: new AbortController(),
    };
    this.queuedBySession.set(receiver.sessionId, task);
    this.onWakeEvent?.({
      kind: 'wake_queued',
      wakeId: wake.id,
      targetSessionId: receiver.sessionId,
      workspaceKey: receiver.workspaceKey,
      status: 'queued',
    });

    this.pump(receiver.sessionId);
    return { woken: true, status: 'queued', wakeId: wake.id };
  }

  /** Number of currently queued wake turns (not yet running) for a session. */
  queuedCount(sessionId: string): number {
    return this.queuedBySession.has(sessionId) ? 1 : 0;
  }

  /** Whether a wake turn is currently running for a session. */
  isRunning(sessionId: string): boolean {
    return this.runningBySession.has(sessionId);
  }

  /** All queued or running wakes in a workspace. */
  pendingInWorkspace(workspaceKey: string): WakeRecord[] {
    const out: WakeRecord[] = [];
    for (const t of this.queuedBySession.values()) {
      if (t.target.workspaceKey === workspaceKey) out.push(t.wake);
    }
    for (const t of this.runningBySession.values()) {
      if (t.target.workspaceKey === workspaceKey) out.push(t.wake);
    }
    return out;
  }

  /** Immediately cancels all queued and in-flight wakes for a workspace
   * (called when Collaboration MCP is disabled on that workspace). */
  cancelWorkspace(workspaceKey: string): string[] {
    const cancelled: string[] = [];
    for (const [sid, task] of [...this.queuedBySession.entries()]) {
      if (task.target.workspaceKey !== workspaceKey) continue;
      this.queuedBySession.delete(sid);
      task.controller.abort();
      this.store.updateWakeStatus(task.wake.id, 'cancelled');
      cancelled.push(task.wake.id);
      this.onWakeEvent?.({
        kind: 'wake_cancelled',
        wakeId: task.wake.id,
        targetSessionId: sid,
        workspaceKey,
        status: 'cancelled',
      });
    }
    for (const [sid, task] of [...this.runningBySession.entries()]) {
      if (task.target.workspaceKey !== workspaceKey) continue;
      this.runningBySession.delete(sid);
      task.controller.abort();
      this.store.updateWakeStatus(task.wake.id, 'cancelled');
      cancelled.push(task.wake.id);
      this.onWakeEvent?.({
        kind: 'wake_cancelled',
        wakeId: task.wake.id,
        targetSessionId: sid,
        workspaceKey,
        status: 'cancelled',
      });
    }
    return cancelled;
  }

  cancelSession(sessionId: string): string[] {
    const cancelled: string[] = [];
    const q = this.queuedBySession.get(sessionId);
    if (q) {
      this.queuedBySession.delete(sessionId);
      q.controller.abort();
      this.store.updateWakeStatus(q.wake.id, 'cancelled');
      cancelled.push(q.wake.id);
    }
    const r = this.runningBySession.get(sessionId);
    if (r) {
      this.runningBySession.delete(sessionId);
      r.controller.abort();
      this.store.updateWakeStatus(r.wake.id, 'cancelled');
      cancelled.push(r.wake.id);
    }
    return cancelled;
  }

  cancelAll(): string[] {
    const workspaces = new Set<string>();
    for (const t of this.queuedBySession.values()) workspaces.add(t.target.workspaceKey);
    for (const t of this.runningBySession.values()) workspaces.add(t.target.workspaceKey);
    const cancelled: string[] = [];
    for (const ws of workspaces) cancelled.push(...this.cancelWorkspace(ws));
    return cancelled;
  }

  private pump(sessionId: string): void {
    if (!this.dispatch) return;
    if (this.runningBySession.has(sessionId)) return;
    const task = this.queuedBySession.get(sessionId);
    if (!task) return;

    // Re-check workspace MCP toggle right before dispatching.
    if (!this.isWorkspaceMcpEnabled(task.target.nodeId, task.target.workspaceId)) {
      this.queuedBySession.delete(sessionId);
      task.controller.abort();
      this.store.updateWakeStatus(task.wake.id, 'cancelled');
      return;
    }

    this.queuedBySession.delete(sessionId);
    this.runningBySession.set(sessionId, task);
    this.store.updateWakeStatus(task.wake.id, 'running');
    this.onWakeEvent?.({
      kind: 'wake_running',
      wakeId: task.wake.id,
      targetSessionId: sessionId,
      workspaceKey: task.target.workspaceKey,
      status: 'running',
    });

    void this.dispatch(task)
      .then(() => {
        if (this.runningBySession.get(sessionId) === task) {
          this.runningBySession.delete(sessionId);
          if (!task.controller.signal.aborted) {
            this.store.updateWakeStatus(task.wake.id, 'completed');
            this.onWakeEvent?.({
              kind: 'wake_completed',
              wakeId: task.wake.id,
              targetSessionId: sessionId,
              workspaceKey: task.target.workspaceKey,
              status: 'completed',
            });
          }
        }
        this.pump(sessionId);
      })
      .catch(() => {
        if (this.runningBySession.get(sessionId) === task) {
          this.runningBySession.delete(sessionId);
          if (!task.controller.signal.aborted) {
            this.store.updateWakeStatus(task.wake.id, 'failed');
            this.onWakeEvent?.({
              kind: 'wake_failed',
              wakeId: task.wake.id,
              targetSessionId: sessionId,
              workspaceKey: task.target.workspaceKey,
              status: 'failed',
            });
          }
        }
        this.pump(sessionId);
      });
  }
}
