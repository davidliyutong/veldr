// WebRTC L0 Transport adapter speaking the private binary stdio framing
// protocol to the shared Go/Pion WebRTC helper (`native/rtc/`).
//
// Strictly L0 only: Noise IK encryption & authentication stay end-to-end in
// TypeScript above this Transport (PLAN.md §8.1).
//
// Features:
//   - Lazy child-process spawning (only when remote capability is enabled).
//   - 3 ordered, reliable DataChannel lanes (`control`, `events`, `bulk`) plus
//     1 optional unordered, non-retransmitting `media` lane for GUI window video.
//   - Per-(sid, lane) byte credit backpressure combined with helper PAUSE/DRAIN
//     and strictly per-lane stdin drain tracking (a busy bulk lane on one
//     session never blocks sibling lanes or other sessions).
//   - Transparent in-process ICE restart without closing the L0 session or
//     resetting upper Noise/Mux layers.

import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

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
import { MIN_MAX_MESSAGE, type Lane, type LaneClass, type Transport } from './transport';

export type RtcErrorCode =
  | 'remote_disabled'
  | 'max_sessions_reached'
  | 'helper_unavailable'
  | 'helper_exited'
  | 'session_closed'
  | 'timeout'
  | 'protocol_error'
  | 'invalid_config'
  | 'message_too_large'
  | 'send_failed'
  | 'framing_error'
  | 'invalid_json'
  | 'unexpected_frame_type'
  | 'invalid_session_id'
  | 'unknown_session'
  | 'unknown_op'
  | 'shutting_down'
  | 'duplicate_session'
  | 'init_failed'
  | 'offer_failed'
  | 'answer_failed'
  | 'remote_desc_failed'
  | 'ice_candidate_failed'
  | 'ice_candidate_error'
  | 'ice_restart_failed'
  | 'datachannel_error'
  | 'invalid_channel_config'
  | 'max_message_too_small'
  | 'invalid_credit';

const KNOWN_RTC_ERROR_CODES = new Set<string>([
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
]);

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
const DEFAULT_PRE_HANDLER_QUEUE_CAP = 4 << 20; // 4 MiB
const MAX_INBOUND_CREDIT_BATCH = 256 << 10; // 256 KiB

function wrapNodeChildProcess(child: ChildProcess): RtcChildProcess {
  if (!child.stdin || !child.stdout) {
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

interface PendingOp<T> {
  readonly expect: 'sdp' | 'ack';
  readonly opRef?: string;
  readonly resolve: (value: T) => void;
  readonly reject: (err: Error) => void;
}

class RtcLaneImpl implements Lane {
  readonly id: RtcLaneIdValue;
  private readonly session: RtcSessionImpl;
  private readonly preQueueCap: number;
  private readonly inboundCreditBatch: number;
  private readonly drainListeners = new Set<() => void>();
  private messageHandler: ((msg: Uint8Array) => void) | undefined;
  private readonly preQueue: Uint8Array[] = [];
  private preQueueBytes = 0;
  private sendCredit: number;
  private pausedByCredit = false;
  private pausedByHelper = false;
  private waitingForPipeDrain = false;
  private inboundConsumed = 0;
  private lastBufferedAmount = 0;

  constructor(session: RtcSessionImpl, id: RtcLaneIdValue, preQueueCap: number, initialSendCredit: number) {
    this.session = session;
    this.id = id;
    this.preQueueCap = preQueueCap;
    this.sendCredit = initialSendCredit;
    this.inboundCreditBatch = Math.min(MAX_INBOUND_CREDIT_BATCH, Math.max(1, Math.floor(preQueueCap / 4)));
  }

  get paused(): boolean {
    return this.pausedByCredit || this.pausedByHelper || this.waitingForPipeDrain;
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
    if (this.sendCredit <= 0) {
      this.pausedByCredit = true;
    }
    const pipeOk = this.session.writeData(this.id, msg);
    if (!pipeOk) {
      this.waitingForPipeDrain = true;
    }
    if (this.pausedByCredit || this.pausedByHelper || this.waitingForPipeDrain || this.session.isClosed) {
      return false;
    }
    return true;
  }

  onDrain(fn: () => void): void {
    if (this.session.isClosed) return;
    this.drainListeners.add(fn);
  }

  onMessage(fn: (msg: Uint8Array) => void): void {
    this.messageHandler = fn;
    if (this.session.isClosed) return;
    while (this.preQueue.length > 0 && !this.session.isClosed && this.messageHandler) {
      const next = this.preQueue.shift()!;
      this.preQueueBytes -= next.byteLength;
      this.messageHandler(next);
      this.noteInboundConsumed(next.byteLength);
    }
  }

  handleIncoming(payload: Uint8Array): void {
    if (this.session.isClosed) return;
    if (this.messageHandler) {
      this.messageHandler(payload);
      this.noteInboundConsumed(payload.byteLength);
      return;
    }
    if (this.preQueueBytes + payload.byteLength > this.preQueueCap) {
      // Unreliable media frames drop oldest when unconsumed; reliable lanes enforce session closure.
      if (this.id === RtcLaneId.Media) {
        while (this.preQueue.length > 0 && this.preQueueBytes + payload.byteLength > this.preQueueCap) {
          const dropped = this.preQueue.shift()!;
          this.preQueueBytes -= dropped.byteLength;
        }
        if (payload.byteLength <= this.preQueueCap) {
          this.preQueue.push(payload);
          this.preQueueBytes += payload.byteLength;
        }
        return;
      }
      this.session.forceClose('pre_handler_overflow');
      return;
    }
    this.preQueue.push(payload);
    this.preQueueBytes += payload.byteLength;
  }

  handleHelperPause(buffered: number): void {
    this.pausedByHelper = true;
    this.lastBufferedAmount = buffered;
  }

  handleHelperDrain(buffered: number): void {
    this.pausedByHelper = false;
    this.lastBufferedAmount = buffered;
    if (!this.pausedByCredit && !this.waitingForPipeDrain) {
      this.emitDrain();
    }
  }

  handleHelperCredit(grantBytes: number): void {
    this.sendCredit += grantBytes;
    if (this.pausedByCredit && this.sendCredit > 0) {
      this.pausedByCredit = false;
      if (!this.pausedByHelper && !this.waitingForPipeDrain) {
        this.emitDrain();
      }
    }
  }

  handlePipeDrain(): void {
    if (!this.waitingForPipeDrain) return;
    this.waitingForPipeDrain = false;
    if (!this.pausedByCredit && !this.pausedByHelper) {
      this.emitDrain();
    }
  }

  cleanup(): void {
    this.preQueue.length = 0;
    this.preQueueBytes = 0;
    this.inboundConsumed = 0;
    this.drainListeners.clear();
    this.messageHandler = undefined;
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
    if (this.session.isClosed) return;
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
  private _maxMessage = MIN_MAX_MESSAGE;
  private _isOpen = false;
  private _mediaReady = false;
  private _closed = false;
  private _closeReason = '';
  private _iceRestartCount = 0;

  private openInfo: RtcOpenInfo | undefined;
  private readonly openWaiters: Array<{ resolve: (info: RtcOpenInfo) => void; reject: (err: Error) => void }> = [];
  private readonly pendingOps: PendingOp<unknown>[] = [];
  private readonly closeListeners = new Set<(reason: string) => void>();
  private readonly iceCandidateListeners = new Set<(cand: RtcIceCandidate) => void>();
  private readonly stateListeners = new Set<(state: RtcConnectionStateEvent) => void>();
  private readonly restartListeners = new Set<(ev: RtcIceRestartEvent) => void>();
  private readonly mediaReadyListeners = new Set<(lane: Lane) => void>();
  private readonly errorListeners = new Set<(err: RtcTransportError) => void>();

  constructor(manager: RtcHelperManager, sid: number, opts: RtcSessionOptions) {
    this.manager = manager;
    this.sid = sid;
    this.role = opts.role;
    const cap = opts.preHandlerQueueCap ?? DEFAULT_PRE_HANDLER_QUEUE_CAP;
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
    return this._maxMessage;
  }

  get isOpen(): boolean {
    return this._isOpen;
  }

  get isClosed(): boolean {
    return this._closed;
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
    return this.enqueueOp<RtcSessionDescription>('sdp', 'createOffer', { op: 'createOffer' });
  }

  createAnswer(): Promise<RtcSessionDescription> {
    return this.enqueueOp<RtcSessionDescription>('sdp', 'createAnswer', { op: 'createAnswer' });
  }

  setRemoteDescription(desc: RtcSessionDescription): Promise<void> {
    return this.enqueueOp<void>('ack', 'setRemoteDescription', {
      op: 'setRemoteDescription',
      type: desc.type,
      sdp: desc.sdp,
    });
  }

  addIceCandidate(cand: RtcIceCandidate): void {
    if (this._closed || !cand.candidate) return;
    this.manager.sendCommandFrame(this.sid, {
      op: 'addIceCandidate',
      candidate: cand.candidate,
      sdpMid: cand.sdpMid,
      sdpMLineIndex: cand.sdpMLineIndex,
      usernameFragment: cand.usernameFragment,
    });
  }

  iceRestart(): Promise<RtcSessionDescription> {
    return this.enqueueOp<RtcSessionDescription>('sdp', 'iceRestart', { op: 'iceRestart' });
  }

  waitForOpen(timeoutMs?: number): Promise<RtcOpenInfo> {
    if (this.openInfo) return Promise.resolve(this.openInfo);
    if (this._closed) {
      return Promise.reject(new RtcTransportError('session_closed', `session closed before open: ${this._closeReason}`));
    }
    return new Promise<RtcOpenInfo>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = {
        resolve: (info: RtcOpenInfo) => {
          if (timer) clearTimeout(timer);
          resolve(info);
        },
        reject: (err: Error) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      };
      if (timeoutMs !== undefined && timeoutMs > 0) {
        timer = setTimeout(() => {
          const idx = this.openWaiters.indexOf(waiter);
          if (idx >= 0) this.openWaiters.splice(idx, 1);
          reject(new RtcTransportError('timeout', `timed out waiting for rtc open after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.openWaiters.push(waiter);
    });
  }

  onIceCandidate(fn: (cand: RtcIceCandidate) => void): void {
    if (this._closed) return;
    this.iceCandidateListeners.add(fn);
  }

  onStateChange(fn: (state: RtcConnectionStateEvent) => void): void {
    if (this._closed) return;
    this.stateListeners.add(fn);
  }

  onIceRestart(fn: (ev: RtcIceRestartEvent) => void): void {
    if (this._closed) return;
    this.restartListeners.add(fn);
  }

  onMediaReady(fn: (lane: Lane) => void): void {
    if (this._closed || !this.media) return;
    if (this._mediaReady) {
      const m = this.media;
      queueMicrotask(() => {
        if (!this._closed) fn(m);
      });
      return;
    }
    this.mediaReadyListeners.add(fn);
  }

  onError(fn: (err: RtcTransportError) => void): () => void {
    if (this._closed) return () => {};
    this.errorListeners.add(fn);
    return () => {
      this.errorListeners.delete(fn);
    };
  }

  close(reason = 'closed'): void {
    if (this._closed) return;
    this.manager.sendCommandFrame(this.sid, { op: 'close', reason });
    this.finish(reason);
  }

  onClose(fn: (reason: string) => void): void {
    if (this._closed) {
      const reason = this._closeReason;
      queueMicrotask(() => fn(reason));
      return;
    }
    this.closeListeners.add(fn);
  }

  /** Internal: sends init command and awaits helper ack. */
  initOnHelper(opts: RtcSessionOptions): Promise<void> {
    return this.enqueueOp<void>('ack', 'init', {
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

  forceClose(reason: string): void {
    if (this._closed) return;
    this.manager.sendCommandFrame(this.sid, { op: 'close', reason });
    this.finish(reason);
  }

  handleHelperClosed(reason: string): void {
    this.finish(reason || 'closed');
  }

  handleData(laneId: number, payload: Uint8Array): void {
    const lane = this.laneById[laneId];
    if (!lane) return;
    lane.handleIncoming(payload);
  }

  handlePause(laneId: number, buffered: number): void {
    const lane = this.laneById[laneId];
    if (!lane) return;
    lane.handleHelperPause(buffered);
  }

  handleDrain(laneId: number, buffered: number): void {
    const lane = this.laneById[laneId];
    if (!lane) return;
    lane.handleHelperDrain(buffered);
  }

  handleCredit(laneId: number, grantBytes: number): void {
    const lane = this.laneById[laneId];
    if (!lane) return;
    lane.handleHelperCredit(grantBytes);
  }

  handlePipeDrain(): void {
    for (const lane of this.laneById) {
      lane?.handlePipeDrain();
    }
  }

  handleEvent(ev: RtcEvent): void {
    if (this._closed) return;
    switch (ev.op) {
      case 'ack': {
        this.resolveNextOp('ack', ev.opRef, undefined);
        break;
      }
      case 'sdp': {
        const desc: RtcSessionDescription = {
          type: ev.type,
          sdp: ev.sdp,
          iceRestart: ev.iceRestart,
        };
        this.resolveNextOp('sdp', undefined, desc);
        break;
      }
      case 'iceCandidate': {
        const cand: RtcIceCandidate = {
          candidate: ev.candidate,
          sdpMid: ev.sdpMid,
          sdpMLineIndex: ev.sdpMLineIndex,
          usernameFragment: ev.usernameFragment,
        };
        for (const fn of [...this.iceCandidateListeners]) {
          if (this._closed) break;
          fn(cand);
        }
        break;
      }
      case 'state': {
        const st: RtcConnectionStateEvent = {
          connectionState: ev.connectionState,
          iceConnectionState: ev.iceConnectionState,
          iceGatheringState: ev.iceGatheringState,
        };
        for (const fn of [...this.stateListeners]) {
          if (this._closed) break;
          fn(st);
        }
        break;
      }
      case 'open': {
        if (!Number.isInteger(ev.maxMessage) || ev.maxMessage < MIN_MAX_MESSAGE) {
          this.forceClose('max_message_too_small');
          return;
        }
        this._maxMessage = ev.maxMessage;
        this._isOpen = true;
        for (const lane of this.laneById) {
          lane?.flushInboundCreditIfNeeded();
        }
        const hasMedia = Boolean(ev.media) && Boolean(this.media);
        const info: RtcOpenInfo = {
          maxMessage: ev.maxMessage,
          lanes: ev.lanes,
          media: hasMedia,
        };
        this.openInfo = info;
        for (const w of this.openWaiters.splice(0)) {
          w.resolve(info);
        }
        if (hasMedia) {
          this.markMediaReady();
        }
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
        for (const fn of [...this.restartListeners]) {
          if (this._closed) break;
          fn(restartEv);
        }
        break;
      }
      case 'closed': {
        this.finish(ev.reason || 'closed');
        break;
      }
      case 'error': {
        const err = helperErrorToTransportError(ev);
        if (this.rejectMatchingOp(ev.opRef, err)) {
          return;
        }
        this.emitError(err);
        if (ev.code === 'max_message_too_small') {
          this.finish(ev.code);
        }
        break;
      }
      case 'ready':
        break;
    }
  }

  private markMediaReady(): void {
    if (this._mediaReady || !this.media) return;
    this._mediaReady = true;
    const m = this.media;
    const listeners = [...this.mediaReadyListeners];
    this.mediaReadyListeners.clear();
    for (const fn of listeners) {
      if (this._closed) break;
      fn(m);
    }
  }

  private enqueueOp<T>(expect: 'sdp' | 'ack', opRef: string, cmd: RtcCommand): Promise<T> {
    if (this._closed) {
      return Promise.reject(new RtcTransportError('session_closed', `session ${this.sid} is closed`));
    }
    return new Promise<T>((resolve, reject) => {
      this.pendingOps.push({
        expect,
        opRef,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.manager.sendCommandFrame(this.sid, cmd);
    });
  }

  private resolveNextOp(expect: 'sdp' | 'ack', opRef: string | undefined, value: unknown): void {
    const idx = this.pendingOps.findIndex((p) => p.expect === expect && (!opRef || !p.opRef || p.opRef === opRef));
    if (idx < 0) return;
    const [op] = this.pendingOps.splice(idx, 1);
    op!.resolve(value);
  }

  private emitError(err: RtcTransportError): void {
    for (const fn of [...this.errorListeners]) {
      if (this._closed) break;
      fn(err);
    }
    this.manager.notifyError(err, this.sid);
  }

  private rejectMatchingOp(opRef: string | undefined, err: Error): boolean {
    if (!opRef || this.pendingOps.length === 0) return false;
    const idx = this.pendingOps.findIndex((p) => p.opRef === opRef);
    if (idx < 0) return false;
    const [op] = this.pendingOps.splice(idx, 1);
    op!.reject(err);
    return true;
  }

  private finish(reason: string): void {
    if (this._closed) return;
    this._closed = true;
    this._closeReason = reason;
    this.manager.onSessionClosed(this.sid);

    const closeErr = new RtcTransportError('session_closed', `rtc session closed: ${reason}`);
    for (const op of this.pendingOps.splice(0)) {
      op.reject(closeErr);
    }
    for (const w of this.openWaiters.splice(0)) {
      w.reject(closeErr);
    }
    for (const lane of this.laneById) {
      lane?.cleanup();
    }
    this.iceCandidateListeners.clear();
    this.stateListeners.clear();
    this.restartListeners.clear();
    this.mediaReadyListeners.clear();
    this.errorListeners.clear();

    const listeners = [...this.closeListeners];
    this.closeListeners.clear();
    for (const fn of listeners) fn(reason);
  }
}

/** Lazily manages a single shared Go/Pion WebRTC helper child process and its L0 sessions. */
export class RtcHelperManager {
  private enabled: boolean;
  private readonly binaryPath?: string;
  private readonly args: readonly string[];
  private readonly maxSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly readyTimeoutMs: number;
  private readonly shutdownGraceMs: number;
  private readonly onStderr?: (line: string) => void;
  private readonly onError?: (err: RtcTransportError, sid: number) => void;
  private readonly spawnProcess?: () => RtcChildProcess;

  private proc: RtcChildProcess | undefined;
  private startPromise: Promise<void> | undefined;
  private nextSid = 1;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private shuttingDown = false;
  private readonly sessions = new Map<number, RtcSessionImpl>();

  constructor(opts: RtcHelperOptions = {}) {
    this.enabled = opts.enabled ?? false;
    this.binaryPath = opts.binaryPath;
    this.args = opts.args ?? [];
    const maxS = opts.maxSessions ?? DEFAULT_MAX_SESSIONS;
    if (!Number.isInteger(maxS) || maxS < 1 || maxS > ABSOLUTE_MAX_SESSIONS) {
      throw new RtcTransportError('invalid_config', `maxSessions must be 1..${ABSOLUTE_MAX_SESSIONS}, got ${maxS}`);
    }
    this.maxSessions = maxS;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.readyTimeoutMs = opts.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.shutdownGraceMs = opts.shutdownGraceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
    this.onStderr = opts.onStderr;
    this.onError = opts.onError;
    this.spawnProcess = opts.spawnProcess;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isRunning(): boolean {
    return this.proc !== undefined;
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  /** Enables or disables remote WebRTC capability. Disabling shuts down any running helper cleanly. */
  async setEnabled(enabled: boolean): Promise<void> {
    this.enabled = enabled;
    if (!enabled) {
      await this.shutdown('remote_disabled');
    }
  }

  /** Lazily spawns the Go/Pion helper (only when enabled) and initializes a new L0 session. */
  async openSession(opts: RtcSessionOptions): Promise<RtcTransport> {
    if (!this.enabled) {
      throw new RtcTransportError('remote_disabled', 'remote WebRTC transport is disabled');
    }
    if (this.sessions.size >= this.maxSessions) {
      throw new RtcTransportError('max_sessions_reached', `maximum concurrent rtc sessions (${this.maxSessions}) reached`);
    }

    this.cancelIdleTimer();
    await this.ensureStarted();

    // Re-check after awaiting startup in case capability was disabled concurrently.
    if (!this.enabled) {
      throw new RtcTransportError('remote_disabled', 'remote WebRTC transport was disabled');
    }
    if (this.sessions.size >= this.maxSessions) {
      throw new RtcTransportError('max_sessions_reached', `maximum concurrent rtc sessions (${this.maxSessions}) reached`);
    }

    const sid = this.allocSid();
    const session = new RtcSessionImpl(this, sid, opts);
    this.sessions.set(sid, session);
    try {
      await session.initOnHelper(opts);
      return session;
    } catch (err) {
      this.sessions.delete(sid);
      session.handleHelperClosed('init_failed');
      this.scheduleIdleIfEmpty();
      throw err;
    }
  }

  /** Gracefully shuts down the helper child process and closes all active sessions. */
  async shutdown(reason = 'shutdown'): Promise<void> {
    this.cancelIdleTimer();
    const proc = this.proc;
    this.closeAllSessions(reason);
    if (!proc) return;

    this.shuttingDown = true;
    this.proc = undefined;
    this.startPromise = undefined;

    const exitPromise = new Promise<void>((resolve) => {
      proc.onExit(() => resolve());
    });

    try {
      proc.stdin.write(encodeRtcCommand(0, { op: 'shutdown' }));
    } catch {
      // ignore broken pipe during shutdown
    }
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }

    const exitedGracefully = await this.waitWithTimeout(exitPromise, this.shutdownGraceMs);
    if (!exitedGracefully) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // already exited
      }
      const exitedAfterTerm = await this.waitWithTimeout(exitPromise, Math.min(this.shutdownGraceMs, 1000));
      if (!exitedAfterTerm) {
        try {
          proc.kill('SIGKILL');
        } catch {
          // already exited
        }
      }
    }
    this.shuttingDown = false;
  }

  sendCommandFrame(sid: number, cmd: RtcCommand): boolean {
    if (!this.proc) return false;
    return this.writeToHelper(encodeRtcCommand(sid, cmd));
  }

  sendDataFrame(sid: number, lane: RtcLaneIdValue, payload: Uint8Array): boolean {
    if (!this.proc) return false;
    return this.writeToHelper(encodeRtcData(sid, lane, payload));
  }

  sendCreditFrame(sid: number, lane: RtcLaneIdValue, grantBytes: number): boolean {
    if (!this.proc || grantBytes <= 0) return false;
    return this.writeToHelper(encodeRtcCredit(sid, lane, grantBytes));
  }

  notifyError(err: RtcTransportError, sid: number): void {
    this.onError?.(err, sid);
  }

  onSessionClosed(sid: number): void {
    this.sessions.delete(sid);
    this.scheduleIdleIfEmpty();
  }

  private allocSid(): number {
    for (let i = 0; i < 1024; i++) {
      const candidate = this.nextSid;
      this.nextSid = this.nextSid >= 0x7fffffff ? 1 : this.nextSid + 1;
      if (candidate > 0 && !this.sessions.has(candidate)) {
        return candidate;
      }
    }
    throw new RtcTransportError('max_sessions_reached', 'unable to allocate unique rtc session id');
  }

  private ensureStarted(): Promise<void> {
    if (this.proc && !this.startPromise) {
      return Promise.resolve();
    }
    if (this.startPromise) {
      return this.startPromise;
    }

    this.startPromise = this.spawnAndWaitReady().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  private spawnAndWaitReady(): Promise<void> {
    let proc: RtcChildProcess;
    if (this.spawnProcess) {
      proc = this.spawnProcess();
    } else {
      if (!this.binaryPath) {
        return Promise.reject(new RtcTransportError('helper_unavailable', 'no rtc helper binaryPath configured'));
      }
      const child = spawn(this.binaryPath, ['--max-sessions', String(this.maxSessions), ...this.args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      proc = wrapNodeChildProcess(child);
    }

    const decoder = new RtcFrameDecoder();
    this.proc = proc;

    if (proc.stderr && this.onStderr) {
      const cb = this.onStderr;
      let errBuf = '';
      proc.stderr.on('data', (chunk: Buffer | string) => {
        errBuf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        let nl = errBuf.indexOf('\n');
        while (nl >= 0) {
          cb(errBuf.slice(0, nl));
          errBuf = errBuf.slice(nl + 1);
          nl = errBuf.indexOf('\n');
        }
      });
    }

    proc.stdin.on('drain', () => {
      if (this.proc !== proc) return;
      for (const sess of [...this.sessions.values()]) {
        sess.handlePipeDrain();
      }
    });

    proc.stdin.on('error', () => {
      // Handled via exit/close lifecycle
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finishReady = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(() => {
        finishReady(new RtcTransportError('timeout', `rtc helper did not become ready within ${this.readyTimeoutMs}ms`));
        void this.shutdown('ready_timeout');
      }, this.readyTimeoutMs);
      timer.unref?.();

      const handleFrame = (frame: RtcStdioFrame) => {
        if (this.proc !== proc) return;
        if (!settled && frame.type === RtcFrameType.Event && frame.sid === 0) {
          const ev = this.parseEvent(frame.body);
          if (ev?.op === 'ready') {
            if (ev.protocol !== RTC_PROTOCOL_VERSION) {
              finishReady(
                new RtcTransportError(
                  'protocol_error',
                  `unsupported rtc helper protocol ${ev.protocol} (expected ${RTC_PROTOCOL_VERSION})`,
                ),
              );
              void this.shutdown('protocol_mismatch');
              return;
            }
            finishReady();
            return;
          }
        }
        this.routeFrame(frame);
      };

      proc.stdout.on('data', (chunk: Buffer | Uint8Array | string) => {
        if (this.proc !== proc) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
        try {
          decoder.push(buf, handleFrame);
        } catch (err) {
          const e = err instanceof Error ? err : new Error(String(err));
          finishReady(new RtcTransportError('protocol_error', e.message));
          void this.shutdown('framing_error');
        }
      });

      proc.onError?.((err) => {
        if (this.proc !== proc) return;
        finishReady(new RtcTransportError('helper_unavailable', err.message));
        this.handleUnexpectedExit(`spawn_error:${err.message}`);
      });

      proc.onExit((code, signal) => {
        if (this.proc !== proc) return;
        const reason = signal ? `helper_signal:${signal}` : `helper_exited:${code ?? 'unknown'}`;
        finishReady(new RtcTransportError('helper_exited', reason));
        if (!this.shuttingDown) {
          this.handleUnexpectedExit(reason);
        }
      });
    });
  }

  private routeFrame(frame: RtcStdioFrame): void {
    const sess = this.sessions.get(frame.sid);
    if (!sess) {
      if (frame.type === RtcFrameType.Event) {
        const ev = this.parseEvent(frame.body);
        if (ev?.op === 'error') {
          this.notifyError(helperErrorToTransportError(ev), frame.sid);
        }
      }
      return;
    }

    switch (frame.type) {
      case RtcFrameType.Data:
        sess.handleData(frame.lane, frame.body);
        break;
      case RtcFrameType.Pause:
        sess.handlePause(frame.lane, decodeBackpressureAmount(frame.body));
        break;
      case RtcFrameType.Drain:
        sess.handleDrain(frame.lane, decodeBackpressureAmount(frame.body));
        break;
      case RtcFrameType.Credit:
        sess.handleCredit(frame.lane, decodeCreditAmount(frame.body));
        break;
      case RtcFrameType.Event: {
        const ev = this.parseEvent(frame.body);
        if (ev) sess.handleEvent(ev);
        break;
      }
      default:
        break;
    }
  }

  private parseEvent(body: Uint8Array): RtcEvent | undefined {
    try {
      return JSON.parse(Buffer.from(body).toString('utf8')) as RtcEvent;
    } catch {
      return undefined;
    }
  }

  private writeToHelper(framed: Buffer): boolean {
    if (!this.proc) return false;
    try {
      return this.proc.stdin.write(framed);
    } catch {
      return false;
    }
  }

  private handleUnexpectedExit(reason: string): void {
    this.cancelIdleTimer();
    this.proc = undefined;
    this.closeAllSessions(reason);
  }

  private closeAllSessions(reason: string): void {
    const active = [...this.sessions.values()];
    this.sessions.clear();
    for (const sess of active) {
      sess.handleHelperClosed(reason);
    }
  }

  private scheduleIdleIfEmpty(): void {
    if (this.sessions.size > 0 || !this.proc || this.idleTimeoutMs <= 0) return;
    this.cancelIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.sessions.size === 0 && this.proc) {
        void this.shutdown('idle_timeout');
      }
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
  }

  private waitWithTimeout(p: Promise<void>, ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const t = setTimeout(() => resolve(false), ms);
      t.unref?.();
      p.then(() => {
        clearTimeout(t);
        resolve(true);
      });
    });
  }
}
