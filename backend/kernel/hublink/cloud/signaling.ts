// Auto-reconnecting Cloud signaling WebSocket (`/v1/signal/:hubId`),
// ticket exchange, ping keepalive, and incoming signaling message dispatch.
import type { Logger } from '#shared/lib/log.ts';
import type { RtcIceCandidate } from '#shared/proto/hublink-transports/rtcProto.ts';
import { RemoteErrorCode } from '../remote-types.ts';
import { hubSignalingWsUrl, type CloudHttpClient } from './http.ts';
import {
  REVOCATION_REASONS,
  WS_OPEN,
  isRecord,
  parseTurnCredentials,
  type CloudCredentials,
  type CloudWebSocketFactory,
  type CloudWebSocketLike,
  type SignalPeerInfo,
  type TurnCredentials,
} from './types.ts';

export interface CloudSignalingDeps {
  readonly hubId: string;
  readonly logger: Logger;
  readonly http: CloudHttpClient;
  readonly createWs: CloudWebSocketFactory;
  readonly now: () => number;
  readonly reconnectBaseMs: number;
  readonly reconnectMaxMs: number;
  readonly pingIntervalMs: number;
  readonly isClosed: () => boolean;
  readonly getCloudUrl: () => string;
  readonly getCreds: () => CloudCredentials | null;
  readonly getDesiredPublish: () => boolean;
  readonly setLastError: (err: RemoteErrorCode | undefined) => void;
  readonly handlePublishError: (err: unknown) => void;
  readonly onReconnectTick: (gen: number) => Promise<void>;
  readonly onTurnCredentials: (turn: TurnCredentials) => void;
  readonly onSignalingClosed: () => void;
  readonly onPeerLeft: (peerId: string, deviceId: string | null, reason: string, isRevoked: boolean) => void;
  readonly onRevoked: (deviceId: string | null, reason: string) => void;
  readonly onOffer: (fromPeerId: string, sessionId: string, sdp: string, fromDeviceId: string | null) => void;
  readonly onIce: (fromPeerId: string, sessionId: string, cand: RtcIceCandidate) => void;
  readonly onStateChange: () => void;
}

const MAX_MISSED_PONGS = 2;

export class CloudSignalingClient {
  private readonly d: CloudSignalingDeps;
  private connected = false;
  private connectGen = 0;
  private ticket?: AbortController;
  private reconnectAttempts = 0;
  private missedPongs = 0;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private pingTimer?: ReturnType<typeof setInterval>;
  private ws?: CloudWebSocketLike;
  private readonly peers = new Map<string, SignalPeerInfo>();

  constructor(deps: CloudSignalingDeps) {
    this.d = deps;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  get hasSocket(): boolean {
    return Boolean(this.ws);
  }

  get hasSocketOrReconnect(): boolean {
    return Boolean(this.ws || this.reconnectTimer || this.ticket);
  }

  getPeer(peerId: string): SignalPeerInfo | undefined {
    return this.peers.get(peerId);
  }

  isCurrent(gen: number): boolean {
    return gen === this.connectGen;
  }

  resetForReconnect(): number {
    const gen = ++this.connectGen;
    this.clearTimers();
    this.closeSocket(1000, 'reconnect');
    this.reconnectAttempts = 0;
    return gen;
  }

  stop(code: number, reason: string): void {
    this.connectGen++;
    this.clearTimers();
    this.closeSocket(code, reason);
    this.peers.clear();
  }

  async connect(gen: number): Promise<void> {
    const url = this.d.getCloudUrl();
    const creds = this.d.getCreds();
    if (gen !== this.connectGen || this.d.isClosed() || !url || !creds || !this.d.getDesiredPublish()) return;
    const token = creds.token;
    this.ticket?.abort();
    const ticketRequest = (this.ticket = new AbortController());
    const current = () =>
      !ticketRequest.signal.aborted &&
      gen === this.connectGen &&
      !this.d.isClosed() &&
      this.d.getCloudUrl() === url &&
      this.d.getCreds()?.token === token &&
      this.d.getDesiredPublish();

    let ticketRes: {
      ticket?: unknown;
      turn?: unknown;
    };
    try {
      ticketRes = await this.d.http.cloudJson(url, '/v1/signal/tickets', {
        method: 'POST',
        token,
        body: { hubId: this.d.hubId, role: 'hub' },
        signal: ticketRequest.signal,
      });
    } catch (e) {
      if (!current()) return;
      this.d.handlePublishError(e);
      if (this.d.getCreds() && this.d.getDesiredPublish()) this.scheduleReconnect(gen);
      return;
    } finally {
      if (this.ticket === ticketRequest) this.ticket = undefined;
    }
    if (!current()) return;

    const ticket = typeof ticketRes.ticket === 'string' ? ticketRes.ticket : '';
    if (!ticket) {
      this.d.setLastError(RemoteErrorCode.CloudUnreachable);
      this.d.onStateChange();
      this.scheduleReconnect(gen);
      return;
    }

    const turn = parseTurnCredentials(ticketRes.turn, this.d.now);
    if (turn) this.d.onTurnCredentials(turn);

    const wsUrl = hubSignalingWsUrl(url, this.d.hubId);
    let ws: CloudWebSocketLike;
    try {
      ws = this.d.createWs(wsUrl, { headers: { 'X-Signaling-Ticket': ticket } });
    } catch {
      this.d.logger('cloud signaling socket failed');
      this.d.setLastError(RemoteErrorCode.CloudUnreachable);
      this.d.onStateChange();
      this.scheduleReconnect(gen);
      return;
    }

    this.ws = ws;

    ws.onopen = () => {
      if (gen !== this.connectGen || this.ws !== ws || this.d.isClosed()) return;
      this.connected = true;
      this.reconnectAttempts = 0;
      this.d.setLastError(undefined);
      this.startPingTimer(gen, ws);
      this.d.onStateChange();
    };

    ws.onmessage = (ev) => {
      if (gen !== this.connectGen || this.ws !== ws || this.d.isClosed()) return;
      let text: string;
      if (typeof ev.data === 'string') text = ev.data;
      else if (ev.data instanceof Uint8Array) text = Buffer.from(ev.data).toString('utf8');
      else text = Buffer.from(ev.data).toString('utf8');
      this.handleMessage(text);
    };

    ws.onerror = () => {
      if (gen !== this.connectGen || this.ws !== ws || this.d.isClosed()) return;
      this.d.setLastError(RemoteErrorCode.CloudUnreachable);
    };

    ws.onclose = (ev) => {
      if (gen !== this.connectGen || this.ws !== ws) return;
      this.ws = undefined;
      this.clearPingTimer();
      const wasConnected = this.connected;
      this.connected = false;
      this.peers.clear();
      // Abort negotiating sessions that have not opened DataChannels yet; keep already-open P2P sessions alive.
      this.d.onSignalingClosed();
      if (wasConnected) this.d.onStateChange();
      if (!this.d.isClosed() && this.d.getDesiredPublish() && this.d.getCreds()) {
        if (ev?.reason && REVOCATION_REASONS.has(ev.reason)) {
          this.d.setLastError(RemoteErrorCode.CloudAuthExpired);
          this.d.onStateChange();
          return;
        }
        this.scheduleReconnect(gen);
      }
    };
  }

  scheduleReconnect(gen: number): void {
    if (gen !== this.connectGen || this.d.isClosed() || !this.d.getDesiredPublish() || !this.d.getCreds()) return;
    if (this.reconnectTimer !== undefined) clearTimeout(this.reconnectTimer);
    const delay = Math.min(this.d.reconnectMaxMs, this.d.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempts, 10));
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (gen !== this.connectGen || this.d.isClosed() || !this.d.getDesiredPublish() || !this.d.getCreds()) return;
      void this.d.onReconnectTick(gen);
    }, delay);
    (this.reconnectTimer as { unref?: () => void }).unref?.();
  }

  send(payload: Record<string, unknown>): void {
    const ws = this.ws;
    if (!ws || ws.readyState !== WS_OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // socket close handler will clean up
    }
  }

  private startPingTimer(gen: number, ws: CloudWebSocketLike): void {
    this.clearPingTimer();
    this.missedPongs = 0;
    this.pingTimer = setInterval(() => {
      if (gen !== this.connectGen || this.ws !== ws || this.d.isClosed()) return;
      if (this.missedPongs >= MAX_MISSED_PONGS) {
        this.d.logger(`cloud signaling pong timeout after ${this.missedPongs} missed pongs; reconnecting`);
        this.clearPingTimer();
        this.closeSocket(4002, 'pong_timeout');
        this.peers.clear();
        this.d.onSignalingClosed();
        this.d.setLastError(RemoteErrorCode.CloudUnreachable);
        this.d.onStateChange();
        this.scheduleReconnect(gen);
        return;
      }
      this.missedPongs++;
      this.send({ type: 'ping', ts: this.d.now() });
    }, this.d.pingIntervalMs);
    (this.pingTimer as { unref?: () => void }).unref?.();
  }

  private clearPingTimer(): void {
    if (this.pingTimer !== undefined) {
      clearInterval(this.pingTimer);
      this.pingTimer = undefined;
    }
  }

  private clearTimers(): void {
    this.ticket?.abort();
    this.ticket = undefined;
    this.clearPingTimer();
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private closeSocket(code?: number, reason?: string): void {
    const ws = this.ws;
    this.ws = undefined;
    this.connected = false;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    ws.close(code, reason);
  }

  private handleMessage(raw: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(msg) || typeof msg.type !== 'string') return;
    this.missedPongs = 0;

    switch (msg.type) {
      case 'welcome': {
        if (!this.connected) {
          this.connected = true;
          this.d.setLastError(undefined);
          this.d.onStateChange();
        }
        return;
      }
      case 'pong':
        return;
      case 'peer_joined': {
        const peerId = typeof msg.peerId === 'string' ? msg.peerId : '';
        if (!peerId) return;
        this.peers.set(peerId, {
          peerId,
          deviceId: typeof msg.deviceId === 'string' ? msg.deviceId : null,
          deviceClass: msg.deviceClass === 'desktop' || msg.deviceClass === 'mobile' ? msg.deviceClass : null,
          leaseId: typeof msg.leaseId === 'string' ? msg.leaseId : null,
        });
        return;
      }
      case 'peer_left': {
        const peerId = typeof msg.peerId === 'string' ? msg.peerId : '';
        const deviceId = typeof msg.deviceId === 'string' ? msg.deviceId : null;
        const reason = typeof msg.reason === 'string' ? msg.reason : 'peer_left';
        if (peerId) this.peers.delete(peerId);
        this.d.onPeerLeft(peerId, deviceId, reason, REVOCATION_REASONS.has(reason));
        return;
      }
      case 'revoked': {
        const deviceId = typeof msg.deviceId === 'string' ? msg.deviceId : null;
        const reason = typeof msg.reason === 'string' ? msg.reason : 'device_revoked';
        this.d.onRevoked(deviceId, reason);
        return;
      }
      case 'offer': {
        const fromPeerId = typeof msg.fromPeerId === 'string' ? msg.fromPeerId : '';
        const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
        const sdp = typeof msg.sdp === 'string' ? msg.sdp : '';
        const fromDeviceId = typeof msg.fromDeviceId === 'string' ? msg.fromDeviceId : null;
        if (!fromPeerId || !sessionId || !sdp) return;
        this.d.onOffer(fromPeerId, sessionId, sdp, fromDeviceId);
        return;
      }
      case 'ice': {
        const fromPeerId = typeof msg.fromPeerId === 'string' ? msg.fromPeerId : '';
        const sessionId = typeof msg.sessionId === 'string' ? msg.sessionId : '';
        const candidate = typeof msg.candidate === 'string' ? msg.candidate : '';
        if (!fromPeerId || !sessionId || !candidate) return;
        const cand: RtcIceCandidate = {
          candidate,
          ...(typeof msg.sdpMid === 'string' ? { sdpMid: msg.sdpMid } : {}),
          ...(typeof msg.sdpMLineIndex === 'number' && Number.isInteger(msg.sdpMLineIndex) ? { sdpMLineIndex: msg.sdpMLineIndex } : {}),
        };
        this.d.onIce(fromPeerId, sessionId, cand);
        return;
      }
      case 'ice_restart': {
        // Next `offer` with the same (fromPeerId, sessionId) renegotiates in place.
        return;
      }
      case 'error': {
        this.d.logger('cloud signaling request rejected');
        return;
      }
    }
  }
}
