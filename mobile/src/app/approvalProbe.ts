// Finds the permission a chat waits on when the phone has not seen it asked:
// a chat whose state says it waits (blocked) and that no subscription of the
// phone told of. The chat's last PROBE_EVENTS stored events are read (one
// page of `chat.read` from its end), never a replay of the chat; a
// permission among them that no answer followed is the one the inbox's quick
// approval answers. The state's sequence number is the chat's when its
// status changed: the permission the agent asks with it is stored after it,
// and a state of the same status tells no later number.
import { permissionHintOf, PermissionHistory } from '../model/approvals.ts';
import type { PendingApprovalHint } from '../model/workspaces.ts';
import type { MobileOpsClient } from '../ops/index.ts';
import { sessionKey, useMobileStore } from '../state/mobileStore.ts';

/** The stored events read to find a waiting permission. */
export const PROBE_EVENTS = 40;

export class PendingApprovalProbe {
  // A replay can arrive through a second subscription after an answer.
  // Retain only versions here. The visible prompt belongs to the store.
  private readonly history = new PermissionHistory(() => true);
  /** The sequence number each chat was read up to. */
  private readonly asked = new Map<string, { seq: number }>();

  constructor(private readonly ops: () => MobileOpsClient | null) {}

  /** The chat waits since its state of sequence number seq: reads the
   * permission it waits on, unless the phone knows it or read it for that
   * state already. */
  probe(machineId: string, chatId: string, seq: number): void {
    if (!(seq > 0)) return;
    const key = sessionKey(machineId, chatId);
    if (useMobileStore.getState().pendingApprovals[key]) return;
    if ((this.asked.get(key)?.seq ?? 0) >= seq) return;
    const ops = this.ops();
    if (!ops?.connected) return;
    const request = { seq };
    this.asked.set(key, request);
    let promise;
    try {
      promise = ops.call('chat.read', { machineId, chatId, before: Number.MAX_SAFE_INTEGER, limit: PROBE_EVENTS }).promise;
    } catch {
      this.asked.delete(key);
      return;
    }
    void promise.then(
      (reply) => {
        if (this.asked.get(key) !== request || this.ops() !== ops || !ops.connected) return;
        if (!reply.ok) {
          this.asked.delete(key);
          return;
        }
        const events = (reply.result as { events?: unknown } | undefined)?.events;
        if (!Array.isArray(events)) return;
        // Reduce the page before publishing. A read can include several
        // requests and their answers, and overlap live delivery.
        const cur = useMobileStore.getState();
        const visible = cur.pendingApprovals[key];
        const open = new Map<string, PendingApprovalHint>();
        if (visible) open.set(visible.approvalId, visible);
        for (const ev of events) {
          if (!ev || typeof ev !== 'object' || (ev.t !== 'permission' && ev.t !== 'permission_done')) continue;
          if (!this.history.observe(machineId, chatId, ev)) continue;
          if (ev.t === 'permission_done') open.delete(ev.id);
          else {
            const hint = permissionHintOf(ev);
            if (hint && (!hint.seq || hint.seq >= seq)) {
              open.delete(hint.approvalId);
              open.set(hint.approvalId, hint);
            }
          }
        }
        const hint = [...open.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)).at(-1);
        if (hint !== visible) cur.setPendingApproval(machineId, chatId, hint ?? null);
      },
      () => {
        if (this.asked.get(key) === request) this.asked.delete(key);
      },
    );
  }

  observe(machineId: string, chatId: string, ev: Record<string, unknown>) {
    if (!this.history.observe(machineId, chatId, ev)) return;
    const key = sessionKey(machineId, chatId);
    const store = useMobileStore.getState();
    const cur = store.pendingApprovals[key];
    if (ev.t === 'reset') {
      this.settled(machineId, chatId);
      if (cur) store.setPendingApproval(machineId, chatId, null);
      return;
    }
    const request = this.asked.get(key);
    const seq = typeof ev.seq === 'number' ? ev.seq : 0;
    if (seq && seq < Math.max(cur?.seq ?? 0, request?.seq ?? 0)) return;
    const hint = permissionHintOf(ev);
    if (hint) store.setPendingApproval(machineId, chatId, hint);
    else if (!cur || cur.approvalId === ev.id) {
      // Sequenced completions invalidate only their own request. A page
      // in flight can still contain a different outstanding permission.
      if (request && !seq) this.asked.set(key, { seq: request.seq });
      if (cur) store.setPendingApproval(machineId, chatId, null);
    }
  }

  /** The chat no longer waits: it is read again when it waits anew. */
  settled(machineId: string, chatId: string): void {
    this.asked.delete(sessionKey(machineId, chatId));
  }

  forgetMachine(machine: string): void {
    this.history.forgetMachine(machine);
    const prefix = sessionKey(machine, '');
    for (const key of this.asked.keys()) if (key.startsWith(prefix)) this.asked.delete(key);
  }

  reset(): void {
    this.asked.clear();
    this.history.clear();
  }
}
