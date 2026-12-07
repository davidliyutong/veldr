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
import { LANE_CLASSES, MIN_MAX_MESSAGE, MobileTransportError, type Lane, type LaneClass, type Transport } from './transport.ts';
import type { BrowserWebSocketLike, WebSocketFactory } from './wss.ts';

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

function defaultWebSocketFactory(url: string): BrowserWebSocketLike {
  if (typeof WebSocket === 'undefined') {
    throw new MobileTransportError('ws_unavailable', 'Browser WebSocket API is unavailable');
  }
  return new WebSocket(url) as unknown as BrowserWebSocketLike;
}

/**
 * Opens a browser WebRTC L0 Transport (`kind: 'rtc'`) with 3 ordered DataChannels
 * (`control`, `events`, `bulk`) signaled via Cloud Worker DO + automatic <=5-minute
 * session lease renewal.
 */
export async function connectBrowserWebRtcTransport(opts: BrowserWebRtcConnectOptions): Promise<BrowserWebRtcTransport> {
  const requestedLeaseTtl = Math.min(opts.leaseTtlMs ?? MAX_LEASE_TTL_MS, MAX_LEASE_TTL_MS);
  const ticketRes = await opts.cloud.issueClientSignalingTicket({
    hubId: opts.hubId,
    deviceId: opts.deviceId,
    requirePairing: opts.requirePairing,
    leaseTtlMs: requestedLeaseTtl,
  });

  const sessionId = opts.sessionId ?? randomSessionId();
  const signalUrl = opts.cloud.signalingWebSocketUrl(opts.hubId, ticketRes.ticket);
  const highWater = Math.max(MIN_MAX_MESSAGE, opts.highWaterMark ?? DEFAULT_HIGH_WATER);
  const lowWater = Math.min(highWater >> 1, opts.lowWaterMark ?? DEFAULT_LOW_WATER);
  const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const renewRatio = Math.max(0.2, Math.min(0.85, opts.leaseRenewRatio ?? 0.6));

  const iceServers = buildBrowserIceServers(opts.stunUrls, ticketRes.turn);

  const pc = (opts.createPeerConnection ?? defaultPeerConnectionFactory)({ iceServers });
  const ws = (opts.createWebSocket ?? defaultWebSocketFactory)(signalUrl);

  let closed = false;
  let allLanesReady = false;
  let offerSentOnWire = false;
  let remoteDescSet = false;
  let answerReceived = false;
  const pendingLocalIce: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }> = [];
  const pendingRemoteIce: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }> = [];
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
    const iceState = pc.iceConnectionState ?? 'unknown';
    const localSummary = `${localCandStats.host}h/${localCandStats.srflx}s/${localCandStats.relay}r`;
    const remoteSummary = `${remoteCandStats.host}h/${remoteCandStats.srflx}s/${remoteCandStats.relay}r`;
    const turnLabel = hasTurn ? 'yes' : ticketRes.turn.fallbackReason ? `no:${ticketRes.turn.fallbackReason}` : 'no';
    return `${base} (ice=${iceState}, ans=${answerReceived ? 'yes' : 'no'}, turn=${turnLabel}, local=${localSummary}, remote=${remoteSummary})`;
  };
  let leaseId: string | null = ticketRes.lease?.lease.id ?? null;
  const leaseToken: string | null = ticketRes.lease?.leaseToken ?? null;
  let leaseExpiresAt: number | null = ticketRes.lease?.lease.expiresAt ?? null;
  let leaseTtlMs: number = Math.min(ticketRes.lease?.ttlMs ?? requestedLeaseTtl, MAX_LEASE_TTL_MS);
  let leaseRenewedCount = ticketRes.lease?.lease.renewedCount ?? 0;
  let leaseTimer: ReturnType<typeof setTimeout> | null = null;
  let connectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Running while the connection is `disconnected`: first the wait before
   * the ICE restart, then the restart's deadline. */
  let disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let restarting = false;
  const iceRestartAfterMs = opts.iceRestartAfterMs ?? DEFAULT_ICE_RESTART_AFTER_MS;
  const iceRestartTimeoutMs = opts.iceRestartTimeoutMs ?? DEFAULT_ICE_RESTART_TIMEOUT_MS;

  const closeListeners = new Set<(reason: string) => void>();
  const channels = {} as Record<LaneClass, BrowserDataChannelLike>;
  const lanes = {} as Record<LaneClass, Lane>;
  const openSet = new Set<LaneClass>();

  const clearTimers = () => {
    if (leaseTimer !== null) {
      clearTimeout(leaseTimer);
      leaseTimer = null;
    }
    if (connectTimer !== null) {
      clearTimeout(connectTimer);
      connectTimer = null;
    }
    if (disconnectTimer !== null) {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  };

  let rejectConnect: ((err: Error) => void) | null = null;
  let resolveConnect: ((t: BrowserWebRtcTransport) => void) | null = null;

  const tearDown = (reason: string, notifyRevoked = false) => {
    if (closed) return;
    closed = true;
    clearTimers();
    for (const laneName of LANE_CLASSES) {
      try {
        channels[laneName]?.close();
      } catch {
        // ignore
      }
    }
    try {
      pc.close();
    } catch {
      // ignore
    }
    try {
      ws.close(1000, reason.slice(0, 120));
    } catch {
      // ignore
    }
    if (notifyRevoked) {
      opts.onRevoked?.(reason);
    } else if (leaseId) {
      // The lease ends with the transport; Cloud keeps it no longer than its TTL anyway.
      void opts.cloud.revokeSessionLease(leaseId).catch(() => {});
    }
    if (!allLanesReady && rejectConnect) {
      const rej = rejectConnect;
      rejectConnect = null;
      resolveConnect = null;
      rej(new MobileTransportError(notifyRevoked ? 'device_revoked' : 'rtc_connect_failed', reason));
      return;
    }
    const list = [...closeListeners];
    closeListeners.clear();
    for (const fn of list) fn(reason);
  };

  const sendSignal = (payload: Record<string, unknown>) => {
    if (closed || ws.readyState !== WS_OPEN) return;
    ws.send(JSON.stringify(payload));
  };

  const renewLeaseNow = async (): Promise<CloudSessionLease | null> => {
    if (closed || !leaseId || !leaseToken) return null;
    try {
      const renewed = await opts.cloud.renewSessionLease(leaseId, leaseToken, leaseTtlMs);
      if (closed) return null;
      leaseExpiresAt = renewed.lease.expiresAt;
      leaseTtlMs = Math.min(renewed.ttlMs, MAX_LEASE_TTL_MS);
      leaseRenewedCount = renewed.lease.renewedCount;
      opts.onLeaseRenewed?.(renewed.lease);
      scheduleLeaseRenewal();
      return renewed.lease;
    } catch (err) {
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
      if (leaseExpiresAt !== null && Date.now() >= leaseExpiresAt) {
        tearDown('lease_expired');
        return null;
      }
      if (!closed) {
        leaseTimer = setTimeout(() => {
          void renewLeaseNow();
        }, 5_000);
      }
      return null;
    }
  };

  const scheduleLeaseRenewal = () => {
    if (closed || !leaseId || !leaseToken) return;
    if (leaseTimer !== null) clearTimeout(leaseTimer);
    const delayMs = Math.max(1_000, Math.min(Math.floor(leaseTtlMs * renewRatio), MAX_LEASE_TTL_MS - 10_000));
    leaseTimer = setTimeout(() => {
      void renewLeaseNow();
    }, delayMs);
  };

  const getMaxMessage = (): number => {
    const sctpMax = pc.sctp?.maxMessageSize;
    if (typeof sctpMax === 'number' && Number.isFinite(sctpMax) && sctpMax >= MIN_MAX_MESSAGE) {
      return Math.floor(sctpMax);
    }
    return MIN_MAX_MESSAGE;
  };

  // Create the 3 ordered, reliable hublink DataChannels (`control`, `events`, `bulk`).
  for (const laneName of LANE_CLASSES) {
    const dc = pc.createDataChannel(laneName, { ordered: true });
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = lowWater;
    channels[laneName] = dc;

    let receiver: ((msg: Uint8Array) => void) | null = null;
    const preQueue: Uint8Array[] = [];
    const drainListeners = new Set<() => void>();
    let paused = false;

    dc.onbufferedamountlow = () => {
      if (closed || !paused) return;
      paused = false;
      for (const fn of [...drainListeners]) fn();
    };

    dc.onmessage = (ev) => {
      if (closed) return;
      let bytes: Uint8Array;
      if (ev.data instanceof ArrayBuffer) {
        bytes = new Uint8Array(ev.data);
      } else if (ArrayBuffer.isView(ev.data)) {
        bytes = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength).slice();
      } else {
        tearDown(`non_binary_frame_on_${laneName}`);
        return;
      }
      if (receiver) receiver(bytes);
      else preQueue.push(bytes);
    };

    dc.onopen = () => {
      if (closed) return;
      openSet.add(laneName);
      if (openSet.size === LANE_CLASSES.length && !allLanesReady) {
        allLanesReady = true;
        if (connectTimer !== null) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        scheduleLeaseRenewal();
        if (resolveConnect) {
          const res = resolveConnect;
          resolveConnect = null;
          rejectConnect = null;
          res(transport);
        }
      }
    };

    dc.onclose = () => {
      if (!closed) tearDown(`datachannel_${laneName}_closed`);
    };

    dc.onerror = () => {
      if (!closed) tearDown(`datachannel_${laneName}_error`);
    };

    lanes[laneName] = {
      send(msg: Uint8Array): boolean {
        if (closed || dc.readyState !== 'open') return false;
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
        drainListeners.add(fn);
      },
      onMessage(fn) {
        receiver = fn;
        while (!closed && preQueue.length > 0 && receiver) {
          receiver(preQueue.shift()!);
        }
      },
    };
  }

  const emitLocalIce = (cand: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }) => {
    sendSignal({
      type: 'ice',
      sessionId,
      candidate: cand.candidate,
      sdpMid: cand.sdpMid,
      sdpMLineIndex: cand.sdpMLineIndex,
    });
  };

  const flushPendingLocalIce = () => {
    for (const cand of pendingLocalIce.splice(0)) {
      if (closed) break;
      emitLocalIce(cand);
    }
  };

  const applyRemoteIce = (cand: { candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }) => {
    void pc.addIceCandidate(cand).catch(() => {
      // Ignore stale trickle ICE candidates.
    });
  };

  pc.onicecandidate = (ev) => {
    if (closed || !ev.candidate || !ev.candidate.candidate) return;
    countCandidateType(ev.candidate.candidate, localCandStats);
    const cand = {
      candidate: ev.candidate.candidate,
      sdpMid: ev.candidate.sdpMid ?? null,
      sdpMLineIndex: ev.candidate.sdpMLineIndex ?? null,
    };
    if (!offerSentOnWire) {
      if (pendingLocalIce.length < 128) pendingLocalIce.push(cand);
      return;
    }
    emitLocalIce(cand);
  };

  const iceRestart = async (): Promise<void> => {
    if (closed) throw new MobileTransportError('session_closed', 'Cannot ICE-restart a closed WebRTC transport');
    sendSignal({ type: 'ice_restart', sessionId });
    const offer = await pc.createOffer({ iceRestart: true });
    if (!offer.sdp) throw new MobileTransportError('rtc_offer_failed', 'ICE restart offer missing SDP');
    offerSentOnWire = false;
    await pc.setLocalDescription({ type: 'offer', sdp: offer.sdp });
    if (closed) return;
    sendSignal({ type: 'offer', sessionId, sdp: offer.sdp });
    offerSentOnWire = true;
    flushPendingLocalIce();
  };

  /** The connection lost its path (`disconnected`): after a while, one ICE
   * restart over the signaling socket while it is open, which has its
   * deadline to connect again; without the socket, or past the deadline, the
   * transport ends and the caller connects anew. */
  const onDisconnected = () => {
    if (closed || !allLanesReady || disconnectTimer !== null) return;
    disconnectTimer = setTimeout(() => {
      disconnectTimer = null;
      if (closed || restarting) return;
      if (ws.readyState !== WS_OPEN) {
        tearDown('rtc_disconnected');
        return;
      }
      restarting = true;
      disconnectTimer = setTimeout(() => {
        disconnectTimer = null;
        tearDown('ice_restart_failed');
      }, iceRestartTimeoutMs);
      iceRestart().catch(() => tearDown('ice_restart_failed'));
    }, iceRestartAfterMs);
  };

  const onConnected = () => {
    restarting = false;
    if (disconnectTimer !== null) {
      clearTimeout(disconnectTimer);
      disconnectTimer = null;
    }
  };

  pc.onconnectionstatechange = () => {
    const state = pc.connectionState;
    if (state === 'failed' || state === 'closed') {
      const reason = `rtc_connection_${state}`;
      tearDown(!allLanesReady && state === 'failed' ? formatDiag(reason) : reason);
      return;
    }
    if (state === 'disconnected') onDisconnected();
    else if (state === 'connected') onConnected();
  };

  const transport: BrowserWebRtcTransport = {
    kind: 'rtc',
    sessionId,
    get maxMessage() {
      return getMaxMessage();
    },
    get leaseId() {
      return leaseId;
    },
    get leaseExpiresAt() {
      return leaseExpiresAt;
    },
    get leaseRenewedCount() {
      return leaseRenewedCount;
    },
    lanes,
    iceRestart,
    renewLeaseNow,
    close(reason = 'closed') {
      tearDown(reason);
    },
    onClose(fn) {
      if (closed) {
        queueMicrotask(() => fn('closed'));
        return;
      }
      closeListeners.add(fn);
    },
  };

  let offerStarted = false;
  const sendInitialOffer = async () => {
    if (offerStarted || closed) return;
    offerStarted = true;
    try {
      const offer = await pc.createOffer();
      if (!offer.sdp) throw new Error('Offer missing SDP');
      await pc.setLocalDescription({ type: 'offer', sdp: offer.sdp });
      if (closed) return;
      sendSignal({ type: 'offer', sessionId, sdp: offer.sdp });
      offerSentOnWire = true;
      flushPendingLocalIce();
    } catch (err) {
      tearDown(`offer_failed:${err instanceof Error ? err.message : String(err)}`);
    }
  };

  ws.onopen = () => {
    if (!closed) void sendInitialOffer();
  };

  ws.onmessage = (ev) => {
    if (closed || typeof ev.data !== 'string') return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(ev.data) as Record<string, unknown>;
    } catch {
      return;
    }

    if (msg.type === 'welcome') {
      void sendInitialOffer();
      return;
    }

    if (msg.type === 'revoked') {
      tearDown(typeof msg.reason === 'string' ? msg.reason : 'device_revoked', true);
      return;
    }

    if (msg.type === 'answer' && msg.sessionId === sessionId && typeof msg.sdp === 'string') {
      answerReceived = true;
      void pc
        .setRemoteDescription({ type: 'answer', sdp: msg.sdp })
        .then(() => {
          if (closed) return;
          remoteDescSet = true;
          for (const cand of pendingRemoteIce.splice(0)) {
            if (closed) break;
            applyRemoteIce(cand);
          }
        })
        .catch((err) => {
          tearDown(`set_remote_answer_failed:${err instanceof Error ? err.message : String(err)}`);
        });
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
      if (!remoteDescSet) {
        if (pendingRemoteIce.length < 128) pendingRemoteIce.push(cand);
        return;
      }
      applyRemoteIce(cand);
      return;
    }

    if (msg.type === 'error' && !allLanesReady) {
      const code = typeof msg.code === 'string' ? msg.code : 'signaling_error';
      tearDown(code);
    }
  };

  ws.onerror = () => {
    if (!allLanesReady) tearDown('signaling_ws_error');
  };

  ws.onclose = (ev) => {
    // Once DataChannels are open, signaling socket disconnect does NOT drop the P2P link;
    // before DataChannels open, signaling close aborts connection setup.
    if (!allLanesReady) {
      tearDown(ev?.reason || 'signaling_closed_before_open');
    }
  };

  return new Promise<BrowserWebRtcTransport>((resolve, reject) => {
    resolveConnect = resolve;
    rejectConnect = reject;
    if (connectTimeoutMs > 0) {
      connectTimer = setTimeout(() => {
        if (!allLanesReady) tearDown(formatDiag('rtc_connect_timeout'));
      }, connectTimeoutMs);
    }
  });
}
