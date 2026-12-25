// @state rtc-sessions | In-process Rust str0m peer and session ID | shutdown, ICE failure or peer close | open a fresh peer when needed | cancel timers, reject pending operations and release lanes | Native Rust WebRTC addon
// In-process WebRTC L0 transport backed by Rust `net-rtc` (`str0m`) through
// the core N-API addon (`native.node`) — zero Go subprocesses, zero stdio
// framing, zero Pause/Drain pipe hacks.
//
// Exposes standalone L0 `RtcHelperManager` / `RtcTransport` (`rtcCreatePeer`),
// where Noise IK + L1 stay above L0 (used by browser-parity Mobile E2E clients
// and L0 transport tests). Fused L2 sessions live in `hublink/rtcSession.ts`.
import {
  getLoadedNativeAddonSync,
  loadNativeAddon,
  type LoadNativeAddonOptions,
  type NativeAddon,
  type NativeRtcEvent,
  type NativeRtcIceCandidate,
  type NativeRtcPeer,
  type NativeRtcSessionConfig,
} from '../../native/index';
import { DEFAULT_PENDING_BYTES, LaneReceiver, MIN_MAX_MESSAGE, type Lane, type LaneClass, type Transport } from './transport';

export interface RtcIceServer {
  readonly urls: readonly string[];
  readonly username?: string;
  readonly credential?: string;
}

export interface RtcSessionDescription {
  readonly type: 'offer' | 'answer';
  readonly sdp: string;
  readonly iceRestart?: boolean;
}

export interface RtcIceCandidate {
  readonly candidate: string;
  readonly sdpMid?: string;
  readonly sdpMLineIndex?: number;
  readonly usernameFragment?: string;
}

const RTC_ERROR_CODES = [
  'remote_disabled',
  'max_sessions_reached',
  'helper_unavailable',
  'session_closed',
  'timeout',
  'protocol_error',
  'ice_server_unsupported',
  'invalid_config',
  'message_too_large',
  'send_failed',
  'shutting_down',
  'init_failed',
  'offer_failed',
  'answer_failed',
  'remote_desc_failed',
  'ice_candidate_failed',
  'ice_candidate_error',
  'ice_restart_failed',
  'datachannel_error',
  'datachannel_closed',
  'invalid_channel_config',
  'max_message_too_small',
] as const;
export type RtcErrorCode = (typeof RTC_ERROR_CODES)[number];
const KNOWN_RTC_ERROR_CODES = new Set<string>(RTC_ERROR_CODES);

export class RtcTransportError extends Error {
  readonly code: RtcErrorCode;
  readonly helperCode?: string;
  readonly opRef?: string;

  constructor(code: RtcErrorCode, message: string, opts?: { helperCode?: string; opRef?: string }) {
    super(message);
    this.name = 'RtcTransportError';
    this.code = code;
    this.helperCode = opts?.helperCode;
    this.opRef = opts?.opRef;
  }
}

const CODED_ERR_RE = /^\[([A-Za-z0-9_]+)\]\s*(.*)$/s;

export function toRtcError(err: unknown, fallback: RtcErrorCode = 'protocol_error'): RtcTransportError {
  if (err instanceof RtcTransportError) return err;
  const raw = err instanceof Error ? err.message : String(err);
  const match = CODED_ERR_RE.exec(raw);
  if (match) {
    const rawCode = match[1]!;
    const code: RtcErrorCode = KNOWN_RTC_ERROR_CODES.has(rawCode) ? (rawCode as RtcErrorCode) : fallback;
    return new RtcTransportError(code, `${rawCode}: ${match[2] || raw}`, { helperCode: rawCode });
  }
  return new RtcTransportError(fallback, raw);
}

export function eventToRtcError(ev: NativeRtcEvent): RtcTransportError {
  const rawCode = ev.code || 'protocol_error';
  const code: RtcErrorCode = KNOWN_RTC_ERROR_CODES.has(rawCode) ? (rawCode as RtcErrorCode) : 'protocol_error';
  return new RtcTransportError(code, `${rawCode}: ${ev.message || rawCode}`, {
    helperCode: rawCode,
    opRef: ev.opRef || undefined,
  });
}

export interface RtcHelperOptions {
  /** Remote connectivity gate: sessions are refused unless enabled is true. Default: false. */
  readonly enabled?: boolean;
  /** Optional pre-loaded native addon instance. */
  readonly addon?: NativeAddon;
  /** Optional explicit path to `native.node`. */
  readonly addonPath?: string;
  /** Host-private directory for SHA-256 verified embedded extraction (compiled binaries). */
  readonly hostDir?: string;
  /** Instance name used to derive `hostDir`. */
  readonly instance?: string;
  /** Override dev `dist/native` lookup (`null` disables dev fallback). */
  readonly devDir?: string | null;
  /** Maximum concurrent WebRTC sessions handled by this manager (default 32, max 256). */
  readonly maxSessions?: number;
  /** Optional callback for asynchronous transport errors. */
  readonly onError?: (err: RtcTransportError, sid: number) => void;
}

export interface RtcSessionOptions {
  readonly role: 'offerer' | 'answerer';
  readonly iceServers?: readonly RtcIceServer[];
  readonly highWaterMark?: number;
  readonly lowWaterMark?: number;
  readonly maxMessageSize?: number;
  readonly maxMessageCap?: number;
  /** Allow loopback ICE candidates (for local testing). */
  readonly includeLoopback?: boolean;
  /** Grace duration in ms while ICE stays `failed` before closing (default 15_000). */
  readonly failedGraceMs?: number;
  /** Maximum bytes queued per lane before an onMessage receiver is registered (default 4 MiB). */
  readonly preHandlerQueueCap?: number;
}

export interface RtcOpenInfo {
  readonly maxMessage: number;
  readonly lanes: readonly string[];
}

export interface RtcConnectionStateEvent {
  readonly connectionState: string;
  readonly iceConnectionState: string;
  readonly iceGatheringState: string;
}

export interface RtcIceRestartEvent {
  readonly phase: 'started' | 'completed' | 'failed';
  readonly generation: number;
  readonly message?: string;
}

export interface RtcTransport extends Transport {
  readonly kind: 'rtc';
  readonly sid: number;
  readonly role: 'offerer' | 'answerer';
  readonly isOpen: boolean;
  readonly iceRestartCount: number;
  createOffer(): Promise<RtcSessionDescription>;
  createAnswer(): Promise<RtcSessionDescription>;
  setRemoteDescription(desc: RtcSessionDescription): Promise<void>;
  addIceCandidate(cand: RtcIceCandidate): void;
  /** Triggers an in-process ICE restart in Rust `str0m` without closing L0 or resetting upper layers. */
  iceRestart(): Promise<RtcSessionDescription>;
  waitForOpen(timeoutMs?: number): Promise<RtcOpenInfo>;
  onIceCandidate(fn: (cand: RtcIceCandidate) => void): void;
  onStateChange(fn: (state: RtcConnectionStateEvent) => void): void;
  onIceRestart(fn: (ev: RtcIceRestartEvent) => void): void;
  onError(fn: (err: RtcTransportError) => void): () => void;
}

const DEFAULT_MAX_SESSIONS = 32;
const ABSOLUTE_MAX_SESSIONS = 256;
const DEFAULT_HIGH_WATER_MARK = 1 << 20; // 1 MiB
const DEFAULT_LOW_WATER_MARK = 256 << 10; // 256 KiB

export function toNativeRtcConfig(opts: RtcSessionOptions): NativeRtcSessionConfig {
  return {
    role: opts.role,
    ...(opts.iceServers && opts.iceServers.length > 0
      ? {
          iceServers: opts.iceServers.map((s) => ({
            urls: [...s.urls],
            ...(s.username !== undefined ? { username: s.username } : {}),
            ...(s.credential !== undefined ? { credential: s.credential } : {}),
          })),
        }
      : {}),
    ...(opts.highWaterMark !== undefined ? { highWaterMark: opts.highWaterMark } : {}),
    ...(opts.lowWaterMark !== undefined ? { lowWaterMark: opts.lowWaterMark } : {}),
    ...(opts.maxMessageSize !== undefined ? { maxMessageSize: opts.maxMessageSize } : {}),
    ...(opts.maxMessageCap !== undefined ? { maxMessageCap: opts.maxMessageCap } : {}),
    ...(opts.includeLoopback !== undefined ? { includeLoopback: opts.includeLoopback } : {}),
    ...(opts.failedGraceMs !== undefined ? { failedGraceMs: opts.failedGraceMs } : {}),
  };
}

export function toNativeIce(cand: RtcIceCandidate): NativeRtcIceCandidate {
  return {
    candidate: cand.candidate,
    ...(cand.sdpMid !== undefined ? { sdpMid: cand.sdpMid } : {}),
    ...(cand.sdpMLineIndex !== undefined ? { sdpMLineIndex: cand.sdpMLineIndex } : {}),
    ...(cand.usernameFragment !== undefined ? { usernameFragment: cand.usernameFragment } : {}),
  };
}

export function eventToIce(ev: NativeRtcEvent): RtcIceCandidate {
  return {
    candidate: ev.candidate ?? '',
    ...(ev.sdpMid !== undefined ? { sdpMid: ev.sdpMid } : {}),
    ...(ev.sdpMLineIndex !== undefined ? { sdpMLineIndex: ev.sdpMLineIndex } : {}),
    ...(ev.usernameFragment !== undefined ? { usernameFragment: ev.usernameFragment } : {}),
  };
}

export async function resolveRtcAddon(opts?: { addon?: NativeAddon } & LoadNativeAddonOptions): Promise<NativeAddon> {
  if (opts?.addon) return opts.addon;
  if (!opts?.addonPath && !opts?.hostDir && !opts?.instance && opts?.devDir === undefined && !opts?.hubBin && !opts?.resourcesPath) {
    const loaded = getLoadedNativeAddonSync();
    if (loaded) return loaded;
  }
  try {
    return await loadNativeAddon(opts);
  } catch (err) {
    throw new RtcTransportError('helper_unavailable', err instanceof Error ? err.message : String(err));
  }
}

// ---------------------------------------------------------------------------
// Standalone L0 WebRTC (`RtcHelperManager` + `RtcTransport`)
// ---------------------------------------------------------------------------

type SessionState =
  | { kind: 'opening'; waiters: Set<(result: RtcOpenInfo | Error) => void> }
  | { kind: 'open'; info: RtcOpenInfo }
  | { kind: 'closed'; reason: string; maxMessage: number };

class RtcLaneImpl implements Lane {
  private readonly session: RtcSessionImpl;
  private readonly laneName: LaneClass;
  private readonly hwm: number;
  private readonly lwm: number;
  private readonly inbox: LaneReceiver;
  private readonly drainListeners = new Set<() => void>();
  private readonly outQueue: Uint8Array[] = [];
  private queuedBytes = 0;
  private sending = false;
  private backpressured = false;

  constructor(session: RtcSessionImpl, laneName: LaneClass, preQueueCap: number, hwm: number, lwm: number) {
    this.session = session;
    this.laneName = laneName;
    this.hwm = Math.max(1, hwm);
    this.lwm = Math.max(0, Math.min(lwm, this.hwm - 1));
    this.inbox = new LaneReceiver(() => session.close('pre_handler_overflow'), preQueueCap);
  }

  get paused(): boolean {
    return this.backpressured;
  }

  get bufferedAmount(): number {
    return this.queuedBytes;
  }

  send(msg: Uint8Array): boolean {
    if (this.session.isClosed) return false;
    const maxMsg = this.session.maxMessage;
    if (msg.byteLength > maxMsg) {
      throw new RtcTransportError('message_too_large', `rtc message ${msg.byteLength} exceeds maxMessage ${maxMsg}`);
    }
    this.outQueue.push(msg);
    this.queuedBytes += msg.byteLength;
    if (this.queuedBytes >= this.hwm) this.backpressured = true;
    if (!this.sending) void this.drainSendQueue();
    return !this.backpressured && !this.session.isClosed;
  }

  onDrain(fn: () => void): void {
    if (this.session.isClosed) return;
    this.drainListeners.add(fn);
  }

  onMessage(fn: (msg: Uint8Array) => void): void {
    this.inbox.onMessage(fn);
  }

  handleIncoming(payload: Uint8Array): void {
    this.inbox.push(payload);
  }

  cleanup(): void {
    this.inbox.close();
    this.outQueue.length = 0;
    this.queuedBytes = 0;
    this.drainListeners.clear();
  }

  private async drainSendQueue(): Promise<void> {
    this.sending = true;
    try {
      while (this.outQueue.length > 0 && !this.session.isClosed) {
        const msg = this.outQueue.shift()!;
        try {
          await this.session.sendRaw(this.laneName, msg);
        } catch (err) {
          if (!this.session.isClosed) {
            this.session.emitError(toRtcError(err, 'send_failed'));
          }
          break;
        }
        this.queuedBytes = Math.max(0, this.queuedBytes - msg.byteLength);
        if (this.backpressured && this.queuedBytes <= this.lwm) {
          this.backpressured = false;
          for (const fn of [...this.drainListeners]) fn();
        }
      }
    } finally {
      this.sending = false;
    }
  }
}

class RtcSessionImpl implements RtcTransport {
  readonly kind = 'rtc' as const;
  readonly sid: number;
  readonly role: 'offerer' | 'answerer';
  readonly lanes: { readonly control: Lane; readonly events: Lane; readonly bulk: Lane };

  private readonly manager: RtcHelperManager;
  private readonly peer: NativeRtcPeer;
  private readonly laneMap: Record<LaneClass, RtcLaneImpl>;
  private readonly iceListeners = new Set<(cand: RtcIceCandidate) => void>();
  private readonly stateListeners = new Set<(state: RtcConnectionStateEvent) => void>();
  private readonly iceRestartListeners = new Set<(ev: RtcIceRestartEvent) => void>();
  private readonly errorListeners = new Set<(err: RtcTransportError) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();

  private state: SessionState = { kind: 'opening', waiters: new Set() };
  private _iceRestartCount = 0;
  private _maxMessage = MIN_MAX_MESSAGE;

  constructor(manager: RtcHelperManager, sid: number, peer: NativeRtcPeer, opts: RtcSessionOptions) {
    this.manager = manager;
    this.sid = sid;
    this.peer = peer;
    this.role = opts.role;
    const preCap = opts.preHandlerQueueCap ?? DEFAULT_PENDING_BYTES;
    const hwm = opts.highWaterMark ?? DEFAULT_HIGH_WATER_MARK;
    const lwm = opts.lowWaterMark ?? Math.min(DEFAULT_LOW_WATER_MARK, Math.floor(hwm / 4));
    const control = new RtcLaneImpl(this, 'control', preCap, hwm, lwm);
    const events = new RtcLaneImpl(this, 'events', preCap, hwm, lwm);
    const bulk = new RtcLaneImpl(this, 'bulk', preCap, hwm, lwm);
    this.lanes = { control, events, bulk };
    this.laneMap = { control, events, bulk };

    void this.pumpEvents();
    void this.pumpData();
  }

  get maxMessage(): number {
    return this.state.kind === 'open' ? this.state.info.maxMessage : this._maxMessage;
  }

  get isOpen(): boolean {
    return this.state.kind === 'open';
  }

  get isClosed(): boolean {
    return this.state.kind === 'closed';
  }

  get iceRestartCount(): number {
    return this._iceRestartCount;
  }

  async sendRaw(lane: LaneClass, data: Uint8Array): Promise<void> {
    await this.peer.sendLane(lane, data);
  }

  async createOffer(): Promise<RtcSessionDescription> {
    if (this.isClosed) throw new RtcTransportError('session_closed', 'rtc session closed');
    try {
      return await this.peer.createOffer(false);
    } catch (err) {
      throw toRtcError(err, 'offer_failed');
    }
  }

  async createAnswer(): Promise<RtcSessionDescription> {
    if (this.isClosed) throw new RtcTransportError('session_closed', 'rtc session closed');
    try {
      return await this.peer.createAnswer();
    } catch (err) {
      throw toRtcError(err, 'answer_failed');
    }
  }

  async setRemoteDescription(desc: RtcSessionDescription): Promise<void> {
    if (this.isClosed) throw new RtcTransportError('session_closed', 'rtc session closed');
    try {
      await this.peer.setRemoteDescription(desc);
    } catch (err) {
      throw toRtcError(err, 'remote_desc_failed');
    }
  }

  addIceCandidate(cand: RtcIceCandidate): void {
    if (this.isClosed) return;
    void this.peer.addIceCandidate(toNativeIce(cand)).catch((err) => {
      if (!this.isClosed) this.emitError(toRtcError(err, 'ice_candidate_failed'));
    });
  }

  async iceRestart(): Promise<RtcSessionDescription> {
    if (this.isClosed) throw new RtcTransportError('session_closed', 'rtc session closed');
    try {
      return await this.peer.iceRestart();
    } catch (err) {
      throw toRtcError(err, 'ice_restart_failed');
    }
  }

  waitForOpen(timeoutMs = 30_000): Promise<RtcOpenInfo> {
    if (this.state.kind === 'open') return Promise.resolve(this.state.info);
    if (this.state.kind === 'closed') {
      return Promise.reject(new RtcTransportError('session_closed', `rtc session closed: ${this.state.reason}`));
    }
    const waiters = this.state.waiters;
    return new Promise<RtcOpenInfo>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (result: RtcOpenInfo | Error) => {
        if (timer !== undefined) clearTimeout(timer);
        waiters.delete(done);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      waiters.add(done);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          done(new RtcTransportError('timeout', `rtc open timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }
    });
  }

  onIceCandidate(fn: (cand: RtcIceCandidate) => void): void {
    if (!this.isClosed) this.iceListeners.add(fn);
  }

  onStateChange(fn: (state: RtcConnectionStateEvent) => void): void {
    if (!this.isClosed) this.stateListeners.add(fn);
  }

  onIceRestart(fn: (ev: RtcIceRestartEvent) => void): void {
    if (!this.isClosed) this.iceRestartListeners.add(fn);
  }

  onError(fn: (err: RtcTransportError) => void): () => void {
    if (this.isClosed) return () => {};
    this.errorListeners.add(fn);
    return () => {
      this.errorListeners.delete(fn);
    };
  }

  onClose(fn: (reason: string) => void): void {
    if (this.state.kind === 'closed') {
      fn(this.state.reason);
      return;
    }
    this.closeListeners.add(fn);
  }

  close(reason = 'closed'): void {
    if (this.state.kind === 'closed') return;
    this.peer.close(reason);
    this.finishClosed(reason);
  }

  emitError(err: RtcTransportError): void {
    for (const fn of [...this.errorListeners]) fn(err);
    this.manager.notifyError(err, this.sid);
  }

  private finishClosed(reason: string): void {
    if (this.state.kind === 'closed') return;
    const prev = this.state;
    const maxMessage = prev.kind === 'open' ? prev.info.maxMessage : this._maxMessage;
    this.state = { kind: 'closed', reason, maxMessage };
    this.manager.forgetSession(this.sid);

    if (prev.kind === 'opening') {
      const err = new RtcTransportError('session_closed', `rtc session closed: ${reason}`);
      for (const w of [...prev.waiters]) w(err);
    }
    for (const lane of Object.values(this.laneMap)) lane.cleanup();
    this.iceListeners.clear();
    this.stateListeners.clear();
    this.iceRestartListeners.clear();
    this.errorListeners.clear();
    for (const fn of [...this.closeListeners]) fn(reason);
    this.closeListeners.clear();
  }

  private async pumpEvents(): Promise<void> {
    for (;;) {
      let ev: NativeRtcEvent | null;
      try {
        ev = await this.peer.nextEvent();
      } catch {
        this.finishClosed('closed');
        return;
      }
      if (!ev) {
        this.finishClosed('closed');
        return;
      }
      if (this.isClosed) return;

      switch (ev.op) {
        case 'iceCandidate': {
          const cand = eventToIce(ev);
          for (const fn of [...this.iceListeners]) fn(cand);
          break;
        }
        case 'state': {
          const st: RtcConnectionStateEvent = {
            connectionState: ev.connectionState ?? '',
            iceConnectionState: ev.iceConnectionState ?? '',
            iceGatheringState: ev.iceGatheringState ?? '',
          };
          for (const fn of [...this.stateListeners]) fn(st);
          break;
        }
        case 'open': {
          const maxMsg = Math.max(MIN_MAX_MESSAGE, ev.maxMessage ?? MIN_MAX_MESSAGE);
          this._maxMessage = maxMsg;
          const info: RtcOpenInfo = { maxMessage: maxMsg, lanes: ev.lanes ?? ['control', 'events', 'bulk'] };
          if (this.state.kind === 'opening') {
            const waiters = this.state.waiters;
            this.state = { kind: 'open', info };
            for (const w of [...waiters]) w(info);
          }
          break;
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
          break;
        }
        case 'error': {
          this.emitError(eventToRtcError(ev));
          break;
        }
        case 'closed': {
          this.finishClosed(ev.reason || 'closed');
          return;
        }
      }
    }
  }

  private async pumpData(): Promise<void> {
    for (;;) {
      let pkt;
      try {
        pkt = await this.peer.nextData();
      } catch {
        return;
      }
      if (!pkt || this.isClosed) return;
      const lane = this.laneMap[pkt.lane as LaneClass];
      if (lane) lane.handleIncoming(pkt.payload);
    }
  }
}

/** Manages in-process standalone L0 Rust `str0m` WebRTC peers with enable gate
 * and session cap enforcement. */
export class RtcHelperManager {
  private readonly opts: RtcHelperOptions;
  private readonly maxSessions: number;
  private readonly sessions = new Map<number, RtcSessionImpl>();
  private enabled: boolean;
  private nextSid = 1;
  private addon?: NativeAddon;
  private shuttingDown = false;

  constructor(opts: RtcHelperOptions = {}) {
    this.opts = opts;
    this.enabled = opts.enabled === true;
    const cap = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
    if (!Number.isInteger(cap) || cap < 1 || cap > ABSOLUTE_MAX_SESSIONS) {
      throw new RtcTransportError('invalid_config', `maxSessions must be 1..${ABSOLUTE_MAX_SESSIONS}`);
    }
    this.maxSessions = cap;
    this.addon = opts.addon;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isRunning(): boolean {
    return this.sessions.size > 0;
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    if (!enabled) {
      for (const s of [...this.sessions.values()]) s.close('remote_disabled');
    }
  }

  async openSession(opts: RtcSessionOptions): Promise<RtcTransport> {
    if (!this.enabled) {
      throw new RtcTransportError('remote_disabled', 'WebRTC transport is disabled');
    }
    if (this.shuttingDown) {
      throw new RtcTransportError('shutting_down', 'WebRTC manager is shutting down');
    }
    if (this.sessions.size >= this.maxSessions) {
      throw new RtcTransportError('max_sessions_reached', `max concurrent WebRTC sessions (${this.maxSessions}) reached`);
    }

    const addon = (this.addon ??= await resolveRtcAddon(this.opts));
    if (!this.enabled) throw new RtcTransportError('remote_disabled', 'WebRTC transport is disabled');
    if (this.shuttingDown) throw new RtcTransportError('shutting_down', 'WebRTC manager is shutting down');
    if (this.sessions.size >= this.maxSessions) {
      throw new RtcTransportError('max_sessions_reached', `max concurrent WebRTC sessions (${this.maxSessions}) reached`);
    }

    const sid = this.nextSid++;
    let peer: NativeRtcPeer;
    try {
      peer = await addon.rtcCreatePeer(toNativeRtcConfig(opts));
    } catch (err) {
      throw toRtcError(err, 'init_failed');
    }

    if (!this.enabled || this.shuttingDown) {
      peer.close('cancelled');
      throw new RtcTransportError(this.shuttingDown ? 'shutting_down' : 'remote_disabled', 'WebRTC session aborted');
    }

    const session = new RtcSessionImpl(this, sid, peer, opts);
    this.sessions.set(sid, session);
    return session;
  }

  async shutdown(reason = 'shutdown'): Promise<void> {
    this.shuttingDown = true;
    for (const s of [...this.sessions.values()]) s.close(reason);
    this.sessions.clear();
    this.shuttingDown = false;
  }

  /** @internal */
  forgetSession(sid: number): void {
    this.sessions.delete(sid);
  }

  /** @internal */
  notifyError(err: RtcTransportError, sid: number): void {
    this.opts.onError?.(err, sid);
  }
}
