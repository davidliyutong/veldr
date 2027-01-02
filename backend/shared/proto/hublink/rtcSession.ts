// In-process fused WebRTC (`str0m`) + Noise IK + 3-lane L1 Mux sessions
// (`net-rtc` + `net-hublink` via `native.node`), where WebRTC DataChannels
// feed directly into Noise IK + L1 Mux inside Rust memory with zero stdio
// framing and zero L0 JS round-trips.
//
// Lives in hublink L2 (`shared/proto/hublink/`) so `hublink-transports/rtc.ts`
// stays strictly L0. NOT imported by Mobile PWA.
import type { LoadNativeAddonOptions, NativeAddon, NativeFusedRtcClient, NativeFusedRtcServer, NativeRtcEvent } from '../../native/index';
import {
  eventToIce,
  eventToRtcError,
  resolveRtcAddon,
  toNativeIce,
  toNativeRtcConfig,
  toRtcError,
  RtcTransportError,
  type RtcConnectionStateEvent,
  type RtcIceCandidate,
  type RtcIceRestartEvent,
  type RtcOpenInfo,
  type RtcSessionDescription,
  type RtcSessionOptions,
} from '../hublink-transports/rtc';
import type { X25519KeyPair } from './crypto';
import type { Hello } from './hello';
import { parseNativeHandshakeError, toNativeMuxOptions, wrapNativeHublinkSession, type NativeMuxCallbacks } from './nativeSession';
import type { DeviceLookupResult, HublinkSession, LookupDevice, SessionMuxOptions } from './session';
import { MIN_MAX_MESSAGE } from './transport';

export interface FusedRtcClientOptions {
  readonly hello: Hello;
  readonly staticKeyPair: X25519KeyPair;
  readonly serverStaticPubKey: Uint8Array;
  readonly handshakeTimeoutMs?: number;
  readonly mux?: SessionMuxOptions;
}

export type ServiceRtc = Omit<NativeFusedRtcServer, 'nextDeviceLookup' | 'waitSession'> & {
  connect(hooks?: NativeMuxCallbacks): Promise<HublinkSession>;
};

export interface FusedRtcServerOptions {
  readonly hello: Hello;
  readonly staticKeyPair: X25519KeyPair;
  readonly lookupDevice: LookupDevice;
  readonly handshakeTimeoutMs?: number;
  readonly rejectCloseDelayMs?: number;
  readonly mux?: SessionMuxOptions;
}

class FusedRtcEventsBase {
  protected readonly iceListeners = new Set<(cand: RtcIceCandidate) => void>();
  protected readonly stateListeners = new Set<(state: RtcConnectionStateEvent) => void>();
  protected readonly iceRestartListeners = new Set<(ev: RtcIceRestartEvent) => void>();
  protected readonly openListeners = new Set<(info: RtcOpenInfo) => void>();
  protected readonly errorListeners = new Set<(err: RtcTransportError) => void>();
  protected readonly closeListeners = new Set<(reason: string) => void>();

  protected _isOpen = false;
  protected _isClosed = false;
  protected _closeReason = '';
  protected _openInfo?: RtcOpenInfo;
  protected _iceRestartCount = 0;

  get isOpen(): boolean {
    return this._isOpen;
  }

  get isClosed(): boolean {
    return this._isClosed;
  }

  get iceRestartCount(): number {
    return this._iceRestartCount;
  }

  onIceCandidate(fn: (cand: RtcIceCandidate) => void): void {
    if (!this._isClosed) this.iceListeners.add(fn);
  }

  onStateChange(fn: (state: RtcConnectionStateEvent) => void): void {
    if (!this._isClosed) this.stateListeners.add(fn);
  }

  onIceRestart(fn: (ev: RtcIceRestartEvent) => void): void {
    if (!this._isClosed) this.iceRestartListeners.add(fn);
  }

  onOpen(fn: (info: RtcOpenInfo) => void): void {
    if (this._isOpen && this._openInfo) {
      fn(this._openInfo);
      return;
    }
    if (!this._isClosed) this.openListeners.add(fn);
  }

  onError(fn: (err: RtcTransportError) => void): () => void {
    if (this._isClosed) return () => {};
    this.errorListeners.add(fn);
    return () => {
      this.errorListeners.delete(fn);
    };
  }

  onClose(fn: (reason: string) => void): void {
    if (this._isClosed) {
      fn(this._closeReason);
      return;
    }
    this.closeListeners.add(fn);
  }

  protected emitError(err: RtcTransportError): void {
    for (const fn of [...this.errorListeners]) fn(err);
  }

  protected finishClosed(reason: string): void {
    if (this._isClosed) return;
    this._isClosed = true;
    this._closeReason = reason;
    this.iceListeners.clear();
    this.stateListeners.clear();
    this.iceRestartListeners.clear();
    this.openListeners.clear();
    this.errorListeners.clear();
    for (const fn of [...this.closeListeners]) fn(reason);
    this.closeListeners.clear();
  }

  protected dispatchEvent(ev: NativeRtcEvent): boolean {
    if (this._isClosed) return true;
    switch (ev.op) {
      case 'iceCandidate': {
        const cand = eventToIce(ev);
        for (const fn of [...this.iceListeners]) fn(cand);
        return false;
      }
      case 'state': {
        const st: RtcConnectionStateEvent = {
          connectionState: ev.connectionState ?? '',
          iceConnectionState: ev.iceConnectionState ?? '',
          iceGatheringState: ev.iceGatheringState ?? '',
        };
        for (const fn of [...this.stateListeners]) fn(st);
        return false;
      }
      case 'open': {
        const info: RtcOpenInfo = {
          maxMessage: Math.max(MIN_MAX_MESSAGE, ev.maxMessage ?? MIN_MAX_MESSAGE),
          lanes: ev.lanes ?? ['control', 'events', 'bulk'],
        };
        this._isOpen = true;
        this._openInfo = info;
        for (const fn of [...this.openListeners]) fn(info);
        this.openListeners.clear();
        return false;
      }
      case 'iceRestart': {
        const phase = (ev.phase ?? 'started') as RtcIceRestartEvent['phase'];
        const generation = ev.generation ?? this._iceRestartCount;
        if (phase === 'started') this._iceRestartCount = Math.max(this._iceRestartCount, generation);
        const restartEv: RtcIceRestartEvent = {
          phase,
          generation,
          ...(ev.message !== undefined ? { message: ev.message } : {}),
        };
        for (const fn of [...this.iceRestartListeners]) fn(restartEv);
        return false;
      }
      case 'error': {
        this.emitError(eventToRtcError(ev));
        return false;
      }
      case 'closed': {
        this.finishClosed(ev.reason || 'closed');
        return true;
      }
      default:
        return false;
    }
  }
}

/** Offerer handle for a fused Rust WebRTC + Noise IK + 3-lane L1 session. */
export class FusedRtcClient extends FusedRtcEventsBase {
  private readonly native: NativeFusedRtcClient;

  constructor(native: NativeFusedRtcClient) {
    super();
    this.native = native;
    void this.pumpEvents();
  }

  async createOffer(iceRestart = false): Promise<RtcSessionDescription> {
    if (this._isClosed) throw new RtcTransportError('session_closed', 'rtc session closed');
    try {
      return await this.native.createOffer(iceRestart);
    } catch (err) {
      throw toRtcError(err, 'offer_failed');
    }
  }

  async setRemoteDescription(desc: RtcSessionDescription): Promise<void> {
    if (this._isClosed) throw new RtcTransportError('session_closed', 'rtc session closed');
    try {
      await this.native.setRemoteDescription(desc);
    } catch (err) {
      throw toRtcError(err, 'remote_desc_failed');
    }
  }

  addIceCandidate(cand: RtcIceCandidate): void {
    if (this._isClosed) return;
    void this.native.addIceCandidate(toNativeIce(cand)).catch((err) => {
      if (!this._isClosed) this.emitError(toRtcError(err, 'ice_candidate_failed'));
    });
  }

  async iceRestart(): Promise<RtcSessionDescription> {
    if (this._isClosed) throw new RtcTransportError('session_closed', 'rtc session closed');
    try {
      return await this.native.iceRestart();
    } catch (err) {
      throw toRtcError(err, 'ice_restart_failed');
    }
  }

  close(reason = 'closed'): void {
    if (this._isClosed) return;
    this.native.close(reason);
    this.finishClosed(reason);
  }

  /** Awaits completion of the fused Rust Noise IK handshake and returns the
   * authenticated `HublinkSession` backed directly by Rust L1 Mux. */
  async waitSession(callbacks?: NativeMuxCallbacks): Promise<HublinkSession> {
    try {
      const nativeSession = await this.native.waitSession();
      return wrapNativeHublinkSession(nativeSession, callbacks);
    } catch (err) {
      const hs = parseNativeHandshakeError(err);
      if (hs) throw hs;
      throw toRtcError(err, 'session_closed');
    }
  }

  private async pumpEvents(): Promise<void> {
    for (;;) {
      let ev: NativeRtcEvent | null;
      try {
        ev = await this.native.nextEvent();
      } catch {
        this.finishClosed('closed');
        return;
      }
      if (!ev) {
        this.finishClosed('closed');
        return;
      }
      if (this.dispatchEvent(ev)) return;
    }
  }
}

/** Answerer handle for a fused Rust WebRTC + Noise IK + 3-lane L1 session. */
export class FusedRtcServer extends FusedRtcEventsBase {
  private readonly native: NativeFusedRtcServer | ServiceRtc;

  constructor(owner: { service: ServiceRtc } | { native: NativeFusedRtcServer; lookupDevice: LookupDevice }) {
    super();
    this.native = 'service' in owner ? owner.service : owner.native;
    void this.pumpEvents();
    if ('native' in owner) void this.pumpDeviceLookup(owner.native, owner.lookupDevice);
  }

  async createAnswer(): Promise<RtcSessionDescription> {
    if (this._isClosed) throw new RtcTransportError('session_closed', 'rtc session closed');
    try {
      return await this.native.createAnswer();
    } catch (err) {
      throw toRtcError(err, 'answer_failed');
    }
  }

  async setRemoteDescription(desc: RtcSessionDescription): Promise<void> {
    if (this._isClosed) throw new RtcTransportError('session_closed', 'rtc session closed');
    try {
      await this.native.setRemoteDescription(desc);
    } catch (err) {
      throw toRtcError(err, 'remote_desc_failed');
    }
  }

  addIceCandidate(cand: RtcIceCandidate): void {
    if (this._isClosed) return;
    void this.native.addIceCandidate(toNativeIce(cand)).catch((err) => {
      if (!this._isClosed) this.emitError(toRtcError(err, 'ice_candidate_failed'));
    });
  }

  close(reason = 'closed'): void {
    if (this._isClosed) return;
    this.native.close(reason);
    this.finishClosed(reason);
  }

  /** Awaits completion of the fused Rust Noise IK handshake and returns the
   * authenticated `HublinkSession` backed directly by Rust L1 Mux. */
  async waitSession(callbacks?: NativeMuxCallbacks): Promise<HublinkSession> {
    try {
      if ('connect' in this.native) return await this.native.connect(callbacks);
      const nativeSession = await this.native.waitSession();
      return wrapNativeHublinkSession(nativeSession, callbacks);
    } catch (err) {
      const hs = parseNativeHandshakeError(err);
      if (hs) throw hs;
      throw toRtcError(err, 'session_closed');
    }
  }

  private async pumpEvents(): Promise<void> {
    for (;;) {
      let ev: NativeRtcEvent | null;
      try {
        ev = await this.native.nextEvent();
      } catch {
        this.finishClosed('closed');
        return;
      }
      if (!ev) {
        this.finishClosed('closed');
        return;
      }
      if (this.dispatchEvent(ev)) return;
    }
  }

  private async pumpDeviceLookup(native: NativeFusedRtcServer, lookupDevice: LookupDevice): Promise<void> {
    let req;
    try {
      req = await native.nextDeviceLookup();
    } catch {
      return;
    }
    if (!req) return;
    try {
      const res: DeviceLookupResult = await lookupDevice(Uint8Array.from(req.pubkey), req.hello);
      switch (res.status) {
        case 'ok':
          req.resolveOk(res.deviceId);
          break;
        case 'unknown':
          req.resolveUnknown(res.allowPairing === true);
          break;
        case 'revoked':
          req.resolveRevoked();
          break;
        case 'drop':
          req.resolveDrop(res.reason);
          break;
      }
    } catch (err) {
      req.reject(err instanceof Error ? err.message : String(err));
    }
  }
}

/** Starts a fused Rust WebRTC (`str0m`) + Noise IK + 3-lane L1 offerer session. */
export async function startFusedRtcClient(
  rtcOpts: Omit<RtcSessionOptions, 'role'>,
  clientOpts: FusedRtcClientOptions,
  addonOpts?: { addon?: NativeAddon } & LoadNativeAddonOptions,
): Promise<FusedRtcClient> {
  const addon = await resolveRtcAddon(addonOpts);
  try {
    const native = await addon.rtcStartFusedClient(toNativeRtcConfig({ ...rtcOpts, role: 'offerer' }), {
      hello: {
        proto: { min: clientOpts.hello.proto.min, max: clientOpts.hello.proto.max },
        api: { min: clientOpts.hello.api.min, max: clientOpts.hello.api.max },
        caps: [...clientOpts.hello.caps],
        build: clientOpts.hello.build,
      },
      staticPrivateKey: clientOpts.staticKeyPair.privateKey,
      staticPublicKey: clientOpts.staticKeyPair.publicKey,
      serverStaticPubKey: clientOpts.serverStaticPubKey,
      ...(clientOpts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: clientOpts.handshakeTimeoutMs } : {}),
      mux: toNativeMuxOptions(clientOpts.mux),
    });
    return new FusedRtcClient(native);
  } catch (err) {
    throw toRtcError(err, 'init_failed');
  }
}

/** Starts a fused Rust WebRTC (`str0m`) + Noise IK + 3-lane L1 answerer session. */
export async function startFusedRtcServer(
  rtcOpts: Omit<RtcSessionOptions, 'role'>,
  serverOpts: FusedRtcServerOptions | ((config: ReturnType<typeof toNativeRtcConfig>) => Promise<ServiceRtc>),
  addonOpts?: { addon?: NativeAddon } & LoadNativeAddonOptions,
): Promise<FusedRtcServer> {
  if (typeof serverOpts === 'function') {
    const service = await serverOpts(toNativeRtcConfig({ ...rtcOpts, role: 'answerer' }));
    return new FusedRtcServer({ service });
  }
  const addon = await resolveRtcAddon(addonOpts);
  try {
    const native = await addon.rtcStartFusedServer(toNativeRtcConfig({ ...rtcOpts, role: 'answerer' }), {
      hello: {
        proto: { min: serverOpts.hello.proto.min, max: serverOpts.hello.proto.max },
        api: { min: serverOpts.hello.api.min, max: serverOpts.hello.api.max },
        caps: [...serverOpts.hello.caps],
        build: serverOpts.hello.build,
      },
      staticPrivateKey: serverOpts.staticKeyPair.privateKey,
      staticPublicKey: serverOpts.staticKeyPair.publicKey,
      ...(serverOpts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: serverOpts.handshakeTimeoutMs } : {}),
      ...(serverOpts.rejectCloseDelayMs !== undefined ? { rejectCloseDelayMs: serverOpts.rejectCloseDelayMs } : {}),
      mux: toNativeMuxOptions(serverOpts.mux),
    });
    return new FusedRtcServer({ native, lookupDevice: serverOpts.lookupDevice });
  } catch (err) {
    throw toRtcError(err, 'init_failed');
  }
}
