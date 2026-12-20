import { Pending } from '../../../backend/plugin-api/async.ts';
// Delivery of the agents' messages into their receivers' work
// (docs/features/47-agent-collab.md): each agent's receive queue goes to its
// chat by priority, so that no agent has to look for its messages:
//   - normal: once the agent is idle, all that wait in one turn;
//   - priority: into the turn it runs, at its next step (steered); where
//     the agent does not steer, right after that turn (the chat's queue);
//   - urgent: at once, the turn it runs cancelled (interrupt).
// A call of the receiver that waits takes what it waits for before this
// (service/messages.ts). The hub runs one turn of messages at a time in an
// agent, and starts, steers or interrupts at most MAX_DELIVERIES_PER_HOUR an
// hour in one agent: a runaway exchange slows, its messages wait. Nothing
// is delivered into a workspace whose Collaboration MCP is off, nor to an
// agent whose automatic delivery the user turned off (its messages wait
// for it to check them).
import { randomBytes } from 'node:crypto';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { CollabStore } from './store.ts';
import {
  MAX_DELIVERIES_PER_HOUR,
  MAX_DELIVERY_BYTES,
  type ChatBridge,
  type CollabMessage,
  type CollabSession,
  type MessageVia,
} from '../shared/types.ts';

const HOUR_MS = 60 * 60 * 1000;

/** What became of delivering a message, as its sender is told. */
export type DeliveryStatus =
  /** In its receiver's queue: it goes in by its priority. */
  | 'queued'
  /** A call of the receiver that waited for it took it. */
  | 'delivered_to_waiter'
  /** Its deliveryId was sent before: that message stands. */
  | 'deduplicated'
  /** The receiver's automatic delivery is off: it waits until the receiver
   * checks its messages. */
  | 'wake_off'
  /** A workspace's Collaboration MCP is off: it waits. */
  | 'workspace_disabled'
  /** The receiver is no chat the hub can give it to: it waits until the
   * receiver checks its messages. */
  | 'no_chat'
  /** The receiver was started for it: its first task. */
  | 'first_task'
  /** The user stopped the receiver: it waits until the user resumes it. */
  | 'stopped_by_user';

/** Chat states in which a turn may start (a prompt resumes a sleeping chat,
 * and starts a failed one again); a closed chat too when an agent stopped
 * it (mayResume), never one the user stopped. */
const IDLE: ReadonlySet<string> = new Set(['idle', 'sleeping', 'failed']);
/** Chat states of a turn that runs, or a chat that starts. */
const BUSY: ReadonlySet<string> = new Set(['starting', 'working', 'waiting']);

/** Chat refusals that pass: the messages wait for the agent's next state. */
const TRANSIENT: ReadonlySet<string> = new Set(['busy', 'probe_busy']);

/** The prompt that gives an agent message m: who sent it in which chain,
 * how urgent it is and whether the sender waits, so that the agent can
 * reply (reply, with m's id). */
export function messagePrompt(
  m: Pick<CollabMessage, 'id' | 'fromSessionId' | 'toSessionId' | 'chainId' | 'subject' | 'body'> &
    Partial<Pick<CollabMessage, 'priority' | 'awaitsReply' | 'replyTo' | 'redirectedFrom'>>,
  fromName?: string,
): string {
  const tags = [
    m.replyTo ? `reply to ${m.replyTo}` : '',
    m.priority && m.priority !== 'normal' ? m.priority : '',
    m.awaitsReply ? 'the sender waits for your reply' : '',
  ].filter(Boolean);
  const from = `${m.fromSessionId}${fromName ? ` "${fromName}"` : ''}`;
  const routed = m.redirectedFrom ? ` (addressed to ${m.redirectedFrom}, routed to your takeover session ${m.toSessionId})` : '';
  return `[collab message ${m.id} from ${from} (chain ${m.chainId})${routed}${tags.map((t) => ` · ${t}`).join('')}]${m.subject ? ` ${m.subject}:` : ''}\n${m.body}`;
}

/** The code and text of a failure of the chat feature (a ChatProtoError's
 * error), a Fail, or another. */
export function failureOf(e: unknown): { error: string; message: string; chat: boolean } {
  if (e instanceof Fail) return { error: e.code, message: e.message, chat: false };
  const inner = typeof e === 'object' && e !== null && 'error' in e ? (e as { error: unknown }).error : undefined;
  if (typeof inner === 'object' && inner !== null && typeof (inner as { code?: unknown }).code === 'string') {
    const ce = inner as { code: string; message?: unknown };
    return { error: ce.code, message: typeof ce.message === 'string' ? ce.message : '', chat: true };
  }
  return { error: 'failed', message: e instanceof Error ? e.message : String(e), chat: false };
}

/** A delivery of messages to an agent. */
interface Delivery {
  id: string;
  receiver: CollabSession;
  messages: CollabMessage[];
  via: Extract<MessageVia, 'turn' | 'steer' | 'queue' | 'interrupt'>;
  controller: AbortController;
  taken: boolean;
}

/** A delivery that started or ended, or messages the hourly bound holds. */
export interface DeliveryEvent {
  kind: 'started' | 'completed' | 'failed' | 'cancelled' | 'rate_limited';
  receiver: CollabSession;
  via?: MessageVia;
  messages: CollabMessage[];
  /** Why it failed: the chat's code. */
  error?: string;
}

export interface DeliveryOptions {
  store: CollabStore;
  chats?: ChatBridge;
  isWorkspaceMcpEnabled: (nodeId: string, workspaceId: string) => boolean;
  /** The state of session s's chat ('unknown' while not read); undefined
   * for a session that is no chat (another client's). */
  chatState: (s: CollabSession) => string | undefined;
  /** The name a sender has in a prompt: its nickname. */
  nameOf?: (sessionId: string) => string | undefined;
  /** Whether a message may resume session s's closed chat: one an agent
   * stopped (stop_agent), not one the user stopped. */
  mayResume?: (s: CollabSession) => boolean;
  now?: () => number;
  /** A message moved on (taken by its receiver, refused by its chat). */
  onMessage?: (m: CollabMessage) => void;
  onEvent?: (ev: DeliveryEvent) => void;
}

export class DeliveryQueue {
  private readonly o: DeliveryOptions;
  private readonly now: () => number;
  /** The turn of messages that runs in each agent (turn, interrupt). */
  private readonly pending = new Pending();
  private readonly turns = new Map<string, Delivery>();
  /** Steered and chat-queued deliveries not yet taken, per agent. */
  private readonly side = new Map<string, Set<Delivery>>();
  /** The delivery each message is in until it was taken or refused. */
  private readonly inFlight = new Map<string, Delivery>();
  /** When the hub's deliveries were taken in each agent this last hour. */
  private readonly taken = new Map<string, number[]>();
  /** Agents with messages queued, read from the store at first. */
  private waiting?: Set<string>;
  /** Agents whose delivery broke (the node away): tried again at their
   * next state or message. */
  private readonly blocked = new Set<string>();
  /** Agents that do not steer: a priority message goes after their turn. */
  private readonly noSteer = new Set<string>();
  /** Agents the hourly bound holds, and when it lets them go. */
  private readonly held = new Map<string, ReturnType<typeof setTimeout>>();
  /** Messages given otherwise (an agent's first task) meanwhile. */
  private readonly claimed = new Set<string>();

  constructor(o: DeliveryOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  private waitingSet(): Set<string> {
    this.waiting ??= new Set(this.o.store.sessionsWithQueued());
    return this.waiting;
  }

  /** Puts what was just queued for receiver by sender on its way; what
   * became of it so far. */
  submit(receiver: CollabSession, sender: CollabSession): DeliveryStatus {
    if (
      !this.o.isWorkspaceMcpEnabled(sender.nodeId, sender.workspaceId) ||
      !this.o.isWorkspaceMcpEnabled(receiver.nodeId, receiver.workspaceId)
    )
      return 'workspace_disabled';
    return this.submitSystem(receiver);
  }

  /** Puts a queued hub/system or redirected message on its way to receiver
   * (does not require the original sender's session to still be open). */
  submitSystem(receiver: CollabSession): DeliveryStatus {
    if (!this.o.isWorkspaceMcpEnabled(receiver.nodeId, receiver.workspaceId)) return 'workspace_disabled';
    if (!receiver.wakeEnabled) return 'wake_off';
    const state = this.o.chatState(receiver);
    if (state === undefined || !this.o.chats) return 'no_chat';
    this.waitingSet().add(receiver.sessionId);
    // It goes once the user resumed the agent.
    if (this.stoppedByUser(receiver, state)) return 'stopped_by_user';
    this.blocked.delete(receiver.sessionId);
    this.pump(receiver.sessionId);
    return 'queued';
  }

  /** Whether receiver currently supports mid-turn steering (`priority` delivery). */
  canSteer(receiver: CollabSession): boolean {
    return receiver.canSteer && !this.noSteer.has(receiver.sessionId);
  }

  /** Whether the user stopped receiver (its chat closed, and no agent
   * stopped it): nothing resumes it but the user. */
  private stoppedByUser(receiver: CollabSession, state: string): boolean {
    return state === 'closed' && !(this.o.mayResume?.(receiver) ?? false);
  }

  /** Whether message id is being given to its receiver now. */
  isInFlight(id: string): boolean {
    return this.inFlight.has(id) || this.claimed.has(id);
  }

  /** Leaves message id alone while it is given otherwise (an agent's first
   * task); returns how to let it go. */
  claim(id: string): () => void {
    this.claimed.add(id);
    return () => this.claimed.delete(id);
  }

  /** The chats of these sessions changed state: what waits for them may go. */
  statesChanged(ids: Iterable<string>): void {
    const waiting = this.waitingSet();
    for (const id of ids) {
      if (!waiting.has(id)) continue;
      this.blocked.delete(id);
      this.pump(id);
    }
  }

  /** Tries every agent with messages queued (the workspace's switch or an
   * agent's delivery turned on). */
  pumpAll(): void {
    for (const id of [...this.waitingSet()]) {
      this.blocked.delete(id);
      this.pump(id);
    }
  }

  /** Gives what is queued for sessionId to its chat as far as its state and
   * the messages' priorities allow. */
  pump(sessionId: string): void {
    const chats = this.o.chats;
    if (!chats || this.blocked.has(sessionId) || this.held.has(sessionId)) return;
    const receiver = this.o.store.getSession(sessionId);
    if (!receiver || receiver.status === 'closed') {
      this.waitingSet().delete(sessionId);
      return;
    }
    if (!receiver.wakeEnabled || !this.o.isWorkspaceMcpEnabled(receiver.nodeId, receiver.workspaceId)) return;
    const queued = this.o.store.listQueued(sessionId);
    if (queued.length === 0) {
      this.waitingSet().delete(sessionId);
      return;
    }
    const pending = queued.filter((m) => !this.isInFlight(m.id));
    if (pending.length === 0) return;
    const state = this.o.chatState(receiver);
    if (state === undefined) return;
    const turn = this.turns.get(sessionId);
    const idle = !turn && (IDLE.has(state) || (state === 'closed' && !this.stoppedByUser(receiver, state)));
    const busy = !!turn || BUSY.has(state);
    const plan = idle ? { ms: pending, via: 'turn' as const } : busy ? this.whileBusy(receiver, pending) : undefined;
    if (!plan || this.limited(receiver, plan.ms)) return;
    this.dispatch(receiver, batch(plan.ms), plan.via);
  }

  /** What goes to an agent whose turn runs: whatever waits with an urgent
   * message (it cancels the turn), else the priority messages (into the
   * turn, or right after it); normal messages wait for the agent to be
   * idle. */
  private whileBusy(receiver: CollabSession, pending: CollabMessage[]): { ms: CollabMessage[]; via: Delivery['via'] } | undefined {
    if (pending.some((m) => m.priority === 'urgent')) return { ms: pending, via: 'interrupt' };
    const priority = pending.filter((m) => m.priority === 'priority');
    if (priority.length === 0) return undefined;
    return { ms: priority, via: this.canSteer(receiver) ? 'steer' : 'queue' };
  }

  /** Whether the hourly bound holds receiver's messages now; if so, they go
   * once the oldest delivery of the hour is an hour old. */
  private limited(receiver: CollabSession, pending: CollabMessage[]): boolean {
    const id = receiver.sessionId;
    const cutoff = this.now() - HOUR_MS;
    const times = (this.taken.get(id) ?? []).filter((t) => t > cutoff);
    this.taken.set(id, times);
    if (times.length < MAX_DELIVERIES_PER_HOUR) return false;
    const timer = setTimeout(
      () => {
        this.held.delete(id);
        this.pump(id);
      },
      Math.max(1000, times[0]! + HOUR_MS - this.now()),
    );
    timer.unref?.();
    this.held.set(id, timer);
    this.o.onEvent?.({ kind: 'rate_limited', receiver, messages: pending });
    return true;
  }

  private dispatch(receiver: CollabSession, messages: CollabMessage[], via: Delivery['via']): void {
    const d: Delivery = { id: randomBytes(12).toString('hex'), receiver, messages, via, controller: new AbortController(), taken: false };
    const sid = receiver.sessionId;
    for (const m of messages) this.inFlight.set(m.id, d);
    if (via === 'turn' || via === 'interrupt') this.turns.set(sid, d);
    else {
      const set = this.side.get(sid) ?? new Set();
      set.add(d);
      this.side.set(sid, set);
    }
    this.o.onEvent?.({ kind: 'started', receiver, via, messages });
    const text = messages.map((m) => messagePrompt(m, this.o.nameOf?.(m.fromSessionId))).join('\n\n');
    void this.pending.track(
      this.o
        .chats!.promptAgent({
          nodeId: receiver.nodeId,
          sessionId: sid,
          clientId: `collab-delivery-${d.id}`,
          text,
          ...(via === 'turn' ? {} : { delivery: via }),
          until: via === 'turn' || via === 'interrupt' ? 'turnEnded' : 'taken',
          onTaken: () => this.tookIt(d),
          signal: d.controller.signal,
        })
        .then(
          () => this.finish(d),
          (e: unknown) => this.finish(d, e),
        ),
    );
  }

  idle() {
    return this.pending.idle();
  }

  /** The agent took delivery d: its messages are delivered. */
  private tookIt(d: Delivery): void {
    if (d.taken || d.controller.signal.aborted) return;
    d.taken = true;
    const sid = d.receiver.sessionId;
    this.taken.set(sid, [...(this.taken.get(sid) ?? []), this.now()]);
    for (const m of d.messages) {
      if (this.inFlight.get(m.id) === d) this.inFlight.delete(m.id);
      if (this.o.store.settleMessage(m.id, 'delivered', { via: d.via })) {
        const now = this.o.store.getMessage(m.id);
        if (now) this.o.onMessage?.(now);
      }
    }
  }

  private finish(d: Delivery, e?: unknown): void {
    const sid = d.receiver.sessionId;
    for (const m of d.messages) if (this.inFlight.get(m.id) === d) this.inFlight.delete(m.id);
    if (this.turns.get(sid) === d) this.turns.delete(sid);
    this.side.get(sid)?.delete(d);
    if (d.controller.signal.aborted) {
      // Cancelled (the workspace's switch, the session ended): what the
      // agent did not take stays queued.
      this.o.onEvent?.({ kind: 'cancelled', receiver: d.receiver, via: d.via, messages: d.messages });
      return;
    }
    if (e === undefined) {
      // A prompt that resolved was taken (it waited for that, or the turn
      // that took it).
      this.tookIt(d);
      this.o.onEvent?.({ kind: 'completed', receiver: d.receiver, via: d.via, messages: d.messages });
    } else {
      const f = failureOf(e);
      if (!d.taken) {
        if (d.via === 'steer' && f.error === 'unsupported') {
          // The agent does not steer: its priority messages go right after
          // the turn it runs.
          this.noSteer.add(sid);
        } else if (!f.chat || TRANSIENT.has(f.error)) {
          // The node away, the chat busy: they wait for the agent's next state.
          this.blocked.add(sid);
        } else {
          for (const m of d.messages)
            if (this.o.store.settleMessage(m.id, 'failed', { error: f.error })) {
              const now = this.o.store.getMessage(m.id);
              if (now) this.o.onMessage?.(now);
            }
        }
      }
      this.o.onEvent?.({ kind: 'failed', receiver: d.receiver, via: d.via, messages: d.messages, error: f.error });
    }
    this.pump(sid);
  }

  private deliveries(match: (d: Delivery) => boolean): Delivery[] {
    const out: Delivery[] = [];
    for (const d of this.turns.values()) if (match(d)) out.push(d);
    for (const set of this.side.values()) for (const d of set) if (match(d)) out.push(d);
    return out;
  }

  private cancel(ds: Delivery[]): string[] {
    for (const d of ds) {
      const sid = d.receiver.sessionId;
      for (const m of d.messages) if (this.inFlight.get(m.id) === d) this.inFlight.delete(m.id);
      if (this.turns.get(sid) === d) this.turns.delete(sid);
      this.side.get(sid)?.delete(d);
      d.controller.abort();
    }
    return ds.map((d) => d.id);
  }

  /** Cancels the deliveries to sessionId (it ended or stopped, or its
   * delivery was turned off). */
  cancelSession(sessionId: string): string[] {
    const t = this.held.get(sessionId);
    if (t) {
      clearTimeout(t);
      this.held.delete(sessionId);
    }
    this.blocked.delete(sessionId);
    return this.cancel(this.deliveries((d) => d.receiver.sessionId === sessionId));
  }

  /** Cancels every delivery into a workspace (its Collaboration MCP turned off). */
  cancelWorkspace(workspaceKey: string): string[] {
    return this.cancel(this.deliveries((d) => d.receiver.workspaceKey === workspaceKey));
  }

  cancelAll(): string[] {
    for (const t of this.held.values()) clearTimeout(t);
    this.held.clear();
    return this.cancel(this.deliveries(() => true));
  }

  /** Whether a turn of messages runs in sessionId. */
  isRunning(sessionId: string): boolean {
    return this.turns.has(sessionId);
  }
}

/** The messages one delivery gives, in order: as many as MAX_DELIVERY_BYTES
 * holds, at least one. */
function batch(ms: CollabMessage[]): CollabMessage[] {
  const out: CollabMessage[] = [];
  let bytes = 0;
  for (const m of ms) {
    const b = m.bodyBytes + Buffer.byteLength(m.subject, 'utf8') + 200;
    if (out.length && bytes + b > MAX_DELIVERY_BYTES) break;
    out.push(m);
    bytes += b;
  }
  return out;
}
