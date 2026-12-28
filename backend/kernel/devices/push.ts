// Lock-screen notifications of the hub's paired phones
// (docs/features/53-mobile-pwa.md#notifications): the agent events the hub
// tells its pages (a chat that became blocked or done, a terminal agent's
// status) become end-to-end encrypted Web Push notifications, which the
// relay of the Cloud the hub is signed in to delivers to each Cloud-paired
// phone's subscription.
//
//   - Decisions follow the hub's deduplication (#shared/push dedup.ts), in
//     the order the events happen; a terminal that goes idle (a client saw
//     its ended turn) and a chat seen further are looked at, which ends the
//     re-alert throttle of a blocked one.
//   - Where the session is in its machine's layout (the terminal core's
//     document every client shares, #shared/push layout.ts) decides, as the
//     phone's home counts it: a session in a pane of a tab and workspace not
//     muted is told of; one only in muted panes is not; one in no pane is
//     told of when it waits on the user (blocked: an approval, a question),
//     as the home's Needs you lists every such one, and not when its turn is
//     done. The layout is read when a notification is about to leave and
//     kept until it changes; one that cannot be read, or of a shape this
//     version does not know, is logged and the notification goes out. A
//     session not told of is looked at as far as the re-alert throttle
//     goes: once it is shown, its next transition is told.
//   - A phone skips a completed turn seen before the notification left the queue.
//   - A phone in use (an open hublink session whose page is shown: the
//     phone says when it is hidden, PUT /api/push/presence, and a session
//     starts shown) tells of the transition itself; what it is not told is
//     held for it (the latest of each session, MAX_HELD_PER_DEVICE, for
//     HELD_TTL_MS), and told once it is no longer in use (its page hidden,
//     its last session ended, also by the hub's probes), as far as it still
//     holds: the session's latest status is the one it told, and a chat was
//     not seen further meanwhile. The layout and mute decide again;
//     the event id is the transition's, so the Cloud drops one it relayed.
//   - While the user is at the desktop, what a phone is not told waits
//     (desktopHeld): using the app drops it (desktopInteraction), and without
//     any interaction it is told once the presence lease ends, or at once when
//     the screen locks or the desktop leaves, as far as it still holds.
//   - Nothing is sent without a configured, signed-in Cloud. What waits for
//     the relay is bounded (MAX_PUSH_QUEUE, oldest dropped); a request that
//     fails is not retried; a subscription the Cloud reports gone is disabled
//     until the phone reports one again.
import type { Logger } from '#shared/lib/log.ts';
import {
  HubPushDispatcher,
  LayoutCache,
  placementOf,
  type AgentPushKind,
  type FetchLike,
  type HubAgentStatusEvent,
  type LayoutRead,
  type PushDecision,
  type PushRelay,
} from '#shared/push/index.ts';
import type { DevicePushTarget, PairedDevices } from './index.ts';
import type { PresenceArbitrator } from './presence.ts';

/** The most notifications waiting for the relay; beyond it the oldest is dropped. */
export const MAX_PUSH_QUEUE = 64;
/** The most notifications held for one phone in use, one per session; beyond
 * it the oldest is dropped. */
export const MAX_HELD_PER_DEVICE = 32;
/** How long a notification held for a phone in use may still be told. */
export const HELD_TTL_MS = 10 * 60_000;
/** Safety upper bound on how long a notification held while the user is active
 * at the desktop stays queued before eviction (24 hours; no 10-minute TTL). */
export const DESKTOP_HELD_MAX_AGE_MS = 24 * 60 * 60_000;
/** Upper bound on desktop-held notifications per device (deduplicated by target key). */
export const MAX_DESKTOP_HELD_PER_DEVICE = 256;
/** The most chats whose sequence and seen numbers are followed, and sessions
 * whose latest status is. */
const MAX_CHATS = 4096;

export interface HubPushNotifierOptions {
  readonly hubId: string;
  /** The hub's name the notifications show (its host name). */
  readonly hubName?: () => string;
  readonly devices: PairedDevices;
  /** The configured Cloud's relay and the hub's credentials there (HubCloudConnector.pushRelay). */
  readonly relay: () => PushRelay | null;
  /** The ids of the paired devices in use: with an open hublink session that
   * shows the app (HublinkServer.foregroundDeviceIds). */
  readonly inUse: () => readonly string[];
  /** Calls fn with a device whose sessions, or whether they show the app,
   * changed (HublinkServer.onPresence); returns what stops it. With it, what
   * a phone in use is not told is held for it and told once it is not;
   * without, it is not told. */
  readonly onPresence?: (fn: (deviceId: string) => void) => () => void;
  /** A machine's label, for the notification. */
  readonly machineLabel: (machineId: string) => string | undefined;
  /** The machines' layouts, which say where sessions are shown; without
   * them every session is told of. */
  readonly layouts?: PushLayouts;
  readonly logger: Logger;
  readonly fetchImpl?: FetchLike;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  /** Optional multi-device presence arbitrator coordinating mobile foreground
   * and desktop activity suppression / deferred delivery. */
  readonly presence?: PresenceArbitrator;
  /** Offline mode (--offline): suppresses all outbound Cloud push relay traffic. */
  readonly offline?: boolean;
  /** The hub's key of the notifications' event ids (shared/push/dedup.ts
   * eventIdKeyOf), so that the Cloud learns nothing from them. */
  readonly eventIdKey?: Uint8Array;
}

/** Where the machines' layouts come from (the terminals feature's documents). */
export interface PushLayouts {
  /** Reads machine's layout document; throws when it cannot. */
  read(machine: string, signal: AbortSignal): Promise<LayoutRead>;
  /** Calls fn with a machine whose layout may have changed (every
   * machine's without one); returns what stops it. */
  onChange(fn: (machine?: string) => void): () => void;
}

/** What the hub last told of a chat: its sequence number and how far it was seen. */
interface ChatMark {
  seq: number;
  seen: number;
}

interface Pending {
  readonly event: HubAgentStatusEvent;
  readonly decision: PushDecision & { notify: true };
  /** How far its chat was seen when the transition was told (a chat's). */
  readonly seen?: number;
  /** Held for this phone, which was in use or suppressed while desktop was active: told to it alone. */
  readonly device?: string;
  /** Which hold queue this re-queued item came from ('mobile' has 10m TTL; 'desktop' has 24h cap). */
  readonly holdKind?: 'mobile' | 'desktop';
  /** When it was first held. */
  readonly heldAt?: number;
}

/** A chat state as the chat feature tells it (chatproto ChatState). */
export interface PushChatState {
  readonly id: string;
  readonly seq: number;
  readonly seen?: number;
  readonly state?: string;
  /** Its agent's status (chatproto Status: working, blocked, done, idle). */
  readonly status?: string;
}

/** The kinds that wait on the user (an approval, a question): told of also
 * for a session in no pane. */
const WAITS_ON_USER: ReadonlySet<AgentPushKind> = new Set<AgentPushKind>(['blocked', 'approval']);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export class HubPushNotifier {
  private readonly o: HubPushNotifierOptions;
  private readonly dispatcher: HubPushDispatcher;
  private readonly ac = new AbortController();
  private readonly chats = new Map<string, ChatMark>();
  /** Each session's latest status the hub told (its target key's). */
  private readonly statuses = new Map<string, string>();
  private readonly queue: Pending[] = [];
  /** What is held for each phone in use, by session (target key), oldest first. */
  private readonly held = new Map<string, Map<string, Pending>>();
  /** What is held for each phone while its user is active at the desktop,
   * keyed by deviceId -> targetKey (deduplicated per topic, no 10-minute TTL). */
  private readonly desktopHeld = new Map<string, Map<string, Pending>>();
  private draining: Promise<void> | null = null;
  private dropped = 0;
  private closed = false;
  private readonly layouts: LayoutCache | null;
  private readonly stopLayouts: () => void;
  private readonly stopPresence: () => void;
  private readonly stopInteraction: () => void;
  private readonly stopDesktopInactive: () => void;
  private readonly stopMobilePresence: () => void;
  private readonly stopRevoke: () => void;

  constructor(o: HubPushNotifierOptions) {
    this.o = o;
    this.dispatcher = new HubPushDispatcher({
      relay: o.relay,
      ...(o.fetchImpl ? { fetchImpl: o.fetchImpl } : {}),
      ...(o.now ? { now: o.now } : {}),
      ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
      ...(o.eventIdKey ? { eventIdKey: o.eventIdKey } : {}),
      ...(o.offline ? { offline: o.offline } : {}),
      signal: this.ac.signal,
    });
    const src = o.layouts;
    this.layouts = src
      ? new LayoutCache({ read: (m, signal) => src.read(m, signal), logger: o.logger, ...(o.now ? { now: o.now } : {}) })
      : null;
    this.stopLayouts = src?.onChange((m) => this.layouts?.invalidate(m)) ?? (() => {});
    this.stopPresence = o.onPresence?.((id) => this.presence(id)) ?? (() => {});
    this.stopInteraction = o.presence?.onDesktopInteraction((user, at) => this.desktopInteraction(user, at)) ?? (() => {});
    this.stopDesktopInactive = o.presence?.onDesktopInactive((user) => this.desktopInactive(user)) ?? (() => {});
    this.stopMobilePresence = o.presence?.onMobilePresence((id) => this.presence(id)) ?? (() => {});
    this.stopRevoke = o.devices.onRevoke((dev) => {
      this.held.delete(dev.id);
      this.desktopHeld.delete(dev.id);
    });
  }

  private now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** An agent event of a machine, as Machines.subscribe's agent passes it on. */
  agent(ev: { readonly m: string; readonly data: unknown }): void {
    if (this.closed) return;
    const event = this.statusEvent(ev.m, ev.data);
    if (!event) return;
    const key = this.dispatcher.deduplicator.targetKeyFor(event);
    this.noteStatus(key, event.status);
    if (event.source === 'terminal' && event.status === 'idle') this.dispatcher.markLookedAt(key);
    const decision = this.dispatcher.decide(event);
    if (!decision.notify || !this.o.relay() || this.o.devices.pushTargets().length === 0) return;
    const seen = event.source === 'chat' ? this.chats.get(key)?.seen : undefined;
    this.enqueue([{ event, decision, ...(seen !== undefined ? { seen } : {}) }]);
  }

  /** A phone's sessions, or whether they show its app, changed: once it is
   * no longer in use, what was held for it is told, as far as it still holds. */
  presence(deviceId: string): void {
    if (this.closed) return;
    const held = this.held.get(deviceId);
    if (!held) return;
    const inUse = this.o.presence
      ? this.o.presence.isMobileForeground(deviceId) || this.o.inUse().includes(deviceId)
      : this.o.inUse().includes(deviceId);
    if (inUse) return;
    this.held.delete(deviceId);
    this.enqueue([...held.values()].filter((p) => this.holds(p)));
  }

  /** The user used the app at a desktop at that time, where every alert shows:
   * what had happened by then is not told their phones any more. Looked at,
   * so the next block of the same session is told. */
  desktopInteraction(user: string, at: number): void {
    for (const [deviceId, held] of this.desktopHeld) {
      if (this.o.devices.get(deviceId)?.user !== user) continue;
      for (const [key, p] of held) {
        if ((p.event.timestamp ?? 0) > at) continue;
        held.delete(key);
        this.dispatcher.markLookedAt(key);
      }
    }
  }

  /** A user's desktop became inactive (screen lock, lease expiry, disconnect,
   * or policy switched away from desktop suppression): re-validates every
   * notification held in desktopHeld for that user's phones and flushes those
   * that remain unhandled. */
  desktopInactive(user: string): void {
    if (this.closed) return;
    const items: Pending[] = [];
    for (const [deviceId, held] of [...this.desktopHeld]) {
      const dev = this.o.devices.get(deviceId);
      if (!dev) {
        this.desktopHeld.delete(deviceId);
        continue;
      }
      if (dev.user !== user) continue;
      this.desktopHeld.delete(deviceId);
      for (const p of held.values()) {
        if (this.holds(p)) items.push(p);
      }
    }
    this.enqueue(items);
  }

  /** The states the hub tells of machine m's chats (the chat feature's
   * onStates), before their notifications: their sequence numbers name the
   * notifications, and a chat seen further than before was looked at. */
  chatStates(m: string, states: readonly PushChatState[]): void {
    for (const st of states) {
      const key = this.dispatcher.deduplicator.targetKeyFor({ source: 'chat', machineId: m, chatId: st.id });
      const prev = this.chats.get(key);
      this.chats.delete(key);
      if (st.state === 'deleted') {
        this.dispatcher.deduplicator.forgetTarget(key);
        this.noteStatus(key, 'deleted');
        continue;
      }
      const seen = typeof st.seen === 'number' && Number.isFinite(st.seen) ? st.seen : 0;
      if (prev && seen > prev.seen) this.dispatcher.markLookedAt(key);
      this.chats.set(key, { seq: Number.isFinite(st.seq) ? st.seq : 0, seen: Math.max(seen, prev?.seen ?? 0) });
      trim(this.chats, MAX_CHATS);
      if (typeof st.status === 'string' && st.status) this.noteStatus(key, st.status);
    }
  }

  /** Resolves once nothing waits for the relay (for tests). */
  async idle(): Promise<void> {
    while (this.draining) await this.draining;
  }

  /** Stops: what waits or is held is dropped and requests in flight end. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.queue.length = 0;
    this.held.clear();
    this.desktopHeld.clear();
    this.stopLayouts();
    this.stopPresence();
    this.stopInteraction();
    this.stopDesktopInactive();
    this.stopMobilePresence();
    this.stopRevoke();
    this.ac.abort();
  }

  private noteStatus(key: string, status: string): void {
    this.statuses.delete(key);
    this.statuses.set(key, status);
    trim(this.statuses, MAX_CHATS);
  }

  private enqueue(items: readonly Pending[]): void {
    if (items.length === 0) return;
    this.queue.push(...items);
    while (this.queue.length > MAX_PUSH_QUEUE) {
      this.queue.shift();
      this.dropped++;
    }
    this.kick();
  }

  /** Holds p for a phone in use, in place of what was held of its session
   * (a later transition); one held before and told again while the phone is
   * back in use replaces nothing held since. */
  private hold(device: string, p: Pending): void {
    const now = this.now();
    const mobileHeldAt = p.holdKind === 'mobile' ? p.heldAt : undefined;
    if (mobileHeldAt !== undefined && now - mobileHeldAt >= HELD_TTL_MS) return;
    let held = this.held.get(device);
    if (!held) this.held.set(device, (held = new Map()));
    for (const [k, h] of held) if (h.heldAt !== undefined && now - h.heldAt >= HELD_TTL_MS) held.delete(k);
    const key = p.decision.targetKey;
    if (p.device !== undefined && held.has(key)) return;
    held.delete(key);
    held.set(key, { ...p, device, holdKind: 'mobile', heldAt: mobileHeldAt ?? now });
    trim(held, MAX_HELD_PER_DEVICE);
  }

  /** Holds p while the user is active at the desktop, keyed by (device, targetKey)
   * with latest-wins deduplication and a 24h safety cap (no 10-minute TTL). */
  private holdDesktop(device: string, p: Pending): void {
    const now = this.now();
    const desktopHeldAt = p.holdKind === 'desktop' ? p.heldAt : undefined;
    if (desktopHeldAt !== undefined && now - desktopHeldAt >= DESKTOP_HELD_MAX_AGE_MS) return;
    let held = this.desktopHeld.get(device);
    if (!held) this.desktopHeld.set(device, (held = new Map()));
    for (const [k, h] of held) if (h.heldAt !== undefined && now - h.heldAt >= DESKTOP_HELD_MAX_AGE_MS) held.delete(k);
    const key = p.decision.targetKey;
    if (p.device !== undefined && held.has(key)) return;
    held.delete(key);
    held.set(key, { ...p, device, holdKind: 'desktop', heldAt: desktopHeldAt ?? now });
    trim(held, MAX_DESKTOP_HELD_PER_DEVICE);
  }

  /** Whether a held notification is still as it told: within its queue's age
   * cap (10m for mobile foreground, 24h for desktop active), its session's
   * latest status the one it tells (a block not answered, a done turn not
   * seen: a seen one is idle), and a chat not seen further since. */
  private holds(p: Pending): boolean {
    const maxAge = p.holdKind === 'desktop' ? DESKTOP_HELD_MAX_AGE_MS : HELD_TTL_MS;
    if (p.heldAt !== undefined && this.now() - p.heldAt >= maxAge) return false;
    const key = p.decision.targetKey;
    const status = this.statuses.get(key);
    if (status !== undefined && status !== p.event.status) return false;
    if (p.event.source === 'chat') {
      const mark = this.chats.get(key);
      if (mark) {
        if (p.event.status === 'done' && p.event.seq !== undefined && mark.seen >= p.event.seq) return false;
        if (p.event.status !== 'done') {
          if (p.seen !== undefined && mark.seen > p.seen) return false;
          if (p.seen === undefined && p.event.seq !== undefined && p.event.seq > 0 && mark.seen >= p.event.seq) return false;
        }
      }
    }
    return true;
  }

  private statusEvent(m: string, data: unknown): HubAgentStatusEvent | null {
    if (!isRecord(data)) return null;
    const terminal = str(data.terminal);
    const chatId = str(data.chat);
    if (!terminal && !chatId) return null;
    const label = this.o.machineLabel(m);
    const hubName = this.o.hubName?.();
    const display = str(data.display_agent);
    const title = str(data.title);
    const base = {
      hubId: this.o.hubId,
      ...(hubName ? { hubName } : {}),
      machineId: m,
      ...(label ? { machineLabel: label } : {}),
      agent: str(data.agent),
      ...(display ? { displayAgent: display } : {}),
      // An agent that left reports none: its terminal is idle.
      status: str(data.agent_status) || 'idle',
      ...(title ? { title } : {}),
      timestamp: this.now(),
    };
    if (terminal) return { ...base, source: 'terminal', terminal };
    const mark = this.chats.get(this.dispatcher.deduplicator.targetKeyFor({ source: 'chat', machineId: m, chatId }));
    return { ...base, source: 'chat', chatId, ...(mark ? { seq: mark.seq } : {}) };
  }

  private kick(): void {
    if (this.draining || this.closed || this.queue.length === 0) return;
    this.draining = this.drain().finally(() => {
      this.draining = null;
      this.kick();
    });
  }

  private async drain(): Promise<void> {
    for (let p = this.queue.shift(); p && !this.closed; p = this.queue.shift()) {
      if (this.dropped > 0) {
        this.o.logger(`push: ${this.dropped} notifications dropped: the Cloud relay falls behind`);
        this.dropped = 0;
      }
      try {
        await this.send(p);
      } catch (e) {
        this.o.logger(`push: ${(e as Error).message}`);
      }
    }
  }

  private async send(p: Pending): Promise<void> {
    if (p.device !== undefined && !this.holds(p)) return;
    if (this.targets(p).length === 0) return;
    if (!(await this.placed(p))) return;
    // Again: what changed while the layout was read (a phone came online,
    // the turn was seen).
    const targets = this.targets(p);
    if (targets.length === 0 || this.closed) return;
    // Arbitrate each target phone: deliver now, hold for mobile foreground,
    // hold while user is active at desktop, or drop while desktop is open.
    const inUse = new Set(this.o.inUse());
    const now: DevicePushTarget[] = [];
    if (this.o.presence) {
      for (const t of targets) {
        let decision = this.o.presence.decideMobilePush(t.device);
        if (decision === 'deliver_now' && inUse.has(t.device.id)) decision = 'hold_mobile_foreground';
        if (decision === 'deliver_now') {
          now.push(t);
        } else if (decision === 'hold_mobile_foreground') {
          this.hold(t.device.id, p);
        } else if (decision === 'hold_desktop_active') {
          this.holdDesktop(t.device.id, p);
        }
        // 'drop_desktop_open': intentionally dropped without holding or delivering.
      }
    } else {
      for (const t of targets) {
        if (!inUse.has(t.device.id)) now.push(t);
        else if (this.o.onPresence) this.hold(t.device.id, p);
      }
    }
    if (now.length === 0) return;
    const res = await this.dispatcher.deliver(
      p.decision,
      now.map((t) => ({ deviceId: t.device.id, routingId: t.routingId, pushPubkey: t.pushPubkey })),
    );
    for (const d of res.deliveries) {
      if (d.shouldDisableTarget) {
        this.o.logger(
          `push: device ${d.deviceId}: the Cloud reports its subscription ${d.status} (${d.errorCode ?? d.httpStatus}); disabled until it reports one again`,
        );
        try {
          this.o.devices.disablePush(d.deviceId, d.routingId);
        } catch (e) {
          this.o.logger(`push: device ${d.deviceId}: ${(e as Error).message}`);
        }
      } else if (d.status === 'failed' || d.status === 'rate_limited') {
        this.o.logger(`push: device ${d.deviceId}: not delivered (${d.errorCode ?? d.status})`);
      }
    }
  }

  /** Whether p is told of where its machine's layout places its session: in
   * an unmuted pane, yes; only in muted ones, no; in none, when it waits on
   * the user and not when its turn is done. True when the layout cannot be
   * known. A session not told of is looked at for the re-alert throttle:
   * shown again, its next block is told. */
  private async placed(p: Pending): Promise<boolean> {
    if (!this.layouts) return true;
    const { event } = p;
    const placements = await this.layouts.placements(event.machineId, this.ac.signal);
    if (!placements) return true;
    const at = placementOf(placements, event.source === 'chat' ? { chatId: event.chatId ?? '' } : { terminal: event.terminal ?? '' });
    if (at === 'shown' || (at === 'unplaced' && WAITS_ON_USER.has(p.decision.payload.kind))) return true;
    this.dispatcher.markLookedAt(p.decision.targetKey);
    return false;
  }

  private targets(p: Pending): DevicePushTarget[] {
    const { event } = p;
    if (event.source === 'chat' && event.status === 'done' && event.seq !== undefined) {
      const mark = this.chats.get(this.dispatcher.deduplicator.targetKeyFor(event));
      if (mark && mark.seen >= event.seq) return [];
    }
    const inUse = this.o.onPresence || this.o.presence ? null : new Set(this.o.inUse());
    return this.o.devices
      .pushTargets()
      .filter(({ device }) => (p.device === undefined || p.device === device.id) && !inUse?.has(device.id));
  }
}

/** Drops the oldest entries of map beyond max. */
function trim<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}
