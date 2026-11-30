// Hub Push Dispatcher (PLAN.md §8.4):
//   - Consumes Hub agent status events using `AgentPushDeduplicator` (reusing
//     existing Hub deduplication semantics).
//   - Encrypts per-mobile-device notification previews with each paired device's
//     pairing-exchanged X25519 push public key via RFC 9180 HPKE Base mode.
//   - Builds BOTH the encrypted Cloud relay payload (`{ routingId, eventId, ciphertext }`)
//     AND iOS/iPadOS 18.4+ Declarative Web Push generic fallback metadata.
//   - Posts STRICTLY ONLY `{ routingId, eventId, ciphertext }` to the Cloud Worker
//     push relay (`POST /v1/push/relay`) — guaranteeing zero plaintext leakage.

import { DOMAIN } from '../lib/brand.ts';
import { AgentPushDeduplicator, type DedupSuppressReason, type HubAgentStatusEvent } from './dedup.ts';
import { DEFAULT_HPKE_AEAD_ID, type HpkeAeadId } from './hpke.ts';
import {
  assertOpaqueCloudRelayPayload,
  buildCloudPushRelayPayload,
  buildDeclarativeWebPushFallback,
  sanitizeEventId,
  sealPushNotification,
  type AgentPushKind,
  type CloudPushRelayPayload,
  type DeclarativeWebPushFallback,
  type PushNotificationPayload,
} from './payload.ts';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Paired mobile device push routing & HPKE public key record held by the Hub. */
export interface MobilePushTarget {
  readonly deviceId: string;
  /** Opaque Cloud routingId returned by `POST /v1/push/subscriptions` (never raw Push endpoint). */
  readonly routingId: string;
  /** Base64url 32-byte X25519 HPKE public key exchanged during QR pairing. */
  readonly pushPubkey: string;
  readonly enabled?: boolean;
}

export interface PreparedDevicePush {
  readonly deviceId: string;
  readonly routingId: string;
  readonly eventId: string;
  /** Strict `{ routingId, eventId, ciphertext }` object sent to Cloud Worker `POST /v1/push/relay`. */
  readonly relayPayload: CloudPushRelayPayload;
  /** iOS/iPadOS 18.4+ Declarative Web Push generic fallback metadata (zero plaintext). */
  readonly declarativeFallback: DeclarativeWebPushFallback;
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
  readonly declarativeFallback: DeclarativeWebPushFallback;
}

export interface DispatchPushResult {
  readonly dispatched: boolean;
  readonly suppressedReason?: DedupSuppressReason | 'no_targets';
  readonly eventId?: string;
  readonly targetKey: string;
  readonly deliveries: readonly DeviceDeliveryResult[];
}

export interface HubPushDispatcherOptions {
  /** Cloud Worker push relay endpoint URL (defaults to `https://api.<DOMAIN>/v1/push/relay`). */
  readonly cloudRelayUrl?: string;
  /** Static Bearer token for Cloud Worker auth (or provide `getAuthHeaders`). */
  readonly authToken?: string;
  /** Dynamic header provider for Cloud Worker requests. */
  readonly getAuthHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
  /** Custom fetch implementation (defaults to global `fetch`). */
  readonly fetchImpl?: FetchLike;
  /** Clock function (defaults to `Date.now`). */
  readonly now?: () => number;
  /** App navigate URL embedded in iOS 18.4+ declarative fallback metadata. */
  readonly navigateUrl?: string;
  /** Optional shared deduplicator instance. */
  readonly deduplicator?: AgentPushDeduplicator;
  /** HPKE AEAD suite (default: AES-256-GCM). */
  readonly aeadId?: HpkeAeadId;
  /** Bounded concurrent relay requests per dispatch (default: 4, max: 16). */
  readonly maxConcurrency?: number;
}

function clampString(value: string, maxLen: number): string {
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`;
}

/**
 * Builds the plaintext `PushNotificationPayload` from a notifiable Hub agent status event.
 * This plaintext is encrypted with HPKE before leaving the Hub and is never visible to Cloud.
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
  const subjectTitle = event.title ? clampString(event.title, 120) : '';

  const title = clampString(subjectTitle ? `${agentLabel}: ${subjectTitle}` : `${agentLabel} (${location})`, 200);
  const body = clampString(event.detail || (event.hubName ? `${event.hubName} · ${location} · ${kind}` : `${location} · ${kind}`), 512);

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
    title,
    body,
    tag: tag.slice(0, 160),
    timestamp,
  };
}

/**
 * Encrypts a notification payload for a single paired mobile device and constructs
 * BOTH the opaque Cloud relay payload and the iOS 18.4+ declarative fallback metadata.
 */
export async function prepareDevicePush(input: {
  readonly target: MobilePushTarget;
  readonly payload: PushNotificationPayload;
  readonly aeadId?: HpkeAeadId;
  readonly navigateUrl?: string;
  readonly appBadge?: number;
  readonly ephemeralIkm?: Uint8Array;
}): Promise<PreparedDevicePush> {
  // Normalize eventId BEFORE sealing so inner payload.eventId, HPKE AEAD AAD,
  // outer relayPayload.eventId, and declarativeFallback.data.eventId always match.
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

  const declarativeFallback = buildDeclarativeWebPushFallback({
    eventId,
    ciphertext: relayPayload.ciphertext,
    navigateUrl: input.navigateUrl,
    appBadge: input.appBadge,
  });

  return {
    deviceId: input.target.deviceId,
    routingId: relayPayload.routingId,
    eventId: relayPayload.eventId,
    relayPayload,
    declarativeFallback,
  };
}

/**
 * Hub-side E2E encrypted push dispatcher.
 * Deduplicates agent status events, encrypts per-device HPKE payloads, and posts
 * ONLY `{ routingId, eventId, ciphertext }` to the Cloud Worker push relay.
 */
export class HubPushDispatcher {
  private readonly cloudRelayUrl: string;
  private readonly authToken?: string;
  private readonly getAuthHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
  private readonly fetchImpl: FetchLike;
  private readonly now: () => number;
  private readonly navigateUrl: string;
  private readonly aeadId: HpkeAeadId;
  private readonly maxConcurrency: number;
  readonly deduplicator: AgentPushDeduplicator;

  constructor(opts?: HubPushDispatcherOptions) {
    this.cloudRelayUrl = opts?.cloudRelayUrl ?? `https://api.${DOMAIN}/v1/push/relay`;
    this.authToken = opts?.authToken;
    this.getAuthHeaders = opts?.getAuthHeaders;
    this.fetchImpl = opts?.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.now = opts?.now ?? (() => Date.now());
    this.navigateUrl = opts?.navigateUrl ?? `https://${DOMAIN}/`;
    this.aeadId = opts?.aeadId ?? DEFAULT_HPKE_AEAD_ID;
    this.maxConcurrency = Math.max(1, Math.min(16, opts?.maxConcurrency ?? 4));
    this.deduplicator = opts?.deduplicator ?? new AgentPushDeduplicator({ now: this.now });
  }

  /** Marks a chat/terminal target as viewed by the user (resets blocked throttle). */
  markLookedAt(targetKey: string): void {
    this.deduplicator.markLookedAt(targetKey);
  }

  /** Evaluates an agent status event and dispatches per-device HPKE push payloads to Cloud. */
  async dispatchAgentEvent(
    event: HubAgentStatusEvent,
    targets: readonly MobilePushTarget[],
    opts?: { readonly appBadge?: number },
  ): Promise<DispatchPushResult> {
    const decision = this.deduplicator.evaluate(event);
    if (!decision.shouldNotify) {
      return {
        dispatched: false,
        suppressedReason: decision.reason,
        eventId: decision.eventId,
        targetKey: decision.targetKey,
        deliveries: [],
      };
    }

    const activeTargets = targets.filter((t) => t.enabled !== false && t.routingId.trim() && t.pushPubkey.trim());
    if (activeTargets.length === 0) {
      return {
        dispatched: false,
        suppressedReason: 'no_targets',
        eventId: decision.eventId,
        targetKey: decision.targetKey,
        deliveries: [],
      };
    }

    const payload = buildPushNotificationPayload({
      event,
      kind: decision.kind,
      eventId: decision.eventId,
      tag: decision.tag,
      timestamp: event.timestamp ?? this.now(),
    });

    const deliveries = await this.deliverWithBoundedConcurrency(activeTargets, payload, opts?.appBadge);
    const anyAccepted = deliveries.some((d) => d.status === 'accepted' || d.status === 'deduplicated');

    return {
      dispatched: anyAccepted,
      eventId: decision.eventId,
      targetKey: decision.targetKey,
      deliveries,
    };
  }

  private async deliverWithBoundedConcurrency(
    targets: readonly MobilePushTarget[],
    payload: PushNotificationPayload,
    appBadge?: number,
  ): Promise<DeviceDeliveryResult[]> {
    const results: DeviceDeliveryResult[] = new Array(targets.length);
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < targets.length) {
        const idx = nextIndex++;
        const target = targets[idx]!;
        results[idx] = await this.deliverSingleTarget(target, payload, appBadge);
      }
    };

    const workers = Array.from({ length: Math.min(this.maxConcurrency, targets.length) }, () => worker());
    await Promise.all(workers);
    return results;
  }

  private async deliverSingleTarget(
    target: MobilePushTarget,
    payload: PushNotificationPayload,
    appBadge?: number,
  ): Promise<DeviceDeliveryResult> {
    const prepared = await prepareDevicePush({
      target,
      payload,
      aeadId: this.aeadId,
      navigateUrl: this.navigateUrl,
      appBadge,
    });

    // Belt-and-suspenders zero-knowledge assertion before serializing to network.
    assertOpaqueCloudRelayPayload(prepared.relayPayload);

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }
    if (this.getAuthHeaders) {
      const extra = await this.getAuthHeaders();
      for (const [k, v] of Object.entries(extra)) {
        headers[k] = v;
      }
    }

    let res: Response;
    try {
      // Strictly ONLY { routingId, eventId, ciphertext } is serialized on the wire.
      res = await this.fetchImpl(this.cloudRelayUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          routingId: prepared.relayPayload.routingId,
          eventId: prepared.relayPayload.eventId,
          ciphertext: prepared.relayPayload.ciphertext,
        }),
      });
    } catch {
      return {
        deviceId: prepared.deviceId,
        routingId: prepared.routingId,
        eventId: prepared.eventId,
        status: 'failed',
        errorCode: 'network_error',
        shouldDisableTarget: false,
        relayPayload: prepared.relayPayload,
        declarativeFallback: prepared.declarativeFallback,
      };
    }

    let bodyJson: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        bodyJson = parsed as Record<string, unknown>;
      }
    } catch {
      // Non-JSON response handled via status code below.
    }

    if (res.status >= 200 && res.status < 300) {
      const deduplicated = bodyJson?.deduplicated === true;
      return {
        deviceId: prepared.deviceId,
        routingId: prepared.routingId,
        eventId: prepared.eventId,
        status: deduplicated ? 'deduplicated' : 'accepted',
        httpStatus: res.status,
        shouldDisableTarget: false,
        relayPayload: prepared.relayPayload,
        declarativeFallback: prepared.declarativeFallback,
      };
    }

    const errorCode = typeof bodyJson?.error === 'string' ? bodyJson.error : `http_${res.status}`;
    if (res.status === 403 && errorCode === 'device_revoked') {
      return {
        deviceId: prepared.deviceId,
        routingId: prepared.routingId,
        eventId: prepared.eventId,
        status: 'revoked',
        httpStatus: res.status,
        errorCode,
        shouldDisableTarget: true,
        relayPayload: prepared.relayPayload,
        declarativeFallback: prepared.declarativeFallback,
      };
    }
    if (res.status === 410 || res.status === 404) {
      return {
        deviceId: prepared.deviceId,
        routingId: prepared.routingId,
        eventId: prepared.eventId,
        status: 'disabled',
        httpStatus: res.status,
        errorCode,
        shouldDisableTarget: true,
        relayPayload: prepared.relayPayload,
        declarativeFallback: prepared.declarativeFallback,
      };
    }
    if (res.status === 429) {
      return {
        deviceId: prepared.deviceId,
        routingId: prepared.routingId,
        eventId: prepared.eventId,
        status: 'rate_limited',
        httpStatus: res.status,
        errorCode,
        shouldDisableTarget: false,
        relayPayload: prepared.relayPayload,
        declarativeFallback: prepared.declarativeFallback,
      };
    }

    return {
      deviceId: prepared.deviceId,
      routingId: prepared.routingId,
      eventId: prepared.eventId,
      status: 'failed',
      httpStatus: res.status,
      errorCode,
      shouldDisableTarget: false,
      relayPayload: prepared.relayPayload,
      declarativeFallback: prepared.declarativeFallback,
    };
  }
}
