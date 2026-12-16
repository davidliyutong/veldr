// Browser RTCPeerConnection L0 Transport adapter (PLAN.md §6.2, §8.3, §8.4).
//
// Features:
//   - Creates 3 ordered, reliable DataChannels matching hublink lanes (`control`, `events`, `bulk`).
//   - Exchanges SDP offer/answer and trickle ICE candidates through the Cloud Worker
//     signaling WebSocket (`/v1/signal/:hubId?ticket=...`) with short-lived TURN credentials.
//   - Maintains the <=5-minute Cloud discovery session lease (`POST /v1/leases/:id/renew`):
//     Cloud revoking the device, its pairing or the account tears the transport down as
//     revoked (`onRevoked`); a lease that lapsed (a phone asleep past its expiry) or that
//     cannot be renewed ends it as an ordinary drop, the caller then asks for a new ticket.
//     Closing the transport revokes its lease on Cloud (best effort).
//   - Handles per-lane backpressure via DataChannel `bufferedAmount` & `bufferedamountlow`.
//   - Supports in-process ICE restart (`iceRestart()`) without resetting Noise or upper sessions,
//     tried once when the connection stays `disconnected`: while the signaling socket is open
//     it renegotiates, else (or when the restart does not reconnect in time) the transport ends.

import { CloudApiError, type CloudSessionLease, type MobileCloudClient } from '../auth/cloudClient.ts';
import {
  LaneReceiver,
  LANE_CLASSES,
  MIN_MAX_MESSAGE,
  MobileTransportError,
  type Lane,
  type LaneClass,
  type Transport,
} from './transport.ts';
import { binaryFrame, closeBrowserSocket, defaultWebSocketFactory, type BrowserWebSocketLike, type WebSocketFactory } from './wss.ts';

/** Hard upper bound for cloud-discovered session lease TTL (PLAN.md §8.3). */
export const MAX_LEASE_TTL_MS = 5 * 60_000;

/** What Cloud answers a lease renewal (or a ticket) with when it revoked
 * this phone's access to the Hub: the device, its pairing or the account
 * (`cloud/src/core/leases.ts`). Anything else ends the transport as a drop. */
export const CLOUD_REVOCATION_CODES: ReadonlySet<string> = new Set(['device_revoked', 'pairing_revoked', 'account_disabled']);

/** How long the connection may stay `disconnected` before an ICE restart. */
const DEFAULT_ICE_RESTART_AFTER_MS = 3_000;
/** How long an ICE restart has to connect again before the transport ends. */
const DEFAULT_ICE_RESTART_TIMEOUT_MS = 10_000;

export interface BrowserDataChannelLike {
  readonly label: string;
  readonly readyState: string;
  readonly bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onbufferedamountlow: ((ev: unknown) => void) | null;
  send(data: ArrayBuffer | ArrayBufferView): void;
  close(): void;
}

export interface BrowserPeerConnectionLike {
  readonly connectionState?: string;
  readonly iceConnectionState?: string;
  readonly sctp?: { readonly maxMessageSize?: number } | null;
  onicecandidate: ((ev: { candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null } | null }) => void) | null;
  onconnectionstatechange: ((ev: unknown) => void) | null;
  oniceconnectionstatechange: ((ev: unknown) => void) | null;
  createDataChannel(label: string, init?: { ordered?: boolean }): BrowserDataChannelLike;
  createOffer(options?: { iceRestart?: boolean }): Promise<{ type?: string; sdp?: string }>;
  setLocalDescription(desc: { type: string; sdp?: string }): Promise<void>;
  setRemoteDescription(desc: { type: string; sdp?: string }): Promise<void>;
  addIceCandidate(candidate: { candidate: string; sdpMid?: string | null; sdpMLineIndex?: number | null }): Promise<void>;
  close(): void;
}

export type PeerConnectionFactory = (config: {
  iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }>;
}) => BrowserPeerConnectionLike;

export interface BrowserWebRtcConnectOptions {
  readonly cloud: MobileCloudClient;
  readonly signal?: AbortSignal;
  readonly hubId: string;
  readonly deviceId: string;
  readonly sessionId?: string;
  readonly requirePairing?: boolean;
  readonly leaseTtlMs?: number;
  readonly leaseRenewRatio?: number;
  readonly connectTimeoutMs?: number;
  readonly highWaterMark?: number;
  readonly lowWaterMark?: number;
  readonly stunUrls?: readonly string[];
  readonly createPeerConnection?: PeerConnectionFactory;
  readonly createWebSocket?: WebSocketFactory;
  readonly onLeaseRenewed?: (lease: CloudSessionLease) => void;
  readonly onRevoked?: (reason: string) => void;
  /** How long `disconnected` lasts before an ICE restart. Default: 3 s. */
  readonly iceRestartAfterMs?: number;
  /** How long an ICE restart has to connect again. Default: 10 s. */
  readonly iceRestartTimeoutMs?: number;
}

export interface BrowserWebRtcTransport extends Transport {
  readonly kind: 'rtc';
  readonly sessionId: string;
  readonly leaseId: string | null;
  readonly leaseExpiresAt: number | null;
  readonly leaseRenewedCount: number;
  /** Triggers an in-place ICE restart without closing the L0 Transport or resetting Noise IK. */
  iceRestart(): Promise<void>;
  /** Forces an immediate session lease renewal check against Cloud. */
  renewLeaseNow(): Promise<CloudSessionLease | null>;
}

const DEFAULT_HIGH_WATER = 512 * 1024;
const DEFAULT_LOW_WATER = 128 * 1024;
const DEFAULT_CONNECT_TIMEOUT_MS = 25_000;
const WS_OPEN = 1;

/**
 * Builds Safari/Chrome/Firefox-compliant `RTCIceServer` entries from optional
 * caller STUN URLs and Cloud-issued ICE/TURN credentials:
 *   - `stun:` / `stuns:` URIs go into a credential-free entry (avoiding Safari
 *     `InvalidAccessError` on empty username/credential).
 *   - `turn:` / `turns:` URIs are included only when both `username` and
 *     `credential` are non-empty strings.
 */
export function buildBrowserIceServers(
  stunUrls: readonly string[] | undefined,
  turn: { readonly urls: readonly string[]; readonly username: string; readonly credential: string },
): Array<{ urls: string[]; username?: string; credential?: string }> {
  const stuns: string[] = [];
  const turns: string[] = [];
  const seen = new Set<string>();

  const pushUrl = (raw: string) => {
    const u = raw.trim();
    if (!u || seen.has(u)) return;
    seen.add(u);
    if (/^stuns?:/i.test(u)) stuns.push(u);
    else if (/^turns?:/i.test(u)) turns.push(u);
  };

  for (const u of stunUrls ?? []) pushUrl(u);
  for (const u of turn.urls) pushUrl(u);

  const out: Array<{ urls: string[]; username?: string; credential?: string }> = [];
  if (stuns.length > 0) {
    out.push({ urls: stuns });
  }
  const username = turn.username.trim();
  const credential = turn.credential.trim();
  if (turns.length > 0 && username && credential) {
    out.push({ urls: turns, username, credential });
  }
  return out;
}

function randomSessionId(): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return `rtc_${hex}`;
}

function defaultPeerConnectionFactory(config: {
  iceServers: Array<{ urls: string | string[]; username?: string; credential?: string }>;
}): BrowserPeerConnectionLike {
  if (typeof RTCPeerConnection === 'undefined') {
    throw new MobileTransportError('webrtc_unavailable', 'Browser RTCPeerConnection is unavailable');
  }
  return new RTCPeerConnection(config as RTCConfiguration) as unknown as BrowserPeerConnectionLike;
}

type Timer = ReturnType<typeof setTimeout>;
type Restart = { kind: 'restarting'; timer: Timer };
type Connection =
  | { kind: 'connecting'; waiting: Set<LaneClass>; resolve(t: BrowserWebRtcTransport): void; reject(error: unknown): void; timer?: Timer }
  | { kind: 'open' }
  | { kind: 'disconnected'; timer: Timer }
  | Restart
  | { kind: 'closed' };

type Candidate = { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null };
type Offer = { kind: 'creating' | 'publishing'; owner?: Restart; local: Candidate[]; remote: Candidate[]; result: Promise<void> };
type Negotiation = { kind: 'idle' } | Offer | { kind: 'sent' | 'answering'; remote: Candidate[] } | { kind: 'stable' };

/**
 * Opens a browser WebRTC L0 Transport (`kind: 'rtc'`) with 3 ordered DataChannels
 * (`control`, `events`, `bulk`) signaled via Cloud Worker DO + automatic <=5-minute
 * session lease renewal.
 */
export async function connectBrowserWebRtcTransport(opts: BrowserWebRtcConnectOptions): Promise<BrowserWebRtcTransport> {
  opts.signal?.throwIfAborted();
  const requestedLeaseTtl = Math.min(opts.leaseTtlMs ?? MAX_LEASE_TTL_MS, MAX_LEASE_TTL_MS);
  const ticketRes = await opts.cloud.issueClientSignalingTicket(
    {
      hubId: opts.hubId,
      deviceId: opts.deviceId,
      requirePairing: opts.requirePairing,
      leaseTtlMs: requestedLeaseTtl,
    },
    opts.signal,
  );

  const sessionId = opts.sessionId ?? randomSessionId();

  const highWater = Math.max(MIN_MAX_MESSAGE, opts.highWaterMark ?? DEFAULT_HIGH_WATER);
  const lowWater = Math.min(highWater >> 1, opts.lowWaterMark ?? DEFAULT_LOW_WATER);
  const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const renewRatio = Math.max(0.2, Math.min(0.85, opts.leaseRenewRatio ?? 0.6));

  let lease = ticketRes.lease?.lease;
  const leaseId = lease?.id ?? null;
  const releaseLease = () => {
    if (leaseId) void opts.cloud.revokeSessionLease(leaseId).catch(() => {});
  };
  let peer: BrowserPeerConnectionLike | undefined;
  let ws: BrowserWebSocketLike;
  const channels = {} as Record<LaneClass, BrowserDataChannelLike>;
  const closePeer = () => {
    for (const dc of Object.values(channels)) {
      try {
        dc.close();
      } catch {
        /* Keep closing the other lanes. */
      }
    }
    try {
      peer?.close();
    } catch {
      /* Already closed. */
    }
  };
  let iceServers: ReturnType<typeof buildBrowserIceServers>;
  try {
    opts.signal?.throwIfAborted();
    const signalUrl = opts.cloud.signalingWebSocketUrl(opts.hubId, ticketRes.ticket);
    iceServers = buildBrowserIceServers(opts.stunUrls, ticketRes.turn);
    peer = (opts.createPeerConnection ?? defaultPeerConnectionFactory)({ iceServers });
    for (const laneName of LANE_CLASSES) {
      const dc = peer.createDataChannel(laneName, { ordered: true });
      channels[laneName] = dc;
      dc.binaryType = 'arraybuffer';
      dc.bufferedAmountLowThreshold = lowWater;
    }
    ws = (opts.createWebSocket ?? defaultWebSocketFactory)(signalUrl);
  } catch (err) {
    releaseLease();
    closePeer();
    throw err;
  }

  const pc = peer;
  let phase: Connection;
  let negotiation: Negotiation = { kind: 'idle' };
  const localCandStats = { host: 0, srflx: 0, relay: 0 };
  const remoteCandStats = { host: 0, srflx: 0, relay: 0 };
  const hasTurn = iceServers.some((s) => Boolean(s.username && s.credential));

  const countCandidateType = (cand: string, stats: { host: number; srflx: number; relay: number }) => {
    const m = /\btyp\s+(host|srflx|relay)\b/i.exec(cand);
    if (!m) return;
    const kind = m[1]!.toLowerCase();
    if (kind === 'host') stats.host++;
    else if (kind === 'srflx') stats.srflx++;
    else if (kind === 'relay') stats.relay++;
  };

  const formatDiag = (base: string): string => {
    const answerReceived = negotiation.kind === 'answering' || negotiation.kind === 'stable';
    const iceState = pc.iceConnectionState ?? 'unknown';
    const localSummary = `${localCandStats.host}h/${localCandStats.srflx}s/${localCandStats.relay}r`;
    const remoteSummary = `${remoteCandStats.host}h/${remoteCandStats.srflx}s/${remoteCandStats.relay}r`;
    const turnLabel = hasTurn ? 'yes' : ticketRes.turn.fallbackReason ? `no:${ticketRes.turn.fallbackReason}` : 'no';
    return `${base} (ice=${iceState}, ans=${answerReceived ? 'yes' : 'no'}, turn=${turnLabel}, local=${localSummary}, remote=${remoteSummary})`;
  };
  const leaseToken: string | null = ticketRes.lease?.leaseToken ?? null;
  let leaseTtlMs: number = Math.min(ticketRes.lease?.ttlMs ?? requestedLeaseTtl, MAX_LEASE_TTL_MS);
  let renewal: { controller: AbortController; result: Promise<CloudSessionLease | null> } | undefined;
  let leaseTimer: Timer | undefined;
  const iceRestartAfterMs = opts.iceRestartAfterMs ?? DEFAULT_ICE_RESTART_AFTER_MS;
  const iceRestartTimeoutMs = opts.iceRestartTimeoutMs ?? DEFAULT_ICE_RESTART_TIMEOUT_MS;

  const closeListeners = new Set<(reason: string) => void>();
  const lanes = {} as Record<LaneClass, Lane>;
  const releaseLanes: Array<() => void> = [];
  const transition = (next: Connection) => {
    if ('timer' in phase) clearTimeout(phase.timer);
    if (phase.kind === 'connecting') opts.signal?.removeEventListener('abort', onAbort);
    phase = next;
  };
  const onAbort = () => tearDown('aborted', false, opts.signal?.reason);
  const tearDown = (reason: string, notifyRevoked = false, failure?: unknown) => {
    if (phase.kind === 'closed') return;
    const previous = phase;
    transition({ kind: 'closed' });
    negotiation = { kind: 'idle' };
    clearTimeout(leaseTimer);
    renewal?.controller.abort();
    pc.onicecandidate = pc.onconnectionstatechange = pc.oniceconnectionstatechange = null;
    closeBrowserSocket(ws, reason);
    for (const release of releaseLanes) release();
    closePeer();
    if (previous.kind === 'connecting') {
      previous.reject(failure ?? new MobileTransportError(notifyRevoked ? 'device_revoked' : 'rtc_connect_failed', reason));
    }
    if (notifyRevoked) {
      opts.onRevoked?.(reason);
    } else {
      // The lease ends with the transport; Cloud keeps it no longer than its TTL anyway.
      releaseLease();
    }
    const list = [...closeListeners];
    closeListeners.clear();
    for (const fn of list) fn(reason);
  };

  const sendSignal = (payload: Record<string, unknown>) => {
    if (phase.kind === 'closed' || ws.readyState !== WS_OPEN) return;
    ws.send(JSON.stringify(payload));
  };

  const renewLeaseNow = (): Promise<CloudSessionLease | null> => {
    if (phase.kind === 'closed' || !leaseId || !leaseToken) return Promise.resolve(null);
    if (renewal) return renewal.result;
    clearTimeout(leaseTimer);
    const controller = new AbortController();
    if (lease) leaseTimer = setTimeout(() => tearDown('lease_expired'), Math.max(0, lease.expiresAt - Date.now()));
    const result = renew(leaseId, leaseToken, controller.signal).finally(() => {
      renewal = undefined;
    });
    renewal = { controller, result };
    return result;
  };
  async function renew(id: string, token: string, signal: AbortSignal): Promise<CloudSessionLease | null> {
    try {
      const renewed = await opts.cloud.renewSessionLease(id, token, leaseTtlMs, signal);
      if (phase.kind === 'closed') return null;
      lease = renewed.lease;
      leaseTtlMs = Math.min(renewed.ttlMs, MAX_LEASE_TTL_MS);
      opts.onLeaseRenewed?.(renewed.lease);
      scheduleLeaseRenewal();
      return renewed.lease;
    } catch (err) {
      if (phase.kind === 'closed') return null;
      if (err instanceof CloudApiError && CLOUD_REVOCATION_CODES.has(err.code)) {
        tearDown(err.code, true);
        return null;
      }
      // The lease lapsed (Cloud answers 410 lease_expired after a phone slept
      // past its expiry) or cannot be renewed: an ordinary drop, after which
      // the caller asks for a new ticket and lease.
      if (err instanceof CloudApiError && err.status >= 400 && err.status < 500 && err.status !== 429) {
        tearDown(err.code === 'lease_expired' ? 'lease_expired' : `lease_${err.code}`);
        return null;
      }
      // Transient error: if past expiry, tear down; otherwise retry shortly.
      if (lease && Date.now() >= lease.expiresAt) {
        tearDown('lease_expired');
        return null;
      }
      scheduleLeaseRenewal(5000);
      return null;
    }
  }

  function scheduleLeaseRenewal(delay = Math.max(1_000, Math.min(Math.floor(leaseTtlMs * renewRatio), MAX_LEASE_TTL_MS - 10_000))) {
    if (phase.kind === 'closed' || !leaseId || !leaseToken) return;
    clearTimeout(leaseTimer);
    leaseTimer = setTimeout(
      () => {
        if (lease && Date.now() >= lease.expiresAt) tearDown('lease_expired');
        else void renewLeaseNow();
      },
      lease ? Math.min(delay, Math.max(0, lease.expiresAt - Date.now())) : delay,
    );
  }

  const getMaxMessage = (): number => {
    const sctpMax = pc.sctp?.maxMessageSize;
    if (typeof sctpMax === 'number' && Number.isFinite(sctpMax) && sctpMax >= MIN_MAX_MESSAGE) {
      return Math.floor(sctpMax);
    }
    return MIN_MAX_MESSAGE;
  };

  for (const laneName of LANE_CLASSES) {
    const dc = channels[laneName];

    const inbox = new LaneReceiver(() => tearDown('pre_handler_overflow'));
    const drainListeners = new Set<() => void>();
    releaseLanes.push(() => {
      dc.onopen = dc.onmessage = dc.onclose = dc.onerror = dc.onbufferedamountlow = null;
      inbox.close();
      drainListeners.clear();
    });
    let paused = false;

    dc.onbufferedamountlow = () => {
      if (phase.kind === 'closed' || !paused) return;
      paused = false;
      for (const fn of [...drainListeners]) fn();
    };

    dc.onmessage = (ev) => {
      if (phase.kind === 'closed') return;
      const bytes = binaryFrame(ev.data);
      if (!bytes) {
        tearDown(`non_binary_frame_on_${laneName}`);
        return;
      }
      inbox.push(bytes);
    };

    dc.onopen = () => {
      if (phase.kind !== 'connecting') return;
      phase.waiting.delete(laneName);
      if (phase.waiting.size) return;
      const opening = phase;
      transition({ kind: 'open' });
      scheduleLeaseRenewal();
      opening.resolve(transport);
    };
    dc.onclose = () => tearDown(`datachannel_${laneName}_closed`);
    dc.onerror = () => tearDown(`datachannel_${laneName}_error`);

    lanes[laneName] = {
      send(msg: Uint8Array): boolean {
        if (phase.kind === 'closed' || dc.readyState !== 'open') return false;
        const limit = getMaxMessage();
        if (msg.byteLength > limit) {
          throw new MobileTransportError('message_too_large', `Message ${msg.byteLength} exceeds maxMessage ${limit}`);
        }
        dc.send(msg);
        if (dc.bufferedAmount >= highWater) {
          paused = true;
          return false;
        }
        return true;
      },
      onDrain(fn) {
        if (phase.kind !== 'closed') drainListeners.add(fn);
      },
      onMessage: inbox.onMessage,
    };
  }

  const emitLocalIce = (cand: Candidate) => sendSignal({ type: 'ice', sessionId, ...cand });
  const applyRemoteIce = (cand: Candidate) => {
    void pc.addIceCandidate(cand).catch(() => {
      // Ignore stale trickle ICE candidates.
    });
  };

  pc.onicecandidate = ({ candidate }) => {
    if (phase.kind === 'closed' || !candidate?.candidate) return;
    countCandidateType(candidate.candidate, localCandStats);
    const cand = { candidate: candidate.candidate, sdpMid: candidate.sdpMid ?? null, sdpMLineIndex: candidate.sdpMLineIndex ?? null };
    if ('local' in negotiation) {
      if (negotiation.local.length < 128) negotiation.local.push(cand);
    } else if (negotiation.kind !== 'idle') emitLocalIce(cand);
  };

  const publishOffer = async (round: Offer, previous: { kind: 'idle' } | { kind: 'stable' }) => {
    if (negotiation !== round) return;
    const restart = previous.kind === 'stable';
    try {
      if (restart) sendSignal({ type: 'ice_restart', sessionId });
      const offer = await pc.createOffer(restart ? { iceRestart: true } : undefined);
      if (negotiation !== round) return;
      if (!offer.sdp) throw new MobileTransportError('rtc_offer_failed', restart ? 'ICE restart offer missing SDP' : 'Offer missing SDP');

      // Once setLocalDescription starts, even a recovered path needs the
      // answer to return the browser to stable signaling.
      round.kind = 'publishing';
      await pc.setLocalDescription({ type: 'offer', sdp: offer.sdp });
      if (negotiation !== round) return;
      sendSignal({ type: 'offer', sessionId, sdp: offer.sdp });
      negotiation = { kind: 'sent', remote: round.remote };
      for (const candidate of round.local) emitLocalIce(candidate);
    } catch (err) {
      if (negotiation === round) negotiation = previous;
      throw err;
    }
  };

  // Signaling identifies only the session. Share the operation until the
  // offer is sent, then accept one answer before starting another round.
  const negotiate = (owner?: Restart): Promise<void> => {
    if (phase.kind === 'closed') {
      return Promise.reject(new MobileTransportError('session_closed', 'Cannot ICE-restart a closed WebRTC transport'));
    }
    const previous = negotiation;
    if ('result' in previous) return previous.result;
    if ('remote' in previous) return Promise.resolve();
    const round: Offer = {
      kind: 'creating',
      owner,
      local: [],
      remote: [],
      result: Promise.resolve().then(() => publishOffer(round, previous)),
    };
    negotiation = round;
    return round.result;
  };

  const restart = () => {
    if (phase.kind !== 'disconnected') return;
    if (ws.readyState !== WS_OPEN) return tearDown('rtc_disconnected');
    const attempt: Restart = { kind: 'restarting', timer: setTimeout(failed, iceRestartTimeoutMs) };
    function failed() {
      if (phase === attempt) tearDown('ice_restart_failed');
    }
    transition(attempt);
    void negotiate(attempt).catch(failed);
  };

  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    if (state === 'failed' || state === 'closed') {
      const reason = `rtc_connection_${state}`;
      tearDown(phase.kind === 'connecting' && state === 'failed' ? formatDiag(reason) : reason);
    } else if (state === 'disconnected' && phase.kind === 'open') {
      transition({ kind: 'disconnected', timer: setTimeout(restart, iceRestartAfterMs) });
    } else if (state === 'connected' && (phase.kind === 'disconnected' || phase.kind === 'restarting')) {
      if (negotiation.kind === 'creating' && negotiation.owner === phase) negotiation = { kind: 'stable' };
      transition({ kind: 'open' });
    }
  };

  const transport: BrowserWebRtcTransport = {
    kind: 'rtc',
    sessionId,
    get maxMessage() {
      return getMaxMessage();
    },
    leaseId,
    get leaseExpiresAt() {
      return lease?.expiresAt ?? null;
    },
    get leaseRenewedCount() {
      return lease?.renewedCount ?? 0;
    },
    lanes,
    iceRestart: () => negotiate(),
    renewLeaseNow,
    close(reason = 'closed') {
      tearDown(reason);
    },
    onClose(fn) {
      if (phase.kind === 'closed') {
        queueMicrotask(() => fn('closed'));
        return;
      }
      closeListeners.add(fn);
    },
  };

  const start = () => {
    if (phase.kind === 'connecting' && negotiation.kind === 'idle') {
      void negotiate().catch((err) => tearDown(`offer_failed:${err instanceof Error ? err.message : String(err)}`));
    }
  };
  ws.onopen = start;

  ws.onmessage = (ev) => {
    if (phase.kind === 'closed' || typeof ev.data !== 'string') return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(ev.data) as Record<string, unknown>;
      if (!msg || typeof msg !== 'object') return;
    } catch {
      return;
    }

    if (msg.type === 'welcome') {
      start();
      return;
    }

    if (msg.type === 'revoked') {
      tearDown(typeof msg.reason === 'string' ? msg.reason : 'device_revoked', true);
      return;
    }

    if (msg.type === 'answer' && msg.sessionId === sessionId && typeof msg.sdp === 'string') {
      const round = negotiation;
      if (round.kind !== 'sent') return;
      round.kind = 'answering';
      void pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).then(
        () => {
          if (negotiation !== round) return;
          negotiation = { kind: 'stable' };
          for (const cand of round.remote) applyRemoteIce(cand);
        },
        (err) => {
          if (negotiation === round) tearDown(`set_remote_answer_failed:${err instanceof Error ? err.message : String(err)}`);
        },
      );
      return;
    }

    if (msg.type === 'ice' && msg.sessionId === sessionId && typeof msg.candidate === 'string') {
      if (!msg.candidate) return;
      countCandidateType(msg.candidate, remoteCandStats);
      const cand = {
        candidate: msg.candidate,
        sdpMid: typeof msg.sdpMid === 'string' ? msg.sdpMid : null,
        sdpMLineIndex: typeof msg.sdpMLineIndex === 'number' ? msg.sdpMLineIndex : null,
      };
      if ('remote' in negotiation) {
        if (negotiation.remote.length < 128) negotiation.remote.push(cand);
      } else if (negotiation.kind === 'stable') applyRemoteIce(cand);
      return;
    }

    if (msg.type === 'error' && phase.kind === 'connecting') {
      const code = typeof msg.code === 'string' ? msg.code : 'signaling_error';
      tearDown(code);
    }
  };

  ws.onerror = () => {
    if (phase.kind === 'connecting') tearDown('signaling_ws_error');
  };

  ws.onclose = (ev) => {
    // Once DataChannels are open, signaling socket disconnect does NOT drop the P2P link;
    // before DataChannels open, signaling close aborts connection setup.
    if (phase.kind === 'connecting') {
      tearDown(ev?.reason || 'signaling_closed_before_open');
    }
  };

  return new Promise<BrowserWebRtcTransport>((resolve, reject) => {
    phase = { kind: 'connecting', waiting: new Set(LANE_CLASSES), resolve, reject };
    if (opts.signal?.aborted) return onAbort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    if (connectTimeoutMs > 0) {
      phase.timer = setTimeout(() => {
        if (phase.kind === 'connecting') tearDown(formatDiag('rtc_connect_timeout'));
      }, connectTimeoutMs);
    }
  });
}
