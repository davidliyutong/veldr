// Finds the permission a chat waits on when the phone has not seen it asked:
// a chat whose state says it waits (blocked) and that no subscription of the
// phone told of. The chat's last PROBE_EVENTS stored events are read (one
// page of `chat.read` from its end), never a replay of the chat; a
// permission among them that no answer followed is the one the inbox's quick
// approval answers. The state's sequence number is the chat's when its
// status changed: the permission the agent asks with it is stored after it,
// and a state of the same status tells no later number.
import { pendingPermission } from '../model/approvals.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { sessionKey, useMobileStore } from '../state/mobileStore.ts';

/** The stored events read to find a waiting permission. */
export const PROBE_EVENTS = 40;

export class PendingApprovalProbe {
  /** The sequence number each chat was read up to. */
  private readonly asked = new Map<string, number>();

  constructor(private readonly ops: () => MobileOpsClient | null) {}

  /** The chat waits since its state of sequence number seq: reads the
   * permission it waits on, unless the phone knows it or read it for that
   * state already. */
  probe(machineId: string, chatId: string, seq: number): void {
    if (!(seq > 0)) return;
    const key = sessionKey(machineId, chatId);
    if (useMobileStore.getState().pendingApprovals[key]) return;
    if ((this.asked.get(key) ?? 0) >= seq) return;
    const ops = this.ops();
    if (!ops?.connected) return;
    this.asked.set(key, seq);
    let promise;
    try {
      promise = ops.call('chat.read', { machineId, chatId, before: Number.MAX_SAFE_INTEGER, limit: PROBE_EVENTS }).promise;
    } catch {
      this.asked.delete(key);
      return;
    }
    void promise.then(
      (reply) => {
        if (!reply.ok) return;
        const events = (reply.result as { events?: unknown } | undefined)?.events;
        const hint = pendingPermission(Array.isArray(events) ? events : []);
        const cur = useMobileStore.getState();
        if (hint && !cur.pendingApprovals[key]) cur.setPendingApproval(machineId, chatId, hint);
      },
      () => {
        if (this.asked.get(key) === seq) this.asked.delete(key);
      },
    );
  }

  /** The chat no longer waits: it is read again when it waits anew. */
  settled(machineId: string, chatId: string): void {
    this.asked.delete(sessionKey(machineId, chatId));
  }

  reset(): void {
    this.asked.clear();
  }
}
