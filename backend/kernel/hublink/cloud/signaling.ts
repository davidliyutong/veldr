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

/** Mutually exclusive lifecycle phases of a CloudSignalingClient. Each active
 * phase owns at most one cancellable resource (AbortController, WebSocket,
 * ping interval, or reconnect timer). Changed only through the explicit
 * transition functions below. */
export type SignalingState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'fetching_ticket'; readonly gen: number; readonly abort: AbortController }
  | { readonly phase: 'connecting'; readonly gen: number; readonly ws: CloudWebSocketLike }
  | {
      readonly phase: 'connected';
      readonly gen: number;
      readonly ws: CloudWebSocketLike;
      readonly pingTimer: ReturnType<typeof setInterval>;
      readonly missedPongs: number;
    }
  | {
      readonly phase: 'reconnecting';
      readonly gen: number;
      readonly timer: ReturnType<typeof setTimeout>;
      readonly attempts: number;
    }
  | { readonly phase: 'stopped' }
  | { readonly phase: 'closed' };

export type SignalingPhase = SignalingState['phase'];

export function createSignalingState(): SignalingState {
  return { phase: 'idle' };
}

function detachAndCloseSocket(ws: CloudWebSocketLike, code?: number, reason?: string): void {
  ws.onopen = null;
  ws.onmessage = null;
  ws.onerror = null;
  ws.onclose = null;
  ws.close(code, reason);
}

/** Releases the exclusive resource owned by `state` before leaving its phase. */
export function teardownSignalingPhase(state: SignalingState, closeCode?: number, closeReason?: string): void {
  switch (state.phase) {
    case 'idle':
    case 'stopped':
    case 'closed':
      return;
    case 'fetching_ticket':
      state.abort.abort();
      return;
    case 'connecting':
      detachAndCloseSocket(state.ws, closeCode, closeReason);
      return;
    case 'connected':
      clearInterval(state.pingTimer);
      detachAndCloseSocket(state.ws, closeCode, closeReason);
      return;
    case 'reconnecting':
      clearTimeout(state.timer);
      return;
  }
}

export function transitionToIdle(state: SignalingState): SignalingState {
  return state.phase === 'closed' ? state : { phase: 'idle' };
}

export function transitionToFetchingTicket(state: SignalingState, gen: number, abort: AbortController): SignalingState | undefined {
  if (state.phase !== 'idle') return undefined;
  return { phase: 'fetching_ticket', gen, abort };
}

export function transitionToConnecting(state: SignalingState, gen: number, ws: CloudWebSocketLike): SignalingState | undefined {
  if (state.phase !== 'fetching_ticket' || state.gen !== gen) return undefined;
  return { phase: 'connecting', gen, ws };
}

export function transitionToConnected(
  state: SignalingState,
  gen: number,
  ws: CloudWebSocketLike,
  pingTimer: ReturnType<typeof setInterval>,
): SignalingState | undefined {
  if (state.phase !== 'connecting' || state.gen !== gen || state.ws !== ws) return undefined;
  return { phase: 'connected', gen, ws, pingTimer, missedPongs: 0 };
}

export function transitionRecordMissedPong(state: SignalingState): SignalingState {
  if (state.phase !== 'connected') return state;
  return { ...state, missedPongs: state.missedPongs + 1 };
}

export function transitionResetMissedPongs(state: SignalingState): SignalingState {
  if (state.phase !== 'connected' || state.missedPongs === 0) return state;
  return { ...state, missedPongs: 0 };
}

export function transitionToReconnecting(
  state: SignalingState,
  gen: number,
  timer: ReturnType<typeof setTimeout>,
  attempts: number,
): SignalingState | undefined {
  if (state.phase === 'stopped' || state.phase === 'closed') return undefined;
  return { phase: 'reconnecting', gen, timer, attempts };
}

export function transitionToStopped(state: SignalingState): SignalingState {
  return state.phase === 'closed' ? state : { phase: 'stopped' };
}

export function transitionToClosed(): SignalingState {
  return { phase: 'closed' };
}

export class CloudSignalingClient {
  private readonly d: CloudSignalingDeps;
  private state: SignalingState = createSignalingState();
  private connectGen = 0;
  private reconnectAttempts = 0;
  private readonly peers = new Map<string, SignalPeerInfo>();

  constructor(deps: CloudSignalingDeps) {
    this.d = deps;
  }

  get phase(): SignalingPhase {
    return this.state.phase;
  }

  get isConnected(): boolean {
    return this.state.phase === 'connected';
  }

  get hasSocket(): boolean {
    return this.state.phase === 'connecting' || this.state.phase === 'connected';
  }

  get hasSocketOrReconnect(): boolean {
    return (
      this.state.phase === 'fetching_ticket' ||
      this.state.phase === 'connecting' ||
      this.state.phase === 'connected' ||
      this.state.phase === 'reconnecting'
    );
  }

  getPeer(peerId: string): SignalPeerInfo | undefined {
    return this.peers.get(peerId);
  }

  isCurrent(gen: number): boolean {
    return this.state.phase !== 'closed' && this.state.phase !== 'stopped' && gen === this.connectGen;
  }

  private canRun(gen: number): boolean {
    return (
      this.state.phase !== 'closed' &&
      this.state.phase !== 'stopped' &&
      gen === this.connectGen &&
      !this.d.isClosed() &&
      this.d.getDesiredPublish() &&
      Boolean(this.d.getCreds())
    );
  }

  private leaveToIdle(closeCode?: number, closeReason?: string): void {
    teardownSignalingPhase(this.state, closeCode, closeReason);
    this.state = transitionToIdle(this.state);
  }

  resetForReconnect(): number {
    const gen = ++this.connectGen;
    if (this.state.phase === 'closed' || this.d.isClosed()) {
      teardownSignalingPhase(this.state, 1000, 'server_shutdown');
      this.state = transitionToClosed();
      return gen;
    }
    this.leaveToIdle(1000, 'reconnect');
    this.reconnectAttempts = 0;
    return gen;
  }

  /** Temporarily stops signaling (e.g. publish disabled or Cloud URL changed),
   * cancelling any pending ticket fetch, socket, ping timer, or reconnect timer.
   * Can be restarted later via resetForReconnect(). */
  stop(code: number, reason: string): void {
    this.connectGen++;
    teardownSignalingPhase(this.state, code, reason);
    this.state = transitionToStopped(this.state);
    this.peers.clear();
  }

  /** Permanently shuts down signaling on Hub close: cancels all timers, ticket
   * fetches, and sockets, and blocks any further reconnects or restarts. */
  shutdown(code: number, reason: string): void {
    this.connectGen++;
    teardownSignalingPhase(this.state, code, reason);
    this.state = transitionToClosed();
    this.peers.clear();
  }

  async connect(gen: number): Promise<void> {
    const url = this.d.getCloudUrl();
    const creds = this.d.getCreds();
    if (!url || !creds || !this.canRun(gen)) return;
    const token = creds.token;

    this.leaveToIdle(1000, 'reconnect');
    const abort = new AbortController();
    const fetching = transitionToFetchingTicket(this.state, gen, abort);
    if (!fetching) return;
    this.state = fetching;

    const stillFetching = () =>
      this.state.phase === 'fetching_ticket' &&
      this.state.gen === gen &&
      this.state.abort === abort &&
      !abort.signal.aborted &&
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
        signal: abort.signal,
      });
    } catch (e) {
      if (!stillFetching()) return;
      this.state = transitionToIdle(this.state);
      this.d.handlePublishError(e);
      if (this.canRun(gen)) this.scheduleReconnect(gen);
      return;
    }
    if (!stillFetching()) return;

    const ticket = typeof ticketRes.ticket === 'string' ? ticketRes.ticket : '';
    if (!ticket) {
      this.state = transitionToIdle(this.state);
      this.d.setLastError(RemoteErrorCode.CloudUnreachable);
      this.d.onStateChange();
      this.scheduleReconnect(gen);
      return;
    }

    const turn = parseTurnCredentials(ticketRes.turn, this.d.now);
    if (turn) this.d.onTurnCredentials(turn);
    if (!stillFetching()) return;

    const wsUrl = hubSignalingWsUrl(url, this.d.hubId);
    let ws: CloudWebSocketLike;
    try {
      ws = this.d.createWs(wsUrl, { headers: { 'X-Signaling-Ticket': ticket } });
    } catch {
      this.state = transitionToIdle(this.state);
      this.d.logger('cloud signaling socket failed');
      this.d.setLastError(RemoteErrorCode.CloudUnreachable);
      this.d.onStateChange();
      this.scheduleReconnect(gen);
      return;
    }

    const connecting = transitionToConnecting(this.state, gen, ws);
    if (!connecting) {
      detachAndCloseSocket(ws, 1000, 'superseded');
      return;
    }
    this.state = connecting;

    ws.onopen = () => {
      this.promoteConnected(gen, ws);
    };

    ws.onmessage = (ev) => {
      if (!this.isActiveSocket(gen, ws) || this.d.isClosed()) return;
      let text: string;
      if (typeof ev.data === 'string') text = ev.data;
      else if (ev.data instanceof Uint8Array) text = Buffer.from(ev.data).toString('utf8');
      else text = Buffer.from(ev.data).toString('utf8');
      this.handleMessage(gen, ws, text);
    };

    ws.onerror = () => {
      if (!this.isActiveSocket(gen, ws) || this.d.isClosed()) return;
      this.d.setLastError(RemoteErrorCode.CloudUnreachable);
    };

    ws.onclose = (ev) => {
      if (!this.isActiveSocket(gen, ws)) return;
      const wasConnected = this.state.phase === 'connected';
      if (this.state.phase === 'connected') clearInterval(this.state.pingTimer);
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      this.state = transitionToIdle(this.state);
      this.peers.clear();
      // Abort negotiating sessions that have not opened DataChannels yet; keep already-open P2P sessions alive.
      this.d.onSignalingClosed();
      if (wasConnected) this.d.onStateChange();
      if (this.canRun(gen)) {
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
    if (!this.canRun(gen)) return;
    this.leaveToIdle();
    const delay = Math.min(this.d.reconnectMaxMs, this.d.reconnectBaseMs * 2 ** Math.min(this.reconnectAttempts, 10));
    this.reconnectAttempts++;
    const timer = setTimeout(() => {
      if (this.state.phase !== 'reconnecting' || this.state.gen !== gen || this.state.timer !== timer) return;
      this.state = transitionToIdle(this.state);
      if (!this.canRun(gen)) return;
      void this.d.onReconnectTick(gen);
    }, delay);
    (timer as { unref?: () => void }).unref?.();
    const next = transitionToReconnecting(this.state, gen, timer, this.reconnectAttempts);
    if (!next) {
      clearTimeout(timer);
      return;
    }
    this.state = next;
  }

  send(payload: Record<string, unknown>): void {
    if (this.state.phase !== 'connecting' && this.state.phase !== 'connected') return;
    const ws = this.state.ws;
    if (ws.readyState !== WS_OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // socket close handler will clean up
    }
  }

  private isActiveSocket(gen: number, ws: CloudWebSocketLike): boolean {
    return (this.state.phase === 'connecting' || this.state.phase === 'connected') && this.state.gen === gen && this.state.ws === ws;
  }

  private promoteConnected(gen: number, ws: CloudWebSocketLike): void {
    if (this.state.phase !== 'connecting' || this.state.gen !== gen || this.state.ws !== ws || this.d.isClosed()) return;
    const pingTimer = this.createPingTimer(gen, ws);
    const next = transitionToConnected(this.state, gen, ws, pingTimer);
    if (!next) {
      clearInterval(pingTimer);
      return;
    }
    this.state = next;
    this.reconnectAttempts = 0;
    this.d.setLastError(undefined);
    this.d.onStateChange();
  }

  private createPingTimer(gen: number, ws: CloudWebSocketLike): ReturnType<typeof setInterval> {
    const pingTimer = setInterval(() => {
      if (this.state.phase !== 'connected' || this.state.gen !== gen || this.state.ws !== ws || this.d.isClosed()) {
        clearInterval(pingTimer);
        return;
      }
      if (this.state.missedPongs >= MAX_MISSED_PONGS) {
        this.d.logger(`cloud signaling pong timeout after ${this.state.missedPongs} missed pongs; reconnecting`);
        this.leaveToIdle(4002, 'pong_timeout');
        this.peers.clear();
        this.d.onSignalingClosed();
        this.d.setLastError(RemoteErrorCode.CloudUnreachable);
        this.d.onStateChange();
        this.scheduleReconnect(gen);
        return;
      }
      this.state = transitionRecordMissedPong(this.state);
      this.send({ type: 'ping', ts: this.d.now() });
    }, this.d.pingIntervalMs);
    (pingTimer as { unref?: () => void }).unref?.();
    return pingTimer;
  }

  private handleMessage(gen: number, ws: CloudWebSocketLike, raw: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!isRecord(msg) || typeof msg.type !== 'string') return;
    this.state = transitionResetMissedPongs(this.state);

    switch (msg.type) {
      case 'welcome': {
        this.promoteConnected(gen, ws);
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
