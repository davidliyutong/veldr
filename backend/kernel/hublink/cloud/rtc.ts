// In-process Rust WebRTC answerer bridge: TURN refresh, incoming SDP offer /
// ICE restart renegotiation, ICE buffering, and fused handoff straight into
// HublinkServer (`str0m` -> Noise IK -> 3-lane L1 Mux in Rust memory).
// Keeps `rtcHelper` injectable for deterministic unit tests (`cloud.test.ts`).
import { buildIceServers } from '#shared/cloud/ice.ts';
import type { CloudHttpClient } from '#shared/cloud/http.ts';
import type { Logger } from '#shared/lib/log.ts';
import { network } from '#shared/host/network.ts';
import { hasPreloadedNativeAddon, resolveNativeAddonSync, type LoadNativeAddonOptions } from '#shared/native/index.ts';
import type { FusedRtcServer } from '#shared/proto/hublink/rtcSession.ts';
import type { RtcIceCandidate, RtcIceServer, RtcSessionOptions, RtcTransport } from '#shared/proto/hublink-transports/rtc.ts';
import { isLoopbackCloudUrl } from '../listen.ts';
import { RemoteErrorCode } from '../remote-types.ts';
import type { HublinkServer } from '../server.ts';
import {
  MAX_PENDING_ICE,
  MAX_RTC_SESSIONS,
  parseTurnCredentials,
  type ActiveRtcPeer,
  type CloudCredentials,
  type CloudRtcHelper,
  type SignalPeerInfo,
  type TurnCredentials,
} from './types.ts';

/** How long a peer connection may stay `failed` (ICE lost the other side:
 * a phone that locked or left the network) before the bridge ends it, unless
 * an ICE restart brings it back meanwhile. Rust `net-rtc` ends such a peer
 * after its own, shorter grace; this timer also covers injected test mocks. */
export const RTC_FAILED_GRACE_MS = 20_000;

export interface CloudRtcBridgeDeps {
  readonly hubId: string;
  readonly hublink: HublinkServer;
  readonly logger: Logger;
  readonly http: CloudHttpClient;
  readonly now: () => number;
  readonly rtcOpenTimeoutMs: number;
  /** Default: RTC_FAILED_GRACE_MS. */
  readonly rtcFailedGraceMs?: number;
  readonly nativeAddonPath?: string;
  readonly instance?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** dist/native of a run from the sources (nativeDevDir); none in a compiled hub. */
  readonly devDir?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly rtcHelper?: CloudRtcHelper;
  readonly isClosed: () => boolean;
  readonly getCloudUrl: () => string;
  readonly getCreds: () => CloudCredentials | null;
  readonly getSignalPeer: (peerId: string) => SignalPeerInfo | undefined;
  readonly sendSignal: (payload: Record<string, unknown>) => void;
  readonly setLastError: (err: RemoteErrorCode | undefined) => void;
  readonly onStateChange: () => void;
}

interface TrackedRtcPeer extends ActiveRtcPeer {
  restoredClose?: (reason: string) => void;
  cleanup?: () => void;
}

export interface RestoredRtcSession {
  readonly remote?: string;
  readonly cloudDeviceId?: string | null;
  readonly signal: AbortSignal;
  close(reason: string): void;
}

export class CloudRtcBridge {
  private readonly d: CloudRtcBridgeDeps;
  private readonly rtcHelper?: CloudRtcHelper;
  private lastTurn?: TurnCredentials;
  private readonly rtcPeers = new Map<string, TrackedRtcPeer>();
  /** The peers whose connection failed, each ended when its grace runs out. */
  private readonly failedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private restoredSeq = 0;

  constructor(deps: CloudRtcBridgeDeps) {
    this.d = deps;
    this.rtcHelper = deps.rtcHelper;
  }

  get activeSessionCount(): number {
    return this.rtcPeers.size;
  }

  get isAvailable(): boolean {
    if (this.rtcHelper || network) return true;
    const addonOpts = this.addonResolveOpts();
    const usesHostDefaults =
      !addonOpts.addonPath &&
      addonOpts.devDir === undefined &&
      (!addonOpts.env || addonOpts.env === process.env) &&
      (!addonOpts.platform || addonOpts.platform === process.platform);
    if (usesHostDefaults && hasPreloadedNativeAddon()) {
      return true;
    }
    return Boolean(resolveNativeAddonSync(addonOpts));
  }

  setLastTurn(turn: TurnCredentials): void {
    this.lastTurn = turn;
  }

  clearTurn(): void {
    this.lastTurn = undefined;
  }

  async disableHelper(): Promise<void> {
    if (this.rtcHelper) {
      await this.rtcHelper.setEnabled(false).catch(() => {});
    }
    this.closeAll('remote_disabled');
  }

  async shutdownHelper(reason: string): Promise<void> {
    if (this.rtcHelper) {
      await this.rtcHelper.shutdown(reason).catch(() => {});
    }
    this.closeAll(reason);
  }

  closeUnopened(reason: string): void {
    for (const peer of [...this.rtcPeers.values()]) {
      if (!peer.opened) this.closePeer(peer, reason);
    }
  }

  handlePeerLeft(peerId: string, deviceId: string | null, reason: string, isRevoked: boolean): void {
    for (const peer of [...this.rtcPeers.values()]) {
      const matchesPeer = Boolean(peerId && peer.peerId === peerId);
      const matchesDevice = Boolean(deviceId && peer.cloudDeviceId === deviceId);
      if (isRevoked && (matchesPeer || matchesDevice)) {
        this.closePeer(peer, reason);
      } else if (matchesPeer && !peer.opened) {
        this.closePeer(peer, reason);
      }
    }
  }

  closeForCloudDevice(cloudDeviceId: string, reason: string): void {
    for (const peer of [...this.rtcPeers.values()]) {
      if (peer.cloudDeviceId === cloudDeviceId) {
        this.closePeer(peer, reason);
      }
    }
  }

  closeAll(reason: string): void {
    for (const peer of [...this.rtcPeers.values()]) {
      this.closePeer(peer, reason);
    }
  }

  /** Adopts an already-authenticated RTC session restored after workspace restart
   * so activeSessionCount, revocation, peer-left and shutdown manage it. */
  adoptRestored(session: RestoredRtcSession): void {
    if (session.signal.aborted || this.d.isClosed()) return;
    const seq = ++this.restoredSeq;
    const key = `restored\0${seq}`;
    const remoteTag = session.remote?.startsWith('cloud:') ? session.remote.slice('cloud:'.length) : '';
    const peerId = remoteTag || `restored-${seq}`;
    const cloudDeviceId = session.cloudDeviceId ?? (remoteTag || null);
    const entry: TrackedRtcPeer = {
      key,
      peerId,
      sessionId: `restored-${seq}`,
      cloudDeviceId,
      remoteDescSet: true,
      opened: true,
      closed: false,
      pendingIce: [],
      opChain: Promise.resolve(),
      restoredClose: (reason) => session.close(reason),
    };
    const onAbort = () => {
      entry.cleanup = undefined;
      if (this.rtcPeers.delete(entry.key)) {
        entry.closed = true;
        this.d.onStateChange();
      }
    };
    entry.cleanup = () => session.signal.removeEventListener('abort', onAbort);
    session.signal.addEventListener('abort', onAbort, { once: true });
    this.rtcPeers.set(key, entry);
    this.d.onStateChange();
  }

  async handleIncomingOffer(fromPeerId: string, sessionId: string, sdp: string, fromDeviceId: string | null): Promise<void> {
    const key = `${fromPeerId}\0${sessionId}`;
    const existing = this.rtcPeers.get(key);
    if (existing && !existing.closed) {
      // In-process ICE restart / renegotiation on the existing peer (fused or L0).
      existing.opChain = existing.opChain.then(async () => {
        const peer = existing.fused ?? existing.transport;
        if (existing.closed || !peer) return;
        try {
          await peer.setRemoteDescription({ type: 'offer', sdp });
          const ans = await peer.createAnswer();
          if (existing.closed) return;
          this.d.sendSignal({
            type: 'answer',
            targetPeerId: fromPeerId,
            sessionId,
            sdp: ans.sdp,
          });
        } catch (e) {
          this.d.logger(`cloud rtc renegotiation (${fromPeerId}): ${(e as Error).message}`);
          this.closePeer(existing, 'renegotiation_failed');
        }
      });
      return;
    }

    if (this.rtcPeers.size >= MAX_RTC_SESSIONS) {
      this.d.logger(`cloud rtc: max concurrent sessions (${MAX_RTC_SESSIONS}) reached; dropping offer from ${fromPeerId}`);
      return;
    }

    const peerInfo = this.d.getSignalPeer(fromPeerId);
    const entry: ActiveRtcPeer = {
      key,
      peerId: fromPeerId,
      sessionId,
      cloudDeviceId: fromDeviceId ?? peerInfo?.deviceId ?? null,
      remoteDescSet: false,
      opened: false,
      closed: false,
      pendingIce: [],
      opChain: Promise.resolve(),
    };
    this.rtcPeers.set(key, entry);
    this.d.onStateChange();

    entry.opChain = this.rtcHelper
      ? this.runInjectedOffer(entry, fromPeerId, sessionId, sdp)
      : this.runFusedOffer(entry, fromPeerId, sessionId, sdp);
  }

  private async runFusedOffer(entry: ActiveRtcPeer, fromPeerId: string, sessionId: string, sdp: string): Promise<void> {
    const iceServers = await this.resolveIceServers();
    if (entry.closed || this.d.isClosed()) {
      this.rtcPeers.delete(entry.key);
      return;
    }

    const remote = entry.cloudDeviceId ? `cloud:${entry.cloudDeviceId}` : `cloud:${fromPeerId}`;
    let fused: FusedRtcServer | null;
    try {
      fused = await this.d.hublink.openFusedRtc(
        {
          ...(iceServers.length > 0 ? { iceServers } : {}),
          includeLoopback: isLoopbackCloudUrl(this.d.getCloudUrl()),
        },
        { remote, addonOpts: this.addonResolveOpts() },
      );
    } catch (e) {
      this.d.logger(`cloud rtc openFusedRtc (${fromPeerId}): ${(e as Error).message}`);
      this.d.setLastError(RemoteErrorCode.CloudRtcUnavailable);
      this.closePeer(entry, 'rtc_open_failed');
      return;
    }

    if (!fused) {
      this.closePeer(entry, 'max_sessions');
      return;
    }
    if (entry.closed || this.d.isClosed()) {
      fused.close('cancelled');
      this.rtcPeers.delete(entry.key);
      return;
    }

    entry.fused = fused;
    fused.onClose(() => {
      this.clearTimers(entry);
      if (this.rtcPeers.delete(entry.key)) {
        entry.closed = true;
        this.d.onStateChange();
      }
    });
    fused.onStateChange((st) => this.watchFailed(entry, st.connectionState));
    fused.onError((err) => this.d.logger(`cloud rtc (${fromPeerId}, ${err.code}): ${err.message}`));

    entry.openTimer = setTimeout(() => {
      entry.openTimer = undefined;
      if (!entry.closed && !entry.opened) {
        this.d.logger(`cloud rtc open timeout (${fromPeerId})`);
        this.closePeer(entry, 'rtc_open_timeout');
      }
    }, this.d.rtcOpenTimeoutMs);
    (entry.openTimer as { unref?: () => void }).unref?.();

    fused.onOpen(() => {
      if (entry.openTimer !== undefined) {
        clearTimeout(entry.openTimer);
        entry.openTimer = undefined;
      }
      if (!entry.closed) entry.opened = true;
    });

    await this.negotiateAnswer(entry, fused, fromPeerId, sessionId, sdp);
  }

  private async runInjectedOffer(entry: ActiveRtcPeer, fromPeerId: string, sessionId: string, sdp: string): Promise<void> {
    const helper = this.rtcHelper!;
    try {
      if (!helper.isEnabled) await helper.setEnabled(true);
    } catch (e) {
      this.d.logger(`cloud rtc helper unavailable: ${(e as Error).message}`);
      this.closePeer(entry, 'helper_unavailable');
      return;
    }

    const iceServers = await this.resolveIceServers();
    if (entry.closed || this.d.isClosed()) {
      this.rtcPeers.delete(entry.key);
      return;
    }

    const sessionOpts: RtcSessionOptions = {
      role: 'answerer',
      ...(iceServers.length > 0 ? { iceServers } : {}),
      includeLoopback: isLoopbackCloudUrl(this.d.getCloudUrl()),
    };

    let transport: RtcTransport;
    try {
      transport = await helper.openSession(sessionOpts);
    } catch (e) {
      this.d.logger(`cloud rtc openSession (${fromPeerId}): ${(e as Error).message}`);
      this.d.setLastError(RemoteErrorCode.CloudRtcUnavailable);
      this.closePeer(entry, 'rtc_open_failed');
      return;
    }

    if (entry.closed || this.d.isClosed()) {
      transport.close('cancelled');
      this.rtcPeers.delete(entry.key);
      return;
    }

    entry.transport = transport;
    transport.onClose(() => {
      this.clearTimers(entry);
      if (this.rtcPeers.delete(entry.key)) {
        entry.closed = true;
        this.d.onStateChange();
      }
    });
    transport.onStateChange((st) => this.watchFailed(entry, st.connectionState));

    const ok = await this.negotiateAnswer(entry, transport, fromPeerId, sessionId, sdp);
    if (!ok) return;

    void transport
      .waitForOpen(this.d.rtcOpenTimeoutMs)
      .then(() => {
        if (entry.closed || this.d.isClosed()) return;
        entry.opened = true;
        const remote = entry.cloudDeviceId ? `cloud:${entry.cloudDeviceId}` : `cloud:${fromPeerId}`;
        void this.d.hublink.acceptTransport(transport, { remote });
      })
      .catch((e) => {
        if (!entry.closed) {
          this.d.logger(`cloud rtc open timeout (${fromPeerId}): ${(e as Error).message}`);
          this.closePeer(entry, 'rtc_open_timeout');
        }
      });
  }

  private async negotiateAnswer(
    entry: ActiveRtcPeer,
    peer: Pick<FusedRtcServer, 'onIceCandidate' | 'setRemoteDescription' | 'addIceCandidate' | 'createAnswer'>,
    fromPeerId: string,
    sessionId: string,
    sdp: string,
  ): Promise<boolean> {
    // Attach ICE listener BEFORE setRemoteDescription / createAnswer so zero candidates are lost,
    // and hold early candidates until the SDP answer has been sent on the wire so the remote peer
    // never receives trickle ICE ahead of the answer.
    let answerSent = false;
    const pendingOutgoingIce: RtcIceCandidate[] = [];
    const emitOutgoingIce = (cand: RtcIceCandidate) => {
      if (entry.closed || !cand.candidate) return;
      this.d.sendSignal({
        type: 'ice',
        targetPeerId: fromPeerId,
        sessionId,
        candidate: cand.candidate,
        sdpMid: cand.sdpMid ?? null,
        sdpMLineIndex: cand.sdpMLineIndex ?? null,
      });
    };
    peer.onIceCandidate((cand) => {
      if (entry.closed || !cand.candidate) return;
      if (!answerSent) {
        if (pendingOutgoingIce.length < MAX_PENDING_ICE) pendingOutgoingIce.push(cand);
        return;
      }
      emitOutgoingIce(cand);
    });

    try {
      await peer.setRemoteDescription({ type: 'offer', sdp });
      if (entry.closed) return false;
      entry.remoteDescSet = true;
      for (const cand of entry.pendingIce.splice(0)) {
        peer.addIceCandidate(cand);
      }
      const answer = await peer.createAnswer();
      if (entry.closed) return false;
      this.d.sendSignal({
        type: 'answer',
        targetPeerId: fromPeerId,
        sessionId,
        sdp: answer.sdp,
      });
      answerSent = true;
      for (const cand of pendingOutgoingIce.splice(0)) {
        emitOutgoingIce(cand);
      }
      return true;
    } catch (e) {
      this.d.logger(`cloud rtc handshake (${fromPeerId}): ${(e as Error).message}`);
      this.closePeer(entry, 'sdp_failed');
      return false;
    }
  }

  handleIncomingIce(fromPeerId: string, sessionId: string, cand: RtcIceCandidate): void {
    const key = `${fromPeerId}\0${sessionId}`;
    const entry = this.rtcPeers.get(key);
    if (!entry || entry.closed) return;
    const peer = entry.fused ?? entry.transport;
    if (peer && entry.remoteDescSet) {
      peer.addIceCandidate(cand);
      return;
    }
    if (entry.pendingIce.length < MAX_PENDING_ICE) {
      entry.pendingIce.push(cand);
    }
  }

  private addonResolveOpts(): LoadNativeAddonOptions {
    return {
      ...(this.d.nativeAddonPath ? { addonPath: this.d.nativeAddonPath } : {}),
      ...(this.d.instance ? { instance: this.d.instance } : {}),
      ...(this.d.env ? { env: this.d.env } : {}),
      ...(this.d.devDir !== undefined ? { devDir: this.d.devDir } : {}),
      ...(this.d.platform ? { platform: this.d.platform } : {}),
    };
  }

  private async resolveIceServers(): Promise<RtcIceServer[]> {
    const cloudUrl = this.d.getCloudUrl();
    const creds = this.d.getCreds();
    if (this.lastTurn && this.lastTurn.expiresAt <= this.d.now() + 30_000 && cloudUrl && creds) {
      try {
        const refreshed = await this.d.http.cloudJson<{ turn?: unknown }>(cloudUrl, '/v1/turn/credentials', {
          method: 'POST',
          token: creds.token,
          body: { hubId: this.d.hubId },
        });
        const parsed = parseTurnCredentials(refreshed.turn, this.d.now);
        if (parsed) this.lastTurn = parsed;
      } catch {
        // Use previously issued TURN credentials if refresh fails.
      }
    }
    return this.lastTurn ? buildIceServers(undefined, this.lastTurn) : [];
  }

  /** Ends a peer whose connection stays `failed` for the grace; one that
   * connects again (an ICE restart) keeps going. */
  private watchFailed(entry: ActiveRtcPeer, state: string): void {
    if (entry.closed) return;
    if (state === 'connected') {
      this.clearFailed(entry.key);
      return;
    }
    if (state !== 'failed' || this.failedTimers.has(entry.key)) return;
    const timer = setTimeout(() => {
      this.failedTimers.delete(entry.key);
      this.d.logger(`cloud rtc (${entry.peerId}): the connection failed and did not recover`);
      this.closePeer(entry, 'rtc_failed');
    }, this.d.rtcFailedGraceMs ?? RTC_FAILED_GRACE_MS);
    (timer as { unref?: () => void }).unref?.();
    this.failedTimers.set(entry.key, timer);
  }

  private clearFailed(key: string): void {
    const timer = this.failedTimers.get(key);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.failedTimers.delete(key);
  }

  private clearTimers(entry: ActiveRtcPeer): void {
    this.clearFailed(entry.key);
    if (entry.openTimer !== undefined) {
      clearTimeout(entry.openTimer);
      entry.openTimer = undefined;
    }
  }

  private closePeer(entry: TrackedRtcPeer, reason: string): void {
    if (entry.closed) return;
    this.clearTimers(entry);
    entry.cleanup?.();
    entry.cleanup = undefined;
    entry.closed = true;
    entry.pendingIce.length = 0;
    const removed = this.rtcPeers.delete(entry.key);
    try {
      entry.fused?.close(reason);
      entry.transport?.close(reason);
      entry.restoredClose?.(reason);
    } catch {
      // ignore close errors
    }
    if (removed) this.d.onStateChange();
  }
}
