// Hub-side agent notification deduplication reusing existing Hub & UI semantics:
//   - Chat events are the hub's chat watch notes (`plugins/chat/hub/watch.ts`):
//       * Only `blocked` / `done` (plus explicit `approval` / `mention`) notify.
//       * Keyed by `${status}@${seq}`; never emits the same status@seq twice.
//       * Initial snapshot notifies `blocked` only (not pre-existing `done`).
//       * The watch tells only transitions, so the same status at a later
//         sequence number is a later turn and notifies again.
//   - Terminal agent semantics (`plugins/terminals/hub/agents.ts` & `renderer/src/attention/notify.ts`):
//       * Focused or already-seen `done` turns are treated as `idle` (quiet).
//       * Redetected agent after session switch with unchanged status is quiet.
//       * Repeated `blocked` alerts on the same pane/chat are throttled for
//         `REALERT_MS` (10 minutes) until `markLookedAt` resets the window.
//   - Bounded `eventId` deduplication cache (24h TTL, max 4096 entries).
//   - The `eventId` the Cloud sees (the relay's request, the Web Push
//     envelope) names no hub, machine, chat or terminal: with the hub's key
//     (eventIdKey, derived from its identity, so the same across restarts)
//     it is a keyed hash of the event's own name, which the Cloud can
//     neither read nor guess.

import { createHmac, hkdfSync } from 'node:crypto';
import { sanitizeEventId, type AgentPushKind } from './payload.ts';

/** The key of the event ids of a hub, from a secret of its own (its
 * identity's private key): the same across its restarts. */
export function eventIdKeyOf(secret: Uint8Array): Uint8Array {
  return new Uint8Array(hkdfSync('sha256', secret, new Uint8Array(0), 'push event id', 32));
}

/** Re-alert throttle for repeated blocked notifications on the same target (matches renderer/src/attention/notify.ts). */
export const REALERT_MS = 10 * 60_000;

/** Event ID deduplication window (matches cloud/src/core/push.ts PUSH_DEDUP_RETENTION_MS). */
export const EVENT_DEDUP_TTL_MS = 24 * 60 * 60_000;

/** Maximum tracked event IDs and target state entries to keep memory strictly bounded. */
export const MAX_DEDUP_ENTRIES = 4096;

export type RawAgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'approval' | 'mention' | 'error' | (string & {});

export interface HubAgentStatusEvent {
  readonly hubId: string;
  readonly hubName?: string;
  readonly machineId: string;
  readonly machineLabel?: string;
  /** Origin source of the status event. */
  readonly source: 'chat' | 'terminal';
  readonly agent: string;
  readonly displayAgent?: string;
  readonly status: RawAgentStatus;
  /** Chat ID when source === 'chat'. */
  readonly chatId?: string;
  /** Terminal address when source === 'terminal'. */
  readonly terminal?: string;
  /** Monotonic chat sequence number (source === 'chat'). */
  readonly seq?: number;
  /** Terminal reported turn counter (source === 'terminal'). */
  readonly turn?: number;
  /** Human title (chat title or terminal title). */
  readonly title?: string;
  /** Short preview detail (e.g. approval summary or agent status detail). */
  readonly detail?: string;
  /** Explicit override eventId (optional; deterministic eventId is derived when omitted). */
  readonly eventId?: string;
  /** True during the Hub's initial snapshot load of a machine's chat states. */
  readonly initial?: boolean;
  /** True when a terminal agent was redetected on a reopened detect stream with the same status. */
  readonly redetectedSameStatus?: boolean;
  /** True when a client currently has the terminal/chat focused. */
  readonly focused?: boolean;
  /** True when this turn was already marked seen by a client. */
  readonly seen?: boolean;
  /** True when the pane/workspace is muted. */
  readonly muted?: boolean;
  readonly timestamp?: number;
}

export type DedupSuppressReason =
  | 'not_notifiable'
  | 'muted'
  | 'focused_or_seen'
  | 'initial_done_suppressed'
  | 'redetected_quiet'
  | 'same_status_seq'
  | 'blocked_throttled'
  | 'duplicate_event_id';

export type DedupDecision =
  | {
      readonly shouldNotify: true;
      readonly kind: AgentPushKind;
      readonly eventId: string;
      readonly targetKey: string;
      readonly tag: string;
    }
  | {
      readonly shouldNotify: false;
      readonly reason: DedupSuppressReason;
      readonly eventId?: string;
      readonly targetKey: string;
    };

interface ChatTargetState {
  status: string;
  seq: number;
  publishedKey: string;
  updatedAt: number;
}

interface TerminalTargetState {
  agent: string;
  status: string;
  turn: number | null;
  updatedAt: number;
}

function toNotifiableKind(status: RawAgentStatus): AgentPushKind | null {
  switch (status) {
    case 'blocked':
      return 'blocked';
    case 'done':
      return 'done';
    case 'approval':
      return 'approval';
    case 'mention':
      return 'mention';
    default:
      return null;
  }
}

function evictOldest<K, V>(map: Map<K, V>, maxSize: number): void {
  while (map.size > maxSize) {
    const first = map.keys().next();
    if (first.done) break;
    map.delete(first.value);
  }
}

export interface AgentPushDeduplicatorOptions {
  readonly now?: () => number;
  /** The hub's key of its event ids (eventIdKeyOf); without one (tests) an
   * event id is its name. */
  readonly eventIdKey?: Uint8Array;
  readonly realertMs?: number;
  readonly eventTtlMs?: number;
  readonly maxEntries?: number;
}

/**
 * Stateful, bounded deduplicator implementing the Hub's agent notification rules
 * for both chat-host events and terminal-detected agent events.
 */
export class AgentPushDeduplicator {
  private readonly now: () => number;
  private readonly eventIdKey: Uint8Array | undefined;
  private readonly realertMs: number;
  private readonly eventTtlMs: number;
  private readonly maxEntries: number;

  private readonly chatState = new Map<string, ChatTargetState>();
  private readonly termState = new Map<string, TerminalTargetState>();
  private readonly announcedBlockedAt = new Map<string, number>();
  private readonly seenEventIds = new Map<string, number>();

  constructor(opts?: AgentPushDeduplicatorOptions) {
    this.now = opts?.now ?? (() => Date.now());
    this.eventIdKey = opts?.eventIdKey;
    this.realertMs = opts?.realertMs ?? REALERT_MS;
    this.eventTtlMs = opts?.eventTtlMs ?? EVENT_DEDUP_TTL_MS;
    this.maxEntries = Math.max(16, opts?.maxEntries ?? MAX_DEDUP_ENTRIES);
  }

  /** Marks a chat or terminal target as looked at by the user, clearing blocked re-alert throttling. */
  markLookedAt(targetKey: string): void {
    this.announcedBlockedAt.delete(targetKey);
  }

  /** Removes tracked state for a deleted chat or closed terminal. */
  forgetTarget(targetKey: string): void {
    this.chatState.delete(targetKey);
    this.termState.delete(targetKey);
    this.announcedBlockedAt.delete(targetKey);
  }

  /** Returns the canonical target key (`chat:<machine>:<chatId>` or `term:<machine>:<terminal>`). */
  targetKeyFor(ev: Pick<HubAgentStatusEvent, 'source' | 'machineId' | 'chatId' | 'terminal'>): string {
    return ev.source === 'chat' ? `chat:${ev.machineId}:${ev.chatId ?? ''}` : `term:${ev.machineId}:${ev.terminal ?? ''}`;
  }

  /** Computes a deterministic, Cloud-safe `eventId` for a notifiable agent
   * status event: its name, keyed (opaque) with the hub's key. */
  computeEventId(ev: HubAgentStatusEvent, kind: AgentPushKind, nowMs: number): string {
    const name = this.eventName(ev, kind, nowMs);
    if (!this.eventIdKey) return name;
    return `e${createHmac('sha256', this.eventIdKey).update(name).digest('base64url').slice(0, 32)}`;
  }

  /** The event's own name: its hub, session, kind and turn. */
  private eventName(ev: HubAgentStatusEvent, kind: AgentPushKind, nowMs: number): string {
    if (ev.eventId?.trim()) {
      return sanitizeEventId(ev.eventId);
    }
    if (ev.source === 'chat') {
      const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? Math.trunc(ev.seq) : Math.trunc(nowMs);
      return sanitizeEventId(`chat.${ev.hubId}.${ev.machineId}.${ev.chatId ?? 'unknown'}.${kind}.${seq}`);
    }
    // Without a turn the transition's time names it: the Cloud keeps an
    // eventId 24 hours, and a later turn of the terminal must not reuse one.
    const turnPart =
      typeof ev.turn === 'number' && Number.isFinite(ev.turn) && ev.turn > 0 ? `t${Math.trunc(ev.turn)}` : `at${Math.trunc(nowMs)}`;
    return sanitizeEventId(`term.${ev.hubId}.${ev.machineId}.${ev.terminal ?? 'unknown'}.${kind}.${turnPart}`);
  }

  /** Evaluates an agent status event and returns whether it should trigger a push notification. */
  evaluate(ev: HubAgentStatusEvent): DedupDecision {
    const nowMs = ev.timestamp ?? this.now();
    this.pruneExpiredEventIds(nowMs);

    const targetKey = this.targetKeyFor(ev);
    const kind = toNotifiableKind(ev.status);

    // Track non-notifiable transitions (e.g., blocked -> working -> blocked) so a genuine
    // new transition later is recognized cleanly.
    if (!kind) {
      if (ev.source === 'chat') {
        const prev = this.chatState.get(targetKey);
        this.chatState.set(targetKey, {
          status: ev.status,
          seq: ev.seq ?? prev?.seq ?? 0,
          publishedKey: prev?.publishedKey ?? '',
          updatedAt: nowMs,
        });
        evictOldest(this.chatState, this.maxEntries);
      } else {
        this.termState.set(targetKey, {
          agent: ev.agent,
          status: ev.status,
          turn: ev.turn ?? null,
          updatedAt: nowMs,
        });
        evictOldest(this.termState, this.maxEntries);
      }
      return { shouldNotify: false, reason: 'not_notifiable', targetKey };
    }

    if (ev.muted) {
      return { shouldNotify: false, reason: 'muted', targetKey };
    }

    if (kind === 'done' && (ev.focused || ev.seen)) {
      if (ev.source === 'terminal') {
        this.termState.set(targetKey, {
          agent: ev.agent,
          status: 'idle',
          turn: ev.turn ?? null,
          updatedAt: nowMs,
        });
        evictOldest(this.termState, this.maxEntries);
      }
      return { shouldNotify: false, reason: 'focused_or_seen', targetKey };
    }

    if (ev.source === 'chat') {
      const seq = ev.seq ?? 0;
      const old = this.chatState.get(targetKey);
      const publishedKey = `${kind}@${seq}`;
      const later = seq > (old?.seq ?? 0);

      // Update stored latest state regardless of suppression.
      const nextState: ChatTargetState = {
        status: kind,
        seq,
        publishedKey: old?.publishedKey ?? '',
        updatedAt: nowMs,
      };

      if (old?.publishedKey === publishedKey) {
        this.chatState.set(targetKey, nextState);
        return { shouldNotify: false, reason: 'same_status_seq', targetKey };
      }
      if (ev.initial && kind !== 'blocked' && kind !== 'approval') {
        this.chatState.set(targetKey, nextState);
        return { shouldNotify: false, reason: 'initial_done_suppressed', targetKey };
      }
      if (!ev.initial && old && old.status === kind && !later && kind !== 'approval' && kind !== 'mention') {
        this.chatState.set(targetKey, nextState);
        return { shouldNotify: false, reason: 'same_status_seq', targetKey };
      }

      if (kind === 'blocked' && !this.allowBlockedAlert(targetKey, nowMs)) {
        this.chatState.set(targetKey, nextState);
        return { shouldNotify: false, reason: 'blocked_throttled', targetKey };
      }

      const eventId = this.computeEventId(ev, kind, nowMs);
      if (this.isSeenEventId(eventId, nowMs)) {
        this.chatState.set(targetKey, nextState);
        return { shouldNotify: false, reason: 'duplicate_event_id', eventId, targetKey };
      }

      nextState.publishedKey = publishedKey;
      this.chatState.set(targetKey, nextState);
      evictOldest(this.chatState, this.maxEntries);
      this.recordEventId(eventId, nowMs);
      if (kind === 'blocked') this.recordBlockedAlert(targetKey, nowMs);

      return {
        shouldNotify: true,
        kind,
        eventId,
        targetKey,
        tag: `${ev.hubId}|${targetKey}`,
      };
    }

    // Terminal source
    const prev = this.termState.get(targetKey);
    if (ev.redetectedSameStatus) {
      this.termState.set(targetKey, {
        agent: ev.agent,
        status: kind,
        turn: ev.turn ?? null,
        updatedAt: nowMs,
      });
      evictOldest(this.termState, this.maxEntries);
      return { shouldNotify: false, reason: 'redetected_quiet', targetKey };
    }

    const sameTermEvent =
      prev !== undefined && prev.agent === ev.agent && prev.status === kind && (ev.turn === undefined || prev.turn === ev.turn);

    if (sameTermEvent && kind !== 'approval' && kind !== 'mention') {
      return { shouldNotify: false, reason: 'same_status_seq', targetKey };
    }

    if (kind === 'blocked' && !this.allowBlockedAlert(targetKey, nowMs)) {
      this.termState.set(targetKey, {
        agent: ev.agent,
        status: kind,
        turn: ev.turn ?? null,
        updatedAt: nowMs,
      });
      evictOldest(this.termState, this.maxEntries);
      return { shouldNotify: false, reason: 'blocked_throttled', targetKey };
    }

    const eventId = this.computeEventId(ev, kind, nowMs);
    if (this.isSeenEventId(eventId, nowMs)) {
      return { shouldNotify: false, reason: 'duplicate_event_id', eventId, targetKey };
    }

    this.termState.set(targetKey, {
      agent: ev.agent,
      status: kind,
      turn: ev.turn ?? null,
      updatedAt: nowMs,
    });
    evictOldest(this.termState, this.maxEntries);
    this.recordEventId(eventId, nowMs);
    if (kind === 'blocked') this.recordBlockedAlert(targetKey, nowMs);

    return {
      shouldNotify: true,
      kind,
      eventId,
      targetKey,
      tag: `${ev.hubId}|${targetKey}`,
    };
  }

  private allowBlockedAlert(targetKey: string, nowMs: number): boolean {
    const last = this.announcedBlockedAt.get(targetKey);
    return last === undefined || nowMs - last >= this.realertMs;
  }

  private recordBlockedAlert(targetKey: string, nowMs: number): void {
    this.announcedBlockedAt.delete(targetKey);
    this.announcedBlockedAt.set(targetKey, nowMs);
    evictOldest(this.announcedBlockedAt, this.maxEntries);
  }

  private isSeenEventId(eventId: string, nowMs: number): boolean {
    const exp = this.seenEventIds.get(eventId);
    if (exp === undefined) return false;
    if (exp <= nowMs) {
      this.seenEventIds.delete(eventId);
      return false;
    }
    return true;
  }

  private recordEventId(eventId: string, nowMs: number): void {
    this.seenEventIds.delete(eventId);
    this.seenEventIds.set(eventId, nowMs + this.eventTtlMs);
    evictOldest(this.seenEventIds, this.maxEntries);
  }

  private pruneExpiredEventIds(nowMs: number): void {
    for (const [id, exp] of this.seenEventIds) {
      if (exp <= nowMs) this.seenEventIds.delete(id);
      else break; // insertion order is monotonic by expiration
    }
  }
}
