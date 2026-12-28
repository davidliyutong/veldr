import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import type { MobileCloudClient, FetchLike, IssuedClientSignalingTicket } from '../../mobile/src/auth/cloudClient.ts';
import { RtcHelperManager, type RtcTransport } from '../../backend/shared/proto/hublink-transports/rtc.ts';
import { MIN_MAX_MESSAGE } from '../../backend/shared/proto/hublink-transports/transport.ts';
import type { Transport as MobileTransport } from '../../mobile/src/transport/transport.ts';

/** Minimal per-origin cookie jar for browser-equivalent `credentials: 'include'` requests in Bun. */
export class CookieJar {
  private readonly cookies = new Map<string, string>();

  capture(res: Response): string[] {
    const raw =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie')!]
          : [];
    for (const header of raw) {
      const first = header.split(';', 1)[0]?.trim();
      if (!first) continue;
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const value = first.slice(eq + 1).trim();
      if (!value || /max-age=0/i.test(header)) {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, value);
      }
    }
    return raw;
  }

  header(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  hasAny(): boolean {
    return this.cookies.size > 0;
  }

  createFetch(): FetchLike {
    return async (input, init) => {
      const headers = new Headers(init?.headers);
      const cookie = this.header();
      if (cookie && !headers.has('cookie')) {
        headers.set('cookie', cookie);
      }
      const res = await fetch(input, { ...init, headers });
      this.capture(res);
      return res;
    };
  }
}

function wsEventDataToString(data: unknown): string {
  if (typeof data === 'string') return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return String(data);
}

interface LoopbackRtcClientHandle {
  readonly transport: MobileTransport;
  readonly rtcTransport: RtcTransport;
  readonly ticket: IssuedClientSignalingTicket;
  readonly signalMessages: Array<Record<string, unknown>>;
  readonly ws: WebSocket;
  iceRestart(): Promise<void>;
  close(reason?: string): Promise<void>;
}

/**
 * Loopback WebRTC mobile client adapter using an in-process Rust L0 `RtcHelperManager`
 * (`str0m`, role `'offerer'`, `includeLoopback: true`) exchanging real SDP offer/answer
 * and trickle ICE candidates through the real Cloud signaling WebSocket `/v1/signal/:hubId`,
 * while running pure-TS browser `openMobileHublinkSession` above L0.
 */
export async function connectLoopbackMobileRtc(opts: {
  readonly cloud: MobileCloudClient;
  readonly hubId: string;
  readonly deviceId: string;
  readonly addonPath: string;
  readonly connectTimeoutMs?: number;
}): Promise<LoopbackRtcClientHandle> {
  const ticket = await opts.cloud.issueClientSignalingTicket({
    hubId: opts.hubId,
    deviceId: opts.deviceId,
    requirePairing: true,
  });

  const sessionId = `rtc_e2e_${randomBytes(8).toString('hex')}`;
  const wsUrl = opts.cloud.signalingWebSocketUrl(opts.hubId, ticket.ticket);
  const helper = new RtcHelperManager({
    enabled: true,
    addonPath: opts.addonPath,
  });

  const offerer = await helper.openSession({
    role: 'offerer',
    includeLoopback: true,
  });

  const ws = new WebSocket(wsUrl);
  const signalMessages: Array<Record<string, unknown>> = [];
  const pendingLocalIce: Array<{ candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }> = [];
  let closed = false;
  let offerSent = false;

  const sendSignal = (payload: Record<string, unknown>) => {
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify(payload));
  };

  offerer.onIceCandidate((cand) => {
    if (closed || !cand.candidate) return;
    const msg = {
      candidate: cand.candidate,
      sdpMid: cand.sdpMid ?? null,
      sdpMLineIndex: cand.sdpMLineIndex ?? null,
    };
    if (ws.readyState === WebSocket.OPEN && offerSent) {
      sendSignal({ type: 'ice', sessionId, ...msg });
    } else {
      pendingLocalIce.push(msg);
    }
  });

  const sendOfferOnce = async () => {
    if (offerSent || closed) return;
    offerSent = true;
    const offer = await offerer.createOffer();
    if (closed) return;
    sendSignal({ type: 'offer', sessionId, sdp: offer.sdp });
    for (const c of pendingLocalIce.splice(0)) {
      sendSignal({ type: 'ice', sessionId, ...c });
    }
  };

  let wsReadyReject: ((err: Error) => void) | null = null;
  const wsReady = new Promise<void>((resolveReady, rejectReady) => {
    wsReadyReject = rejectReady;
    ws.onopen = () => {
      resolveReady();
    };
    ws.onerror = () => {
      rejectReady(new Error('Cloud signaling WebSocket error'));
    };
  });

  ws.onmessage = (ev) => {
    if (closed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(wsEventDataToString(ev.data)) as Record<string, unknown>;
    } catch {
      return;
    }
    signalMessages.push(msg);

    if (msg.type === 'welcome') {
      void sendOfferOnce().catch((err) => {
        wsReadyReject?.(err instanceof Error ? err : new Error(String(err)));
        offerer.close('offer_failed');
      });
      return;
    }

    if (msg.type === 'revoked') {
      const reason = typeof msg.reason === 'string' ? msg.reason : 'device_revoked';
      offerer.close(reason);
      return;
    }

    if (msg.type === 'answer' && msg.sessionId === sessionId && typeof msg.sdp === 'string') {
      void offerer.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).catch(() => {
        offerer.close('set_remote_answer_failed');
      });
      return;
    }

    if (msg.type === 'ice' && msg.sessionId === sessionId && typeof msg.candidate === 'string') {
      offerer.addIceCandidate({
        candidate: msg.candidate,
        ...(typeof msg.sdpMid === 'string' ? { sdpMid: msg.sdpMid } : {}),
        ...(typeof msg.sdpMLineIndex === 'number' ? { sdpMLineIndex: msg.sdpMLineIndex } : {}),
      });
      return;
    }

    if (msg.type === 'error' && !offerer.isOpen) {
      const code = typeof msg.code === 'string' ? msg.code : 'signaling_error';
      offerer.close(code);
    }
  };

  ws.onclose = (ev) => {
    if (!offerer.isOpen && !closed) {
      offerer.close(ev.reason || 'signaling_closed_before_open');
    }
  };

  try {
    await wsReady;
    const openInfo = await offerer.waitForOpen(opts.connectTimeoutMs ?? 15_000);
    assert.ok(openInfo.maxMessage >= MIN_MAX_MESSAGE);
    assert.deepEqual(openInfo.lanes, ['control', 'events', 'bulk']);
  } catch (err) {
    closed = true;
    try {
      ws.close();
    } catch {
      // ignore
    }
    await helper.shutdown('connect_failed').catch(() => {});
    throw err;
  }

  return {
    transport: offerer as unknown as MobileTransport,
    rtcTransport: offerer,
    ticket,
    signalMessages,
    ws,
    async iceRestart() {
      const completed = new Promise<void>((resolveRestart, rejectRestart) => {
        const timer = setTimeout(() => rejectRestart(new Error('ICE restart timed out')), 10_000);
        offerer.onIceRestart((ev) => {
          if (ev.phase === 'completed') {
            clearTimeout(timer);
            resolveRestart();
          } else if (ev.phase === 'failed') {
            clearTimeout(timer);
            rejectRestart(new Error(ev.message || 'ICE restart failed'));
          }
        });
      });
      sendSignal({ type: 'ice_restart', sessionId });
      const restartOffer = await offerer.iceRestart();
      sendSignal({ type: 'offer', sessionId, sdp: restartOffer.sdp });
      await completed;
    },
    async close(reason = 'test_done') {
      if (closed) return;
      closed = true;
      try {
        offerer.close(reason);
      } catch {
        // ignore
      }
      try {
        ws.close(1000, reason.slice(0, 120));
      } catch {
        // ignore
      }
      await helper.shutdown(reason).catch(() => {});
    },
  };
}
