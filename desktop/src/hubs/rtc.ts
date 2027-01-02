// Electron Main WebRTC offerer: owns Cloud signaling and session leases while
// running WebRTC (`str0m`) + Noise IK + 3-lane L1 Mux fused in-process inside
// the core Rust N-API addon (`native.node`).
import { randomUUID } from 'node:crypto';
import { isLoopbackCloudUrl } from '@workspace/hub-contract/remote';
import {
  isRecord,
  openSignalSocket,
  signalingTicket,
  type CloudHttpClient,
  type CloudSession,
  type CloudWebSocketFactory,
  type CloudWebSocketLike,
} from '../../../backend/shared/cloud/http';
import { buildIceServers, parseTurnCredentials } from '../../../backend/shared/cloud/ice';
import {
  CLOUD_REVOCATION_CODES,
  CloudApiError,
  manageLease,
  type CloudSessionLease,
  type IssuedClientSignalingTicket,
} from '../../../backend/shared/cloud/lease';
import { waitForResource } from '../../../backend/shared/lib/wait';
import { resolveNativeAddonSync, type LoadNativeAddonOptions } from '../../../backend/shared/native/index';
import {
  HublinkHandshakeError,
  startFusedRtcClient,
  type FusedRtcClient,
  type FusedRtcClientOptions,
  type HublinkSession,
} from '../../../backend/shared/proto/hublink/index';
import type { RtcIceCandidate } from '../../../backend/shared/proto/hublink-transports/rtc';

export class DesktopRtc {
  private readonly addonOpts?: LoadNativeAddonOptions;
  private readonly active = new Set<FusedRtcClient>();

  constructor(addonOpts?: LoadNativeAddonOptions) {
    this.addonOpts = addonOpts;
  }

  async dialSession(
    http: CloudHttpClient,
    createWs: CloudWebSocketFactory,
    session: CloudSession,
    hubId: string,
    deviceId: string,
    clientOpts: FusedRtcClientOptions,
    signal: AbortSignal,
    onHandle?: (handle: FusedRtcClient) => void,
  ): Promise<HublinkSession> {
    if (!resolveNativeAddonSync(this.addonOpts)) {
      throw new CloudApiError(503, 'cloud_rtc_unavailable');
    }
    signal.throwIfAborted();
    const res = await signalingTicket(http, session, hubId, signal, deviceId);
    const ticket = res as unknown as IssuedClientSignalingTicket;
    const grant = ticket.lease;
    const bound = grant?.lease;
    if (
      ticket.hubId !== hubId ||
      ticket.role !== 'client' ||
      ticket.deviceId !== deviceId ||
      typeof ticket.ticket !== 'string' ||
      !ticket.ticket ||
      !bound?.id ||
      !grant?.leaseToken ||
      bound.accountId !== session.user.id ||
      bound.hubId !== hubId ||
      bound.deviceId !== deviceId ||
      !Number.isFinite(bound.expiresAt) ||
      bound.expiresAt <= Date.now() ||
      bound.revokedAt !== null ||
      !Number.isFinite(grant.ttlMs)
    )
      throw new CloudApiError(502, 'cloud_unreachable');

    let peer: FusedRtcClient | undefined;
    let liveSession: HublinkSession | undefined;
    let ws: CloudWebSocketLike | undefined;
    let openTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let failure: CloudApiError | undefined;

    const lease = manageLease(grant, {
      close: (reason, revoked) => fail(revoked ? 'device_revoked' : reason),
      renewSessionLease: async (id, token, ttlMs, s) => {
        const result = await http.clientJson<{ lease: CloudSessionLease; ttlMs: number }>(
          session.url,
          '/v1/leases/' + encodeURIComponent(id) + '/renew',
          {
            method: 'POST',
            token,
            body: { ttlMs },
            signal: s,
          },
        );
        const next = result.lease;
        if (
          next?.id !== id ||
          next.accountId !== session.user.id ||
          next.deviceId !== deviceId ||
          next.hubId !== hubId ||
          next.revokedAt !== null ||
          !Number.isFinite(next.expiresAt) ||
          !Number.isFinite(result.ttlMs)
        )
          throw new CloudApiError(409, 'lease_expired');
        return result;
      },
      revokeSessionLease: async (id) => {
        await http.clientJson(session.url, '/v1/leases/' + encodeURIComponent(id) + '/revoke', { method: 'POST', token: session.token });
      },
    });

    function clearOpenTimer() {
      if (openTimer !== undefined) {
        clearTimeout(openTimer);
        openTimer = undefined;
      }
    }

    function end() {
      if (closed) return;
      closed = true;
      clearOpenTimer();
      signal.removeEventListener('abort', cancel);
      if (peer) active.delete(peer);
      lease.stop();
      ws?.close();
    }

    function fail(code: string) {
      if (closed) return;
      failure = new CloudApiError(503, code);
      liveSession?.close(code);
      peer?.close(code);
      end();
    }

    const active = this.active;
    const cancel = () => fail('cancelled');

    try {
      const turn = parseTurnCredentials(ticket.turn, Date.now);
      peer = await waitForResource(
        () =>
          startFusedRtcClient(
            {
              includeLoopback: isLoopbackCloudUrl(session.url),
              iceServers: turn ? buildIceServers(undefined, turn) : [],
            },
            clientOpts,
            this.addonOpts,
          ),
        signal,
        (value) => value.close('cancelled'),
      );
      active.add(peer);
      onHandle?.(peer);
      peer.onClose(end);
      peer.onError((err) => console.warn(`cloud rtc (${hubId}, ${err.code}): ${err.message}`));
      signal.addEventListener('abort', cancel, { once: true });
      signal.throwIfAborted();

      openTimer = setTimeout(() => {
        openTimer = undefined;
        if (peer && !peer.isOpen) fail('rtc_connect_failed');
      }, 30_000);
      (openTimer as { unref?: () => void }).unref?.();
      peer.onOpen(() => clearOpenTimer());

      ws = openSignalSocket(createWs, session.url, hubId, ticket.ticket);
      negotiate(peer, ws, hubId, deviceId, fail);

      const userOnClose = clientOpts.mux?.onClose;
      const hublinkSession = await peer.waitSession({
        ...clientOpts.mux,
        onClose: (reason) => {
          end();
          userOnClose?.(reason);
        },
      });
      liveSession = hublinkSession;
      clearOpenTimer();
      signal.throwIfAborted();
      if (closed || bound.expiresAt <= Date.now()) {
        hublinkSession.close('lease_expired');
        throw new CloudApiError(503, 'lease_expired');
      }
      lease.start();
      return hublinkSession;
    } catch (error) {
      liveSession?.close('dial_failed');
      peer?.close('dial_failed');
      end();
      if (signal.aborted) signal.throwIfAborted();
      if (error instanceof HublinkHandshakeError) throw error;
      throw (
        failure ?? (error instanceof CloudApiError ? error : new CloudApiError(503, peer ? 'rtc_connect_failed' : 'cloud_rtc_unavailable'))
      );
    }
  }

  async shutdown() {
    for (const peer of [...this.active]) peer.close('app_quit');
    this.active.clear();
  }
}

function negotiate(peer: FusedRtcClient, ws: CloudWebSocketLike, hubId: string, deviceId: string, fail: (code: string) => void) {
  const sessionId = randomUUID();
  const outgoing: RtcIceCandidate[] = [];
  const incoming: RtcIceCandidate[] = [];
  let phase: 'waiting' | 'offering' | 'sent' | 'answering' | 'active' = 'waiting';
  const send = (data: Record<string, unknown>) => {
    if (ws.readyState !== 1) return;
    try {
      ws.send(JSON.stringify({ ...data, sessionId }));
    } catch {
      fail('cloud_unreachable');
    }
  };
  const ice = (c: RtcIceCandidate) =>
    send({ type: 'ice', candidate: c.candidate, sdpMid: c.sdpMid ?? null, sdpMLineIndex: c.sdpMLineIndex ?? null });
  peer.onIceCandidate((c) => {
    if (!c.candidate) return;
    if (phase === 'offering' || phase === 'waiting') {
      if (outgoing.length < 64) outgoing.push(c);
    } else ice(c);
  });
  peer.onStateChange((state) => {
    if (state.connectionState === 'failed') fail('rtc_connect_failed');
  });
  ws.onerror = ws.onclose = () => {
    if (!peer.isOpen) fail('cloud_unreachable');
  };
  ws.onmessage = ({ data }) => {
    let msg: unknown;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : new TextDecoder().decode(data));
    } catch {
      return;
    }
    if (!isRecord(msg)) return;
    if (msg.type === 'revoked')
      return fail(typeof msg.reason === 'string' && CLOUD_REVOCATION_CODES.has(msg.reason) ? 'device_revoked' : 'hub_unpublished');
    if (msg.type === 'error' && !peer.isOpen) return fail(msg.code === 'hub_offline' ? 'hub_offline' : 'rtc_connect_failed');
    if (msg.type === 'welcome' && phase === 'waiting') {
      if (msg.hubId !== hubId || msg.role !== 'client' || msg.deviceId !== deviceId) return fail('cloud_unreachable');
      if (!msg.hubOnline) return fail('hub_offline');
      phase = 'offering';
      void peer
        .createOffer()
        .then((offer) => {
          phase = 'sent';
          send({ type: 'offer', sdp: offer.sdp });
          for (const c of outgoing.splice(0)) ice(c);
        })
        .catch(() => fail('rtc_connect_failed'));
      return;
    }
    if (msg.sessionId !== sessionId || msg.fromRole !== 'hub') return;
    if (msg.type === 'answer' && phase === 'sent' && typeof msg.sdp === 'string') {
      phase = 'answering';
      void peer
        .setRemoteDescription({ type: 'answer', sdp: msg.sdp })
        .then(() => {
          phase = 'active';
          for (const c of incoming.splice(0)) peer.addIceCandidate(c);
        })
        .catch(() => fail('rtc_connect_failed'));
    } else if (msg.type === 'ice' && typeof msg.candidate === 'string' && msg.candidate) {
      const c = {
        candidate: msg.candidate,
        ...(typeof msg.sdpMid === 'string' ? { sdpMid: msg.sdpMid } : {}),
        ...(typeof msg.sdpMLineIndex === 'number' ? { sdpMLineIndex: msg.sdpMLineIndex } : {}),
      };
      if (phase === 'active') peer.addIceCandidate(c);
      else if (incoming.length < 64) incoming.push(c);
    }
  };
}
