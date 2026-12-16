// @state rtc-sessions | Helper process, session ID and lane | shutdown, helper failure or peer close | open with a fresh helper when needed | cancel timers, reject pending operations and release lanes | WebRTC transport helper
// The shared Go/Pion helper owns the peer connections. Noise authentication
// stays above this transport. An ICE restart keeps the same session and lanes.

import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';

import {
  decodeBackpressureAmount,
  decodeCreditAmount,
  encodeRtcCommand,
  encodeRtcCredit,
  encodeRtcData,
  RTC_PROTOCOL_VERSION,
  RtcFrameDecoder,
  RtcFrameType,
  RtcLaneId,
  type RtcCommand,
  type RtcEvent,
  type RtcIceCandidate,
  type RtcIceServer,
  type RtcLaneIdValue,
  type RtcSessionDescription,
  type RtcStdioFrame,
} from './rtcProto';
import { DEFAULT_PENDING_BYTES, LaneReceiver, MIN_MAX_MESSAGE, type Lane, type LaneClass, type Transport } from './transport';

const RTC_ERROR_CODES = [
  'remote_disabled',
  'max_sessions_reached',
  'helper_unavailable',
  'helper_exited',
  'session_closed',
  'timeout',
  'protocol_error',
  'invalid_config',
  'message_too_large',
  'send_failed',
  'framing_error',
  'invalid_json',
  'unexpected_frame_type',
  'invalid_session_id',
  'unknown_session',
  'unknown_op',
  'shutting_down',
  'duplicate_session',
  'init_failed',
  'offer_failed',
  'answer_failed',
  'remote_desc_failed',
  'ice_candidate_failed',
  'ice_candidate_error',
  'ice_restart_failed',
  'datachannel_error',
  'invalid_channel_config',
  'max_message_too_small',
  'invalid_credit',
] as const;
export type RtcErrorCode = (typeof RTC_ERROR_CODES)[number];
const KNOWN_RTC_ERROR_CODES = new Set<string>(RTC_ERROR_CODES);

export class RtcTransportError extends Error {
  readonly code: RtcErrorCode;
  /** Original error code sent by the Go helper, even when mapped to `protocol_error`. */
  readonly helperCode?: string;
  /** Optional helper operation reference associated with the error. */
  readonly opRef?: string;
  constructor(code: RtcErrorCode, message: string, opts?: { helperCode?: string; opRef?: string }) {
    super(message);
    this.name = 'RtcTransportError';
    this.code = code;
    this.helperCode = opts?.helperCode;
    this.opRef = opts?.opRef;
  }
}

function helperErrorToTransportError(ev: Extract<RtcEvent, { op: 'error' }>): RtcTransportError {
  const code: RtcErrorCode = KNOWN_RTC_ERROR_CODES.has(ev.code) ? (ev.code as RtcErrorCode) : 'protocol_error';
  return new RtcTransportError(code, `${ev.code}: ${ev.message}`, {
    helperCode: ev.code,
    opRef: ev.opRef || undefined,
  });
}

/** Minimal child-process handle allowing real `child_process.spawn` or in-memory test harnesses. */
export interface RtcChildProcess {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr?: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  onExit(fn: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  onError?(fn: (err: Error) => void): void;
}

export interface RtcHelperOptions {
  /** Remote connectivity gate: helper is NEVER spawned unless enabled is true. Default: false. */
  readonly enabled?: boolean;
  /** Path to the Go/Pion rtc-transport helper binary. Required unless spawnProcess is provided. */
  readonly binaryPath?: string;
  /** Additional CLI arguments passed when spawning binaryPath. */
  readonly args?: readonly string[];
  /** Maximum concurrent WebRTC sessions handled by this helper (default 32, max 256). */
  readonly maxSessions?: number;
  /** Idle timeout in ms after the last active session closes before stopping the helper (default 60_000; 0 disables). */
  readonly idleTimeoutMs?: number;
  /** Maximum wait in ms for the helper's initial `ready` event (default 10_000). */
  readonly readyTimeoutMs?: number;
  /** Grace period in ms for clean shutdown before SIGTERM / SIGKILL (default 2_000). */
  readonly shutdownGraceMs?: number;
  /** Optional stderr line callback for diagnostics. */
  readonly onStderr?: (line: string) => void;
  /** Optional callback for asynchronous helper errors not matched to a pending op (including sid=0). */
  readonly onError?: (err: RtcTransportError, sid: number) => void;
  /** Optional custom process spawner (used in tests or custom runners). */
  readonly spawnProcess?: () => RtcChildProcess;
}

export interface RtcSessionOptions {
  readonly role: 'offerer' | 'answerer';
  readonly iceServers?: readonly RtcIceServer[];
  readonly highWaterMark?: number;
  readonly lowWaterMark?: number;
  readonly maxMessageSize?: number;
  readonly maxMessageCap?: number;
  /** Enable the 4th unordered, non-retransmitting `media` lane (default true). */
  readonly enableMedia?: boolean;
  /** Allow loopback ICE candidates (for local testing). */
  readonly includeLoopback?: boolean;
  /** Maximum bytes queued per lane before an onMessage receiver is registered (default 4 MiB). */
  readonly preHandlerQueueCap?: number;
}

export interface RtcOpenInfo {
  readonly maxMessage: number;
  readonly lanes: readonly string[];
  readonly media: boolean;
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
  readonly media?: Lane;
  readonly isOpen: boolean;
  readonly iceRestartCount: number;
  createOffer(): Promise<RtcSessionDescription>;
  createAnswer(): Promise<RtcSessionDescription>;
  setRemoteDescription(desc: RtcSessionDescription): Promise<void>;
  addIceCandidate(cand: RtcIceCandidate): void;
  /** Triggers an in-process ICE restart in the Go/Pion helper without closing L0 or resetting upper layers. */
  iceRestart(): Promise<RtcSessionDescription>;
  waitForOpen(timeoutMs?: number): Promise<RtcOpenInfo>;
  onIceCandidate(fn: (cand: RtcIceCandidate) => void): void;
  onStateChange(fn: (state: RtcConnectionStateEvent) => void): void;
  onIceRestart(fn: (ev: RtcIceRestartEvent) => void): void;
  onMediaReady(fn: (lane: Lane) => void): void;
  /** Subscribes to asynchronous transport errors reported by the helper for this session. */
  onError(fn: (err: RtcTransportError) => void): () => void;
}

const DEFAULT_MAX_SESSIONS = 32;
const ABSOLUTE_MAX_SESSIONS = 256;
const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_SHUTDOWN_GRACE_MS = 2_000;
const DEFAULT_HIGH_WATER_MARK = 1 << 20; // 1 MiB (matches native/rtc DefaultHighWaterMark)
const MAX_INBOUND_CREDIT_BATCH = 256 << 10; // 256 KiB

function wrapNodeChildProcess(child: ChildProcess): RtcChildProcess {
  if (!child.stdin || !child.stdout) {
    child.kill();
    throw new RtcTransportError('helper_unavailable', 'rtc helper spawned without stdio pipes');
  }
  const stdin = child.stdin;
  const stdout = child.stdout;
  return {
    stdin,
    stdout,
    stderr: child.stderr,
    kill(signal) {
      return child.kill(signal);
    },
    onExit(fn) {
      child.once('exit', (code, signal) => fn(code, signal));
    },
    onError(fn) {
      child.on('error', fn);
    },
  };
}

interface PendingOp {
  readonly expect: 'sdp' | 'ack';
  readonly opRef: RtcCommand['op'];
  resolve(value?: RtcSessionDescription): void;
  reject(err: Error): void;
}

type SessionState =
  | { kind: 'opening'; waiters: Set<(result: RtcOpenInfo | Error) => void> }
  | { kind: 'open'; info: RtcOpenInfo }
  | { kind: 'closed'; reason: string; maxMessage: number };

class RtcLaneImpl implements Lane {
  readonly id: RtcLaneIdValue;
  private readonly session: RtcSessionImpl;
  private readonly preQueueCap: number;
  private readonly inboundCreditBatch: number;
  private readonly drainListeners = new Set<() => void>();
  private readonly inbox: LaneReceiver;
  private sendCredit: number;
  private pausedByHelper = false;
  private waitingForPipeDrain = false;
  private inboundConsumed = 0;
  private lastBufferedAmount = 0;

  constructor(session: RtcSessionImpl, id: RtcLaneIdValue, preQueueCap: number, initialSendCredit: number) {
    this.session = session;
    this.id = id;
    this.preQueueCap = preQueueCap;
    this.inbox = new LaneReceiver(id === RtcLaneId.Media ? 'drop-oldest' : () => session.close('pre_handler_overflow'), preQueueCap);
    this.sendCredit = initialSendCredit;
    this.inboundCreditBatch = Math.min(MAX_INBOUND_CREDIT_BATCH, Math.max(1, Math.floor(preQueueCap / 4)));
  }

  get paused(): boolean {
    return this.sendCredit <= 0 || this.pausedByHelper || this.waitingForPipeDrain;
  }

  get bufferedAmount(): number {
    return this.lastBufferedAmount;
  }

  send(msg: Uint8Array): boolean {
    if (this.session.isClosed) return false;
    const maxMsg = this.session.maxMessage;
    if (msg.byteLength > maxMsg) {
      throw new RtcTransportError('message_too_large', `rtc message ${msg.byteLength} exceeds maxMessage ${maxMsg}`);
    }
    this.sendCredit -= msg.byteLength;
    if (!this.session.writeData(this.id, msg)) this.waitingForPipeDrain = true;
    return !this.paused && !this.session.isClosed;
  }

  onDrain(fn: () => void): void {
    if (this.session.isClosed) return;
    this.drainListeners.add(fn);
  }

  onMessage(fn: (msg: Uint8Array) => void): void {
    this.inbox.onMessage((message) => {
      fn(message);
      this.noteInboundConsumed(message.byteLength);
    });
  }

  handleIncoming(payload: Uint8Array): void {
    this.inbox.push(payload);
  }

  handleHelperPause(buffered: number): void {
    this.pausedByHelper = true;
    this.lastBufferedAmount = buffered;
  }

  handleHelperDrain(buffered: number): void {
    this.lastBufferedAmount = buffered;
    if (!this.pausedByHelper) return;
    this.pausedByHelper = false;
    this.emitDrain();
  }

  handleHelperCredit(grantBytes: number): void {
    const exhausted = this.sendCredit <= 0;
    this.sendCredit += grantBytes;
    if (exhausted) this.emitDrain();
  }

  handlePipeDrain(): void {
    if (!this.waitingForPipeDrain) return;
    this.waitingForPipeDrain = false;
    this.emitDrain();
  }

  cleanup(): void {
    this.inbox.close();
    this.inboundConsumed = 0;
    this.drainListeners.clear();
  }

  flushInboundCreditIfNeeded(): void {
    if (this.id === RtcLaneId.Media || this.inboundConsumed <= 0 || this.session.isClosed) return;
    // Cap batch threshold so withheld credit can never leave Go's waitRecvCredit
    // with less than one maxMessage (avoiding deadlock when preQueueCap <= maxMessage + batch).
    const effectiveBatch = Math.min(this.inboundCreditBatch, Math.max(1, this.preQueueCap - this.session.maxMessage));
    if (this.inboundConsumed >= effectiveBatch) {
      let grant = this.inboundConsumed;
      this.inboundConsumed = 0;
      while (grant > 0) {
        const chunk = Math.min(grant, 0xffffffff);
        this.session.writeCredit(this.id, chunk);
        grant -= chunk;
      }
    }
  }

  private noteInboundConsumed(bytes: number): void {
    if (this.id === RtcLaneId.Media || bytes <= 0 || this.session.isClosed) return;
    this.inboundConsumed += bytes;
    this.flushInboundCreditIfNeeded();
  }

  private emitDrain(): void {
    if (this.paused || this.session.isClosed) return;
    for (const fn of [...this.drainListeners]) {
      if (this.session.isClosed) break;
      fn();
    }
  }
}

class RtcSessionImpl implements RtcTransport {
  readonly kind = 'rtc' as const;
  readonly sid: number;
  readonly role: 'offerer' | 'answerer';
  readonly lanes: Record<LaneClass, Lane>;
  readonly media?: Lane;

  private readonly manager: RtcHelperManager;
  private readonly laneById: readonly (RtcLaneImpl | undefined)[];
  private readonly preQueueCap: number;
  private state: SessionState = { kind: 'opening', waiters: new Set() };
  private _iceRestartCount = 0;
  private readonly pendingOps = new Set<PendingOp>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private readonly iceCandidateListeners = new Set<(cand: RtcIceCandidate) => void>();
  private readonly stateListeners = new Set<(state: RtcConnectionStateEvent) => void>();
  private readonly restartListeners = new Set<(ev: RtcIceRestartEvent) => void>();
  // The optional media lane may open after the three reliable lanes.
  private mediaReady: Set<(lane: Lane) => void> | 'ready' = new Set();
  private readonly errorListeners = new Set<(err: RtcTransportError) => void>();

  constructor(manager: RtcHelperManager, sid: number, opts: RtcSessionOptions) {
    this.manager = manager;
    this.sid = sid;
    this.role = opts.role;
    const cap = opts.preHandlerQueueCap ?? DEFAULT_PENDING_BYTES;
    this.preQueueCap = cap;
    const initialSendCredit = opts.highWaterMark && opts.highWaterMark > 0 ? opts.highWaterMark : DEFAULT_HIGH_WATER_MARK;

    const control = new RtcLaneImpl(this, RtcLaneId.Control, cap, initialSendCredit);
    const events = new RtcLaneImpl(this, RtcLaneId.Events, cap, initialSendCredit);
    const bulk = new RtcLaneImpl(this, RtcLaneId.Bulk, cap, initialSendCredit);
    const media = opts.enableMedia === false ? undefined : new RtcLaneImpl(this, RtcLaneId.Media, cap, initialSendCredit);

    this.lanes = { control, events, bulk };
    this.media = media;
    this.laneById = [control, events, bulk, media];
  }

  get maxMessage(): number {
    const state = this.state;
    if (state.kind === 'open') return state.info.maxMessage;
    return state.kind === 'closed' ? state.maxMessage : MIN_MAX_MESSAGE;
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

  writeData(lane: RtcLaneIdValue, payload: Uint8Array): boolean {
    return this.manager.sendDataFrame(this.sid, lane, payload);
  }

  writeCredit(lane: RtcLaneIdValue, grantBytes: number): boolean {
    return this.manager.sendCreditFrame(this.sid, lane, grantBytes);
  }

  createOffer(): Promise<RtcSessionDescription> {
    return this.enqueueOp('sdp', { op: 'createOffer' });
  }

  createAnswer(): Promise<RtcSessionDescription> {
    return this.enqueueOp('sdp', { op: 'createAnswer' });
  }

  setRemoteDescription(desc: RtcSessionDescription): Promise<void> {
    return this.enqueueOp('ack', {
      op: 'setRemoteDescription',
      type: desc.type,
      sdp: desc.sdp,
    });
  }

  addIceCandidate(cand: RtcIceCandidate): void {
    if (this.isClosed || !cand.candidate) return;
    this.manager.sendCommandFrame(this.sid, {
      op: 'addIceCandidate',
      candidate: cand.candidate,
      sdpMid: cand.sdpMid,
      sdpMLineIndex: cand.sdpMLineIndex,
      usernameFragment: cand.usernameFragment,
    });
  }

  iceRestart(): Promise<RtcSessionDescription> {
    return this.enqueueOp('sdp', { op: 'iceRestart' });
  }

  waitForOpen(timeoutMs?: number): Promise<RtcOpenInfo> {
    const state = this.state;
    if (state.kind === 'open') return Promise.resolve(state.info);
    if (state.kind === 'closed') return Promise.reject(new RtcTransportError('session_closed', `rtc session closed: ${state.reason}`));
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (result: RtcOpenInfo | Error) => {
        clearTimeout(timer);
        state.waiters.delete(done);
        if (result instanceof Error) reject(result);
        else resolve(result);
      };
      state.waiters.add(done);
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => done(new RtcTransportError('timeout', `timed out waiting for rtc open after ${timeoutMs}ms`)), timeoutMs);
        timer.unref?.();
      }
    });
  }

  onIceCandidate(fn: (cand: RtcIceCandidate) => void): void {
    if (this.isClosed) return;
    this.iceCandidateListeners.add(fn);
  }

  onStateChange(fn: (state: RtcConnectionStateEvent) => void): void {
    if (this.isClosed) return;
    this.stateListeners.add(fn);
  }

  onIceRestart(fn: (ev: RtcIceRestartEvent) => void): void {
    if (this.isClosed) return;
    this.restartListeners.add(fn);
  }

  onMediaReady(fn: (lane: Lane) => void): void {
    if (this.isClosed || !this.media) return;
    if (this.mediaReady === 'ready') {
      const m = this.media;
      queueMicrotask(() => {
        if (!this.isClosed) fn(m);
      });
      return;
    }
    this.mediaReady.add(fn);
  }

  onError(fn: (err: RtcTransportError) => void): () => void {
    if (this.isClosed) return () => {};
    this.errorListeners.add(fn);
    return () => {
      this.errorListeners.delete(fn);
    };
  }

  close(reason = 'closed'): void {
    this.finish(reason, 'local');
  }

  onClose(fn: (reason: string) => void): void {
    const state = this.state;
    if (state.kind === 'closed') queueMicrotask(() => fn(state.reason));
    else this.closeListeners.add(fn);
  }

  /** Internal: sends init command and awaits helper ack. */
  initOnHelper(opts: RtcSessionOptions): Promise<void> {
    return this.enqueueOp('ack', {
      op: 'init',
      role: opts.role,
      iceServers: opts.iceServers,
      highWaterMark: opts.highWaterMark,
      lowWaterMark: opts.lowWaterMark,
      inboundCredit: this.preQueueCap,
      maxMessageSize: opts.maxMessageSize,
      maxMessageCap: opts.maxMessageCap,
      enableMedia: opts.enableMedia,
      includeLoopback: opts.includeLoopback,
    });
  }

  handleHelperClosed(reason: string): void {
    this.finish(reason || 'closed', 'helper');
  }

  handleFrame(frame: RtcStdioFrame): void {
    const lane = this.laneById[frame.lane];
    if (!lane || this.isClosed) return;
    switch (frame.type) {
      case RtcFrameType.Data:
        lane.handleIncoming(frame.body);
        break;
      case RtcFrameType.Pause:
        lane.handleHelperPause(decodeBackpressureAmount(frame.body));
        break;
      case RtcFrameType.Drain:
        lane.handleHelperDrain(decodeBackpressureAmount(frame.body));
        break;
      case RtcFrameType.Credit:
        lane.handleHelperCredit(decodeCreditAmount(frame.body));
        break;
    }
  }

  handlePipeDrain(): void {
    for (const lane of this.laneById) lane?.handlePipeDrain();
  }

  handleEvent(ev: RtcEvent): void {
    if (this.isClosed) return;
    switch (ev.op) {
      case 'ack': {
        this.takeOp(ev.opRef, 'ack')?.resolve();
        break;
      }
      case 'sdp': {
        const desc: RtcSessionDescription = {
          type: ev.type,
          sdp: ev.sdp,
          iceRestart: ev.iceRestart,
        };
        this.takeOp(undefined, 'sdp')?.resolve(desc);
        break;
      }
      case 'iceCandidate': {
        const cand: RtcIceCandidate = {
          candidate: ev.candidate,
          sdpMid: ev.sdpMid,
          sdpMLineIndex: ev.sdpMLineIndex,
          usernameFragment: ev.usernameFragment,
        };
        this.emit(this.iceCandidateListeners, cand);
        break;
      }
      case 'state': {
        const st: RtcConnectionStateEvent = {
          connectionState: ev.connectionState,
          iceConnectionState: ev.iceConnectionState,
          iceGatheringState: ev.iceGatheringState,
        };
        this.emit(this.stateListeners, st);
        break;
      }
      case 'open': {
        if (this.state.kind !== 'opening') return;
        if (!Number.isInteger(ev.maxMessage) || ev.maxMessage < MIN_MAX_MESSAGE) {
          this.close('max_message_too_small');
          return;
        }
        const { waiters } = this.state;
        const info = { maxMessage: ev.maxMessage, lanes: ev.lanes, media: !!ev.media && !!this.media };
        this.state = { kind: 'open', info };
        for (const done of waiters) done(info);
        for (const lane of this.laneById) lane?.flushInboundCreditIfNeeded();
        if (info.media) this.markMediaReady();
        break;
      }
      case 'laneOpen': {
        if (ev.lane === 'media' && this.media) {
          this.markMediaReady();
        }
        break;
      }
      case 'iceRestart': {
        if (ev.phase === 'completed') {
          this._iceRestartCount++;
        }
        const restartEv: RtcIceRestartEvent = {
          phase: ev.phase,
          generation: ev.generation,
          message: ev.message,
        };
        this.emit(this.restartListeners, restartEv);
        break;
      }
      case 'closed': {
        this.handleHelperClosed(ev.reason);
        break;
      }
      case 'error': {
        const err = helperErrorToTransportError(ev);
        const pending = ev.opRef && this.takeOp(ev.opRef);
        if (pending) return pending.reject(err);
        this.emit(this.errorListeners, err);
        this.manager.notifyError(err, this.sid);
        if (ev.code === 'max_message_too_small') this.handleHelperClosed(ev.code);
        break;
      }
      case 'ready':
        break;
    }
  }

  private markMediaReady(): void {
    if (!this.media || this.mediaReady === 'ready' || this.isClosed) return;
    const listeners = this.mediaReady;
    this.mediaReady = 'ready';
    this.emit(listeners, this.media);
  }

  private emit<T>(listeners: Set<(event: T) => void>, event: T): void {
    for (const fn of [...listeners]) {
      if (this.isClosed) break;
      fn(event);
    }
  }

  private enqueueOp(expect: 'ack', cmd: RtcCommand): Promise<void>;
  private enqueueOp(expect: 'sdp', cmd: RtcCommand): Promise<RtcSessionDescription>;
  private enqueueOp(expect: PendingOp['expect'], cmd: RtcCommand): Promise<void | RtcSessionDescription> {
    if (this.isClosed) return Promise.reject(new RtcTransportError('session_closed', `session ${this.sid} is closed`));
    return new Promise((resolve, reject) => {
      const op = { expect, opRef: cmd.op, resolve, reject };
      this.pendingOps.add(op);
      try {
        this.manager.sendCommandFrame(this.sid, cmd);
      } catch (err) {
        // An unencodable command has no reply. Leave the next ACK for its owner.
        this.pendingOps.delete(op);
        reject(err);
      }
    });
  }

  private takeOp(opRef?: string, expect?: PendingOp['expect']): PendingOp | undefined {
    for (const op of this.pendingOps) {
      if ((opRef && op.opRef !== opRef) || (expect && op.expect !== expect)) continue;
      this.pendingOps.delete(op);
      return op;
    }
  }

  private finish(reason: string, source: 'local' | 'helper'): void {
    const state = this.state;
    if (state.kind === 'closed') return;
    this.state = { kind: 'closed', reason, maxMessage: this.maxMessage };
    this.manager.onSessionClosed(this.sid);

    const error = new RtcTransportError('session_closed', `rtc session closed: ${reason}`);
    for (const op of this.pendingOps) op.reject(error);
    this.pendingOps.clear();
    if (state.kind === 'opening') for (const done of state.waiters) done(error);
    for (const lane of this.laneById) lane?.cleanup();
    this.iceCandidateListeners.clear();
    this.stateListeners.clear();
    this.restartListeners.clear();
    if (this.mediaReady !== 'ready') this.mediaReady.clear();
    this.errorListeners.clear();

    if (source === 'local') {
      try {
        this.manager.sendCommandFrame(this.sid, { op: 'close', reason });
      } catch {
        // Even an oversized diagnostic must not leave the peer running.
        this.manager.sendCommandFrame(this.sid, { op: 'close' });
      }
    }
    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const fn of listeners) fn(reason);
  }
}

type Timer = ReturnType<typeof setTimeout>;

interface Helper {
  readonly proc: RtcChildProcess;
  readonly exited: AbortSignal;
  readonly sessions: Map<number, RtcSessionImpl>;
  phase:
    | { kind: 'starting'; ready: Promise<void>; resolve(): void; reject(reason: Error): void; timer: Timer }
    | { kind: 'ready'; idle?: Timer };
}

/** A retired helper can still be exiting when its replacement starts. Only
 * the current helper owns sessions, timers and incoming frames. */
export class RtcHelperManager {
  private enabled: boolean;
  private readonly options: RtcHelperOptions;
  private readonly maxSessions: number;
  private helper?: Helper;
  private nextSid = 1;

  constructor({ enabled = false, maxSessions = DEFAULT_MAX_SESSIONS, ...options }: RtcHelperOptions = {}) {
    if (!Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > ABSOLUTE_MAX_SESSIONS) {
      throw new RtcTransportError('invalid_config', `maxSessions must be 1..${ABSOLUTE_MAX_SESSIONS}, got ${maxSessions}`);
    }
    this.enabled = enabled;
    this.maxSessions = maxSessions;
    this.options = options;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isRunning(): boolean {
    return this.helper !== undefined;
  }

  get activeSessionCount(): number {
    return this.helper?.sessions.size ?? 0;
  }

  async setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    if (!enabled) await this.shutdown('remote_disabled');
  }

  async openSession(opts: RtcSessionOptions): Promise<RtcTransport> {
    if (!this.enabled) throw new RtcTransportError('remote_disabled', 'remote WebRTC transport is disabled');
    const helper = this.helper ?? this.start();
    if (helper.phase.kind === 'starting') await helper.phase.ready;
    if (helper !== this.helper || helper.phase.kind !== 'ready') {
      throw new RtcTransportError(this.enabled ? 'helper_exited' : 'remote_disabled', 'rtc helper stopped during startup');
    }
    if (helper.sessions.size >= this.maxSessions) {
      throw new RtcTransportError('max_sessions_reached', `maximum concurrent rtc sessions (${this.maxSessions}) reached`);
    }

    clearTimeout(helper.phase.idle);
    helper.phase.idle = undefined;
    const sid = this.allocSid(helper);
    const session = new RtcSessionImpl(this, sid, opts);
    helper.sessions.set(sid, session);
    try {
      await session.initOnHelper(opts);
      if (session.isClosed) throw new RtcTransportError('session_closed', 'rtc session closed during initialization');
      return session;
    } catch (err) {
      session.handleHelperClosed('init_failed');
      throw err;
    }
  }

  shutdown(reason = 'shutdown'): Promise<void> {
    return this.helper ? this.stop(this.helper, reason) : Promise.resolve();
  }

  sendCommandFrame(sid: number, cmd: RtcCommand): boolean {
    return !!this.helper && this.writeToHelper(encodeRtcCommand(sid, cmd));
  }

  sendDataFrame(sid: number, lane: RtcLaneIdValue, payload: Uint8Array): boolean {
    return !!this.helper && this.writeToHelper(encodeRtcData(sid, lane, payload));
  }

  sendCreditFrame(sid: number, lane: RtcLaneIdValue, grantBytes: number): boolean {
    return !!this.helper && grantBytes > 0 && this.writeToHelper(encodeRtcCredit(sid, lane, grantBytes));
  }

  notifyError(err: RtcTransportError, sid: number): void {
    this.options.onError?.(err, sid);
  }

  onSessionClosed(sid: number): void {
    const helper = this.helper;
    if (!helper?.sessions.delete(sid) || helper.sessions.size || helper.phase.kind !== 'ready') return;
    const delay = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (delay <= 0) return;
    helper.phase.idle = setTimeout(() => {
      if (!helper.sessions.size) void this.stop(helper, 'idle_timeout');
    }, delay);
    helper.phase.idle.unref?.();
  }

  private allocSid(helper: Helper): number {
    // At most maxSessions - 1 IDs are taken when a new session starts.
    while (helper.sessions.has(this.nextSid)) this.nextSid = this.nextSid >= 0x7fffffff ? 1 : this.nextSid + 1;
    const sid = this.nextSid;
    this.nextSid = sid >= 0x7fffffff ? 1 : sid + 1;
    return sid;
  }

  private spawn(): RtcChildProcess {
    const { spawnProcess, binaryPath, args = [] } = this.options;
    if (spawnProcess) return spawnProcess();
    if (!binaryPath) throw new RtcTransportError('helper_unavailable', 'no rtc helper binaryPath configured');
    return wrapNodeChildProcess(
      spawn(binaryPath, ['--max-sessions', String(this.maxSessions), ...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }),
    );
  }

  private start(): Helper {
    const proc = this.spawn();
    const { readyTimeoutMs = DEFAULT_READY_TIMEOUT_MS, onStderr } = this.options;
    const decoder = new RtcFrameDecoder();
    const exit = new AbortController();
    const timer = setTimeout(() => {
      const error = new RtcTransportError('timeout', `rtc helper did not become ready within ${readyTimeoutMs}ms`);
      void this.stop(helper, 'ready_timeout', error);
    }, readyTimeoutMs);
    timer.unref?.();
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const ready = new Promise<void>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    const helper: Helper = {
      proc,
      exited: exit.signal,
      sessions: new Map(),
      phase: { kind: 'starting', timer, ready, resolve, reject },
    };
    this.helper = helper;
    proc.onExit((code, signal) => {
      exit.abort();
      const reason = signal ? `helper_signal:${signal}` : `helper_exited:${code ?? 'unknown'}`;
      this.detach(helper, reason);
    });
    proc.onError?.((err) => {
      this.detach(helper, `spawn_error:${err.message}`, new RtcTransportError('helper_unavailable', err.message));
    });

    proc.stdin.on('drain', () => {
      if (this.helper !== helper) return;
      for (const session of [...helper.sessions.values()]) session.handlePipeDrain();
    });
    proc.stdin.on('error', () => void this.stop(helper, 'stdin_error'));
    proc.stdout.on('error', () => void this.stop(helper, 'stdout_error'));
    proc.stdout.on('data', (chunk: Uint8Array | string) => {
      if (this.helper !== helper) return;
      try {
        decoder.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk, (frame) => this.routeFrame(helper, frame));
      } catch (err) {
        const error = new RtcTransportError('protocol_error', err instanceof Error ? err.message : String(err));
        void this.stop(helper, 'framing_error', error);
      }
    });

    if (proc.stderr && onStderr) {
      let pending = '';
      proc.stderr.on('data', (chunk: Buffer | string) => {
        if (this.helper !== helper) return;
        const lines = (pending + chunk.toString()).split('\n');
        pending = lines.pop()!;
        for (const line of lines) onStderr(line);
      });
    } else proc.stderr?.resume();
    return helper;
  }

  private routeFrame(helper: Helper, frame: RtcStdioFrame): void {
    // One read may contain more frames after a callback retires the helper.
    if (this.helper !== helper) return;
    const session = helper.sessions.get(frame.sid);
    if (frame.type !== RtcFrameType.Event) return session?.handleFrame(frame);
    let event: RtcEvent;
    try {
      event = JSON.parse(Buffer.from(frame.body).toString('utf8')) as RtcEvent;
    } catch {
      return;
    }
    if (!event) return;
    if (frame.sid === 0 && event.op === 'ready' && helper.phase.kind === 'starting') {
      if (event.protocol !== RTC_PROTOCOL_VERSION) {
        const error = new RtcTransportError(
          'protocol_error',
          `unsupported rtc helper protocol ${event.protocol} (expected ${RTC_PROTOCOL_VERSION})`,
        );
        void this.stop(helper, 'protocol_mismatch', error);
        return;
      }
      const { timer, resolve } = helper.phase;
      clearTimeout(timer);
      helper.phase = { kind: 'ready' };
      resolve();
    } else if (session) {
      session.handleEvent(event);
    } else if (event.op === 'error') {
      this.notifyError(helperErrorToTransportError(event), frame.sid);
    }
  }

  private writeToHelper(framed: Buffer): boolean {
    const helper = this.helper;
    if (!helper) return false;
    const { stdin } = helper.proc;
    try {
      // A false write accepted the frame. Only the sending lane waits for drain.
      if (!stdin.destroyed && !stdin.writableEnded) return stdin.write(framed);
    } catch {
      // A broken pipe cannot deliver further replies or credit.
    }
    void this.stop(helper, 'stdin_error');
    return false;
  }

  private detach(helper: Helper, reason: string, error?: RtcTransportError): boolean {
    if (this.helper !== helper) return false;
    this.helper = undefined;
    const { phase, sessions } = helper;
    if (phase.kind === 'starting') {
      clearTimeout(phase.timer);
      phase.reject(error ?? new RtcTransportError(this.enabled ? 'helper_exited' : 'remote_disabled', reason));
    } else clearTimeout(phase.idle);
    for (const session of sessions.values()) session.handleHelperClosed(reason);
    sessions.clear();
    return true;
  }

  private async stop(helper: Helper, reason: string, error?: RtcTransportError): Promise<void> {
    if (!this.detach(helper, reason, error)) return;
    const { proc, exited } = helper;
    const grace = this.options.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    try {
      if (!proc.stdin.destroyed && !proc.stdin.writableEnded) proc.stdin.write(encodeRtcCommand(0, { op: 'shutdown' }));
    } catch {
      // The helper also exits on EOF.
    }
    try {
      proc.stdin.end();
    } catch {
      // Escalate below if the child is still running.
    }
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      try {
        await delay(signal === 'SIGTERM' ? grace : Math.min(grace, 1000), undefined, { signal: exited, ref: false });
      } catch (error) {
        if (exited.aborted) return;
        throw error;
      }
      if (exited.aborted) return;
      try {
        proc.kill(signal);
      } catch {
        // Already exited.
      }
    }
  }
}
