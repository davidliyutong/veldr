// Lazy Go/Pion WebRTC answerer bridge: binary resolution, TURN refresh,
// incoming SDP offer / ICE restart renegotiation, ICE buffering, and handoff
// of opened `rtc` Transports straight into HublinkServer for Noise IK.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { env as brandEnv, SLUG } from '#shared/lib/brand.ts';
import { nativeDevDir } from '#shared/lib/nativedev.ts';
import { nativeDevFile } from '#shared/lib/nativefile.ts';
import type { Logger } from '#shared/lib/log.ts';
import { RtcHelperManager, type RtcSessionOptions, type RtcTransport } from '#shared/proto/hublink-transports/rtc.ts';
import type { RtcIceCandidate, RtcIceServer } from '#shared/proto/hublink-transports/rtcProto.ts';
import { isLoopbackCloudUrl } from '../listen.ts';
import { RemoteErrorCode } from '../remote-types.ts';
import type { HublinkServer } from '../server.ts';
import type { CloudHttpClient } from './http.ts';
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

/** Resolves the Go/Pion WebRTC helper binary (`<slug>-rtc[.exe]`) in priority order:
 * 1. Injected `rtcBin` option
 * 2. `${ENV_PREFIX}RTC_BIN` environment variable
 * 3. Sibling of the hub executable
 * 4. `dist/native/rtc-<os>-<arch>[.exe]` (native/build.sh) of the repository, in a run from the
 *    sources only (nativeDevDir): never a directory of the working directory's
 */
export function resolveRtcBinary(opts: {
  readonly rtcBin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly execPath?: string;
  /** dist/native of a run from the sources (nativeDevDir); none in a compiled hub. */
  readonly devDir?: string | null;
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly exists?: (path: string) => boolean;
}): string | undefined {
  const explicit = opts.rtcBin?.trim();
  if (explicit) return explicit;
  const fromEnv = opts.env?.[brandEnv('RTC_BIN')]?.trim();
  if (fromEnv) return fromEnv;

  const platform = opts.platform ?? process.platform;
  const ext = platform === 'win32' ? '.exe' : '';
  const binName = `${SLUG}-rtc${ext}`;
  const exists = opts.exists ?? existsSync;

  const execPath = opts.execPath ?? process.execPath;
  if (execPath) {
    const sibling = join(dirname(execPath), binName);
    if (exists(sibling)) return sibling;
  }

  const dev = nativeDevFile('rtc', platform, opts.arch ?? process.arch);
  const devDir = opts.devDir === undefined ? nativeDevDir() : opts.devDir;
  if (!dev || !devDir) return undefined;
  const candidate = join(devDir, dev);
  return exists(candidate) ? candidate : undefined;
}

/** How long a peer connection may stay `failed` (ICE lost the other side:
 * a phone that locked or left the network) before the bridge ends it, unless
 * an ICE restart brings it back meanwhile. The helper ends such a peer itself
 * after its own, shorter grace (native/rtc); this one covers a helper that
 * did not. */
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
  readonly rtcBin?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly execPath?: string;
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

export class CloudRtcBridge {
  private readonly d: CloudRtcBridgeDeps;
  private rtcHelper?: CloudRtcHelper;
  private readonly rtcHelperInjected: boolean;
  private lastTurn?: TurnCredentials;
  private readonly rtcPeers = new Map<string, ActiveRtcPeer>();
  /** The peers whose connection failed, each ended when its grace runs out. */
  private readonly failedTimers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(deps: CloudRtcBridgeDeps) {
    this.d = deps;
    if (deps.rtcHelper) {
      this.rtcHelper = deps.rtcHelper;
      this.rtcHelperInjected = true;
    } else {
      this.rtcHelperInjected = false;
    }
  }

  get activeSessionCount(): number {
    return this.rtcPeers.size;
  }

  get isAvailable(): boolean {
    return this.rtcHelperInjected || Boolean(this.resolveRtcBin());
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
  }

  async shutdownHelper(reason: string): Promise<void> {
    if (this.rtcHelper) {
      await this.rtcHelper.shutdown(reason).catch(() => {});
    }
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

  async handleIncomingOffer(fromPeerId: string, sessionId: string, sdp: string, fromDeviceId: string | null): Promise<void> {
    const key = `${fromPeerId}\0${sessionId}`;
    const existing = this.rtcPeers.get(key);
    if (existing && !existing.closed) {
      // In-process ICE restart / renegotiation on the existing L0 RtcTransport.
      existing.opChain = existing.opChain.then(async () => {
        if (existing.closed || !existing.transport) return;
        try {
          await existing.transport.setRemoteDescription({ type: 'offer', sdp });
          const ans = await existing.transport.createAnswer();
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

    const run = async () => {
      let helper: CloudRtcHelper;
      try {
        helper = this.ensureRtcHelper();
        if (!helper.isEnabled) await helper.setEnabled(true);
      } catch (e) {
        this.d.logger(`cloud rtc helper unavailable: ${(e as Error).message}`);
        this.closePeer(entry, 'helper_unavailable');
        return;
      }

      const iceServers = await this.resolveIceServers();
      if (entry.closed || this.d.isClosed()) {
        this.rtcPeers.delete(key);
        return;
      }

      const sessionOpts: RtcSessionOptions = {
        role: 'answerer',
        ...(iceServers.length > 0 ? { iceServers } : {}),
        enableMedia: false,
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
        this.rtcPeers.delete(key);
        return;
      }

      entry.transport = transport;
      transport.onClose(() => {
        this.clearFailed(key);
        if (this.rtcPeers.delete(key)) {
          entry.closed = true;
          this.d.onStateChange();
        }
      });
      transport.onStateChange((st) => this.watchFailed(entry, st.connectionState));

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
      transport.onIceCandidate((cand) => {
        if (entry.closed || !cand.candidate) return;
        if (!answerSent) {
          if (pendingOutgoingIce.length < MAX_PENDING_ICE) pendingOutgoingIce.push(cand);
          return;
        }
        emitOutgoingIce(cand);
      });

      try {
        await transport.setRemoteDescription({ type: 'offer', sdp });
        if (entry.closed) return;
        entry.remoteDescSet = true;
        for (const cand of entry.pendingIce.splice(0)) {
          transport.addIceCandidate(cand);
        }
        const answer = await transport.createAnswer();
        if (entry.closed) return;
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
      } catch (e) {
        this.d.logger(`cloud rtc handshake (${fromPeerId}): ${(e as Error).message}`);
        this.closePeer(entry, 'sdp_failed');
        return;
      }

      // Wait for all 3 ordered hublink DataChannels (`control`, `events`, `bulk`) to open,
      // then hand the L0 `rtc` Transport directly to HublinkServer for Noise IK authentication.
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
    };

    entry.opChain = run();
  }

  handleIncomingIce(fromPeerId: string, sessionId: string, cand: RtcIceCandidate): void {
    const key = `${fromPeerId}\0${sessionId}`;
    const entry = this.rtcPeers.get(key);
    if (!entry || entry.closed) return;
    if (entry.transport && entry.remoteDescSet) {
      entry.transport.addIceCandidate(cand);
      return;
    }
    if (entry.pendingIce.length < MAX_PENDING_ICE) {
      entry.pendingIce.push(cand);
    }
  }

  private resolveRtcBin(): string | undefined {
    return resolveRtcBinary({
      rtcBin: this.d.rtcBin,
      env: this.d.env ?? process.env,
      execPath: this.d.execPath ?? process.execPath,
      devDir: this.d.devDir,
      platform: this.d.platform ?? process.platform,
    });
  }

  private ensureRtcHelper(): CloudRtcHelper {
    if (this.rtcHelper) return this.rtcHelper;
    const bin = this.resolveRtcBin();
    if (!bin) {
      this.d.setLastError(RemoteErrorCode.CloudRtcUnavailable);
      this.d.onStateChange();
      throw new Error('WebRTC transport helper binary is unavailable');
    }
    this.rtcHelper = new RtcHelperManager({
      enabled: true,
      binaryPath: bin,
      maxSessions: MAX_RTC_SESSIONS,
      onStderr: (line) => this.d.logger(`rtc-helper: ${line}`),
      onError: (err, sid) => this.d.logger(`rtc-helper error (sid=${sid}, code=${err.code}): ${err.message}`),
    });
    return this.rtcHelper;
  }

  private async resolveIceServers(): Promise<RtcIceServer[]> {
    // Refresh TURN credentials if close to expiry (best-effort).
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
    const servers: RtcIceServer[] = [];
    if (this.lastTurn && this.lastTurn.urls.length > 0) {
      const stunUrls: string[] = [];
      const turnUrls: string[] = [];
      const seen = new Set<string>();
      for (const raw of this.lastTurn.urls) {
        const u = raw.trim();
        if (!u || seen.has(u)) continue;
        seen.add(u);
        if (/^stuns?:/i.test(u)) stunUrls.push(u);
        else if (/^turns?:/i.test(u)) turnUrls.push(u);
      }
      if (stunUrls.length > 0) {
        servers.push({ urls: stunUrls });
      }
      const username = this.lastTurn.username.trim();
      const credential = this.lastTurn.credential.trim();
      if (turnUrls.length > 0 && username && credential) {
        servers.push({ urls: turnUrls, username, credential });
      }
    }
    return servers;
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

  private closePeer(entry: ActiveRtcPeer, reason: string): void {
    if (entry.closed) return;
    this.clearFailed(entry.key);
    entry.closed = true;
    entry.pendingIce.length = 0;
    const removed = this.rtcPeers.delete(entry.key);
    try {
      entry.transport?.close(reason);
    } catch {
      // ignore close errors
    }
    if (removed) this.d.onStateChange();
  }
}
