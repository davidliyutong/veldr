// Hub push dispatcher (docs/features/53-mobile-pwa.md#notifications):
//   - Decides on Hub agent status events with `AgentPushDeduplicator` (the
//     Hub's own deduplication semantics).
//   - Encrypts per-mobile-device notification previews to each paired device's
//     X25519 push public key via RFC 9180 HPKE Base mode.
//   - Posts STRICTLY ONLY `{ routingId, eventId, ciphertext }` to the relay of
//     the Cloud the hub is configured with and signed in to (`POST /v1/push/relay`);
//     it knows no Cloud address of its own, and sends nothing without one.

import { mapLimit } from '../lib/wait.ts';
import { cloudRequest } from '../lib/cloud-http.ts';
import { createOutboundFetch } from '../lib/outbound.ts';
import { AgentPushDeduplicator, type DedupSuppressReason, type HubAgentStatusEvent } from './dedup.ts';
import { DEFAULT_HPKE_AEAD_ID, type HpkeAeadId } from './hpke.ts';
import {
  assertOpaqueCloudRelayPayload,
  buildCloudPushRelayPayload,
  sanitizeEventId,
  sealPushNotification,
  type AgentPushKind,
  type CloudPushRelayPayload,
  type PushNotificationPayload,
} from './payload.ts';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** How long one relay request may take before it counts as failed. */
export const DEFAULT_RELAY_TIMEOUT_MS = 15_000;

/** Where the hub posts relay requests, and its credentials there. */
export interface PushRelay {
  /** The Cloud's `POST /v1/push/relay` URL, derived from `remote.cloud.url`. */
  readonly url: string;
  /** The hub's Cloud bearer token (`hub-cloud.json`). */
  readonly token: string;
}

/** Paired mobile device push routing & HPKE public key record held by the Hub. */
export interface MobilePushTarget {
  readonly deviceId: string;
  /** Opaque Cloud routingId returned by `POST /v1/push/subscriptions` (never raw Push endpoint). */
  readonly routingId: string;
  /** Base64url 32-byte X25519 HPKE public key exchanged during QR pairing. */
  readonly pushPubkey: string;
}

export interface PreparedDevicePush {
  readonly deviceId: string;
  readonly routingId: string;
  readonly eventId: string;
  /** Strict `{ routingId, eventId, ciphertext }` object sent to Cloud Worker `POST /v1/push/relay`. */
  readonly relayPayload: CloudPushRelayPayload;
}

export type DeviceDeliveryStatus = 'accepted' | 'deduplicated' | 'revoked' | 'disabled' | 'rate_limited' | 'failed';

export interface DeviceDeliveryResult {
  readonly deviceId: string;
  readonly routingId: string;
  readonly eventId: string;
  readonly status: DeviceDeliveryStatus;
  readonly httpStatus?: number;
  readonly errorCode?: string;
  /** True when the Cloud reported the device/subscription is permanently revoked or expired. */
  readonly shouldDisableTarget: boolean;
  readonly relayPayload: CloudPushRelayPayload;
}

export interface DispatchPushResult {
  readonly dispatched: boolean;
  readonly suppressedReason?: DedupSuppressReason | 'no_targets' | 'no_relay' | 'offline';
  readonly eventId?: string;
  readonly targetKey: string;
  readonly deliveries: readonly DeviceDeliveryResult[];
}

/** What decide() made of an event: a notification to deliver, or why not. */
export type PushDecision =
  | { readonly notify: true; readonly targetKey: string; readonly eventId: string; readonly payload: PushNotificationPayload }
  | { readonly notify: false; readonly targetKey: string; readonly eventId?: string; readonly reason: DedupSuppressReason };

export interface HubPushDispatcherOptions {
  /** The configured Cloud's relay and the hub's credentials there; null while
   * no Cloud is configured or the hub is not signed in, and nothing is sent. */
  readonly relay: () => PushRelay | null;
  /** Custom fetch implementation (defaults to global `fetch`). */
  readonly fetchImpl?: FetchLike;
  /** Clock function (defaults to `Date.now`). */
  readonly now?: () => number;
  /** Optional shared deduplicator instance. */
  readonly deduplicator?: AgentPushDeduplicator;
  /** The hub's key of its event ids (dedup.ts eventIdKeyOf), for the
   * deduplicator made without one given. */
  readonly eventIdKey?: Uint8Array;
  /** HPKE AEAD suite (default: AES-256-GCM). */
  readonly aeadId?: HpkeAeadId;
  /** Bounded concurrent relay requests per dispatch (default: 4, max: 16). */
  readonly maxConcurrency?: number;
  /** How long one relay request may take (default DEFAULT_RELAY_TIMEOUT_MS). */
  readonly timeoutMs?: number;
  /** Disable all outbound push relay traffic (--offline). */
  readonly offline?: boolean;
  /** Ends every relay request in flight (the hub shuts down). */
  readonly signal?: AbortSignal;
}

function clampString(value: string, maxLen: number): string {
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Builds the plaintext `PushNotificationPayload` from a notifiable Hub agent status event:
 * codes (kind, agent) and the hub's own names (machine, chat or terminal title), no prose;
 * the phone words the notification in its language. Encrypted with HPKE before leaving
 * the Hub and never visible to Cloud.
 */
export function buildPushNotificationPayload(input: {
  readonly event: HubAgentStatusEvent;
  readonly kind: AgentPushKind;
  readonly eventId: string;
  readonly tag: string;
  readonly timestamp: number;
}): PushNotificationPayload {
  const { event, kind, eventId, tag, timestamp } = input;
  const agentLabel = clampString(event.displayAgent || event.agent || 'agent', 64);
  const location = clampString(event.machineLabel || event.machineId, 64);
  const subjectTitle = event.title ? clampString(event.title, 200) : '';

  return {
    v: 1,
    eventId,
    hubId: event.hubId,
    ...(event.hubName ? { hubName: clampString(event.hubName, 128) } : {}),
    machineId: event.machineId,
    ...(event.machineLabel ? { machineLabel: clampString(event.machineLabel, 128) } : {}),
    kind,
    agent: clampString(event.agent || 'agent', 64),
    ...(event.displayAgent ? { displayAgent: clampString(event.displayAgent, 64) } : {}),
    ...(event.chatId ? { chatId: event.chatId.slice(0, 128) } : {}),
    ...(event.terminal ? { terminal: event.terminal.slice(0, 128) } : {}),
    title: subjectTitle || agentLabel,
    body: clampString(event.detail || (event.hubName ? `${event.hubName} · ${location}` : location), 512),
    tag: tag.slice(0, 160),
    timestamp,
  };
}

/** Encrypts a notification payload for a single paired mobile device and builds its opaque relay payload. */
export async function prepareDevicePush(input: {
  readonly target: MobilePushTarget;
  readonly payload: PushNotificationPayload;
  readonly aeadId?: HpkeAeadId;
  readonly ephemeralIkm?: Uint8Array;
}): Promise<PreparedDevicePush> {
  // Normalize eventId BEFORE sealing so inner payload.eventId, HPKE AEAD AAD
  // and outer relayPayload.eventId always match.
  const eventId = sanitizeEventId(input.payload.eventId);
  const normalizedPayload: PushNotificationPayload = eventId === input.payload.eventId ? input.payload : { ...input.payload, eventId };

  const ciphertext = await sealPushNotification({
    recipientPublicKey: input.target.pushPubkey,
    payload: normalizedPayload,
    aeadId: input.aeadId ?? DEFAULT_HPKE_AEAD_ID,
    ephemeralIkm: input.ephemeralIkm,
  });

  const relayPayload = buildCloudPushRelayPayload({
    routingId: input.target.routingId,
    eventId,
    ciphertext,
  });

  return {
    deviceId: input.target.deviceId,
    routingId: relayPayload.routingId,
    eventId: relayPayload.eventId,
    relayPayload,
  };
}

/**
 * Hub-side E2E encrypted push dispatcher.
 * Deduplicates agent status events, encrypts per-device HPKE payloads, and posts
 * ONLY `{ routingId, eventId, ciphertext }` to the configured Cloud's push relay.
 * A failed request is not retried: the notification is dropped (its event is
 * past), and the eventId stays deduplicated.
 */
export class HubPushDispatcher {
  private readonly relay: () => PushRelay | null;
  private readonly offline: boolean;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly aeadId: HpkeAeadId;
  private readonly maxConcurrency: number;
  private readonly timeoutMs: number;
  private readonly signal?: AbortSignal;
  readonly deduplicator: AgentPushDeduplicator;

  constructor(opts: HubPushDispatcherOptions) {
    this.relay = opts.relay;
    this.offline = Boolean(opts.offline);
    this.fetchImpl = opts.fetchImpl ?? createOutboundFetch({ policy: { kind: 'credentialed', offline: this.offline } });
    this.now = opts.now ?? (() => Date.now());
    this.aeadId = opts.aeadId ?? DEFAULT_HPKE_AEAD_ID;
    this.maxConcurrency = Math.max(1, Math.min(16, opts.maxConcurrency ?? 4));
    this.timeoutMs = Math.max(1, opts.timeoutMs ?? DEFAULT_RELAY_TIMEOUT_MS);
    this.signal = opts.signal;
    this.deduplicator =
      opts.deduplicator ?? new AgentPushDeduplicator({ now: this.now, ...(opts.eventIdKey ? { eventIdKey: opts.eventIdKey } : {}) });
  }

  /** Marks a chat/terminal target as viewed by the user (resets blocked throttle). */
  markLookedAt(targetKey: string): void {
    this.deduplicator.markLookedAt(targetKey);
  }

  /** Decides on an agent status event (synchronously, in the order events
   * happen) and builds its notification's plaintext when it notifies. */
  decide(event: HubAgentStatusEvent): PushDecision {
    const decision = this.deduplicator.evaluate(event);
    if (!decision.shouldNotify) {
      return {
        notify: false,
        targetKey: decision.targetKey,
        reason: decision.reason,
        ...(decision.eventId ? { eventId: decision.eventId } : {}),
      };
    }
    return {
      notify: true,
      targetKey: decision.targetKey,
      eventId: decision.eventId,
      payload: buildPushNotificationPayload({
        event,
        kind: decision.kind,
        eventId: decision.eventId,
        tag: decision.tag,
        timestamp: event.timestamp ?? this.now(),
      }),
    };
  }

  /** Delivers a notification decide() made to targets through the relay. */
  async deliver(decision: PushDecision & { notify: true }, targets: readonly MobilePushTarget[]): Promise<DispatchPushResult> {
    const base = { eventId: decision.eventId, targetKey: decision.targetKey };
    if (this.offline) return { ...base, dispatched: false, suppressedReason: 'offline', deliveries: [] };
    const relay = this.relay();
    if (!relay) return { ...base, dispatched: false, suppressedReason: 'no_relay', deliveries: [] };
    const active = targets.filter((t) => t.routingId.trim() && t.pushPubkey.trim());
    if (active.length === 0) return { ...base, dispatched: false, suppressedReason: 'no_targets', deliveries: [] };
    const deliveries = await mapLimit(active, this.maxConcurrency, (target) => this.deliverSingleTarget(relay, target, decision.payload));
    return { ...base, dispatched: deliveries.some((d) => d.status === 'accepted' || d.status === 'deduplicated'), deliveries };
  }

  /** decide(), then deliver() when the event notifies. */
  async dispatchAgentEvent(event: HubAgentStatusEvent, targets: readonly MobilePushTarget[]): Promise<DispatchPushResult> {
    const decision = this.decide(event);
    if (!decision.notify) {
      return {
        dispatched: false,
        suppressedReason: decision.reason,
        ...(decision.eventId ? { eventId: decision.eventId } : {}),
        targetKey: decision.targetKey,
        deliveries: [],
      };
    }
    return this.deliver(decision, targets);
  }

  private async deliverSingleTarget(
    relay: PushRelay,
    target: MobilePushTarget,
    payload: PushNotificationPayload,
  ): Promise<DeviceDeliveryResult> {
    const prepared = await prepareDevicePush({ target, payload, aeadId: this.aeadId });

    // Belt-and-suspenders zero-knowledge assertion before serializing to network.
    assertOpaqueCloudRelayPayload(prepared.relayPayload);
    const result = (
      status: DeviceDeliveryStatus,
      extra: { httpStatus?: number; errorCode?: string; shouldDisableTarget?: boolean } = {},
    ) => ({
      deviceId: prepared.deviceId,
      routingId: prepared.routingId,
      eventId: prepared.eventId,
      status,
      ...(extra.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
      ...(extra.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
      shouldDisableTarget: extra.shouldDisableTarget ?? false,
      relayPayload: prepared.relayPayload,
    });

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const signal = this.signal ? AbortSignal.any([timeout, this.signal]) : timeout;
    let res: Awaited<ReturnType<typeof cloudRequest>>;
    try {
      // Strictly ONLY { routingId, eventId, ciphertext } is serialized on the wire.
      res = await cloudRequest(
        this.fetchImpl,
        relay.url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${relay.token}` },
          body: JSON.stringify({
            routingId: prepared.relayPayload.routingId,
            eventId: prepared.relayPayload.eventId,
            ciphertext: prepared.relayPayload.ciphertext,
          }),
        },
        signal,
        'relay',
      );
    } catch {
      return result('failed', { errorCode: 'network_error' });
    }

    const bodyJson = res.body;
    if (res.ok) {
      if (
        (bodyJson.routingId !== undefined && bodyJson.routingId !== prepared.relayPayload.routingId) ||
        (bodyJson.eventId !== undefined && bodyJson.eventId !== prepared.relayPayload.eventId) ||
        (bodyJson.accepted !== undefined && bodyJson.accepted !== true)
      )
        return result('failed', { httpStatus: res.status, errorCode: 'invalid_reply' });
      return result(bodyJson?.deduplicated === true ? 'deduplicated' : 'accepted', { httpStatus: res.status });
    }
    // The device log accepts local codes only. Relay prose may contain secrets.
    const errorCode =
      bodyJson.error === 'device_revoked' || bodyJson.error === 'push_subscription_disabled' ? bodyJson.error : `http_${res.status}`;
    if (res.status === 403 && errorCode === 'device_revoked') {
      return result('revoked', { httpStatus: res.status, errorCode, shouldDisableTarget: true });
    }
    if (res.status === 410 || res.status === 404) {
      return result('disabled', { httpStatus: res.status, errorCode, shouldDisableTarget: true });
    }
    return result(res.status === 429 ? 'rate_limited' : 'failed', { httpStatus: res.status, errorCode });
  }
}
