// L1 Multiplexer for hublink (PLAN.md §6.2).
//
// Depends ONLY on L0 Transport types (`./transport`) and L1 frame codec (`./frame`).
// Never imports concrete transports, crypto, or backend application modules,
// and uses no Node API: the mobile PWA runs it in the browser.
import {
  CancelCode,
  FRAME_HEADER_LEN,
  FrameCodecError,
  FrameFlag,
  FrameType,
  MAX_MESSAGE_BYTES,
  MAX_PLAINTEXT_FRAME,
  concatChunks,
  decodeCancelReason,
  decodeCreditPayload,
  decodeFrame,
  decodeGoawayPayload,
  decodeOpenAux,
  encodeCancelReason,
  encodeCreditPayload,
  encodeFrame,
  encodeGoawayPayload,
  encodeOpenAux,
  fragmentMessage,
  lanesForKind,
  type CancelCodeValue,
  type DecodedFrame,
  type StreamKind,
  type StreamLanes,
} from './frame';
import { LANE_CLASSES, isSinglePipe, type LaneClass, type Transport } from './transport';

export const DEFAULT_INITIAL_STREAM_WINDOW = 1 * 1024 * 1024; // 1 MiB
export const DEFAULT_BULK_STREAM_WINDOW = 4 * 1024 * 1024; // 4 MiB
export const DEFAULT_MAX_STREAM_RECV_BYTES = 16 * 1024 * 1024; // 16 MiB
export const DEFAULT_MAX_SESSION_RECV_BYTES = 64 * 1024 * 1024; // 64 MiB
export const DEFAULT_MAX_SESSION_REASSEMBLY_BYTES = 32 * 1024 * 1024; // 32 MiB
export const DEFAULT_MAX_PRE_OPEN_CANCELS = 1024;
export const DEFAULT_MAX_CONCURRENT_STREAMS = 1024;
export const DEFAULT_MAX_OUT_OF_ORDER_IDS = 65536;

const EMPTY = new Uint8Array(0);

export interface MuxOptions {
  /** 'initiator' allocates odd stream IDs (1,3,...); 'responder' allocates even (2,4,...). */
  readonly role: 'initiator' | 'responder';
  /** Explicit single-pipe override (used by L2 when wrapping a single-pipe L0 transport). */
  readonly singlePipe?: boolean;
  /** Maximum plaintext L1 frame size in bytes (default MAX_PLAINTEXT_FRAME = 65518). */
  readonly maxFrameBytes?: number;
  /** Maximum single reassembled message size in bytes (default 64 MiB). */
  readonly maxMessageBytes?: number;
  /** Initial per-stream receive flow credit window in bytes (default 1 MiB). */
  readonly initialStreamWindow?: number;
  /** Target per-stream receive flow credit window for bulk receive lanes (default 4 MiB when initialStreamWindow is unset). */
  readonly bulkStreamWindow?: number;
  /** Maximum per-stream receive buffer + reassembly bytes before overflow (default 16 MiB). */
  readonly maxStreamRecvBytes?: number;
  /** Maximum session-wide receive buffer + reassembly bytes before overflow (default 64 MiB). */
  readonly maxSessionRecvBytes?: number;
  /** Maximum session-wide partial reassembly bytes across all streams (default 32 MiB). */
  readonly maxSessionReassemblyBytes?: number;
  /** Bounded cap on pre-open cancel table (default 1024). */
  readonly maxPreOpenCancels?: number;
  /** Maximum concurrent open streams (default 1024). */
  readonly maxConcurrentStreams?: number;
  /** On single-pipe transports, max bulk frames flushed synchronously before yielding (default 2). */
  readonly singlePipeBulkBurst?: number;
  readonly onStream?: (stream: MuxStream) => void;
  readonly onSessionMessage?: (msg: Uint8Array) => void;
  readonly onClose?: (reason: string) => void;
}

export interface StreamSendOptions {
  readonly fin?: boolean;
  readonly aux?: number;
}

export interface OpenStreamOptions {
  readonly kind?: StreamKind;
  readonly lanes?: StreamLanes;
  readonly payload?: Uint8Array;
  readonly fin?: boolean;
}

export interface MuxStream {
  readonly id: number;
  readonly kind: StreamKind;
  readonly sendLane: LaneClass;
  readonly recvLane: LaneClass;
  readonly openPayload: Uint8Array;
  readonly closed: boolean;
  readonly recvBufferedBytes: number;
  /** Enqueues a message (fragmenting if needed) and resolves once all its
   * frames have been written to the underlying lane. Rejects if cancelled/closed. */
  send(msg: Uint8Array, opts?: StreamSendOptions): Promise<void>;
  /** Synchronously enqueues a message into the stream's outbound queue and
   * triggers the scheduler. Returns false if closed/ended/too large. */
  trySend(msg: Uint8Array, opts?: StreamSendOptions): boolean;
  /** Half-closes the send direction cleanly (sends FIN on sendLane). */
  end(): void;
  /** Cancels the stream in both directions (sends CANCEL on control lane). */
  cancel(code?: CancelCodeValue, reason?: string): void;
  /** Registers the message receiver and delivers any buffered messages. */
  onMessage(fn: (msg: Uint8Array, aux: number) => void): void;
  /** Pauses message delivery (messages buffer up to maxStreamRecvBytes and credit pauses).
   * An optional `bypass` predicate lets tiny single-frame control messages (e.g.
   * opposite-direction bridge credit/abort frames) deliver immediately without
   * releasing backpressure on buffered body chunks. */
  pause(bypass?: (msg: Uint8Array, aux: number) => boolean): void;
  /** Resumes message delivery and drains buffered messages. */
  resume(): void;
  /** Called once when the remote send direction ends cleanly (FIN) and all queued messages are delivered. */
  onEnd(fn: () => void): void;
  /** Called once if the stream is cancelled (locally, remotely, overflow, or session close). */
  onCancel(fn: (code: CancelCodeValue, reason: string) => void): void;
}

export interface MuxStats {
  readonly openStreams: number;
  readonly openingStreams: number;
  readonly preOpenCancels: number;
  readonly sessionReassemblyBytes: number;
  readonly sessionRecvBytes: number;
  readonly framesSent: Record<LaneClass, number>;
  readonly framesRecv: Record<LaneClass, number>;
}

interface OutboundItem {
  readonly kind: 'open' | 'data' | 'fin';
  readonly data: Uint8Array;
  readonly aux: number;
  readonly fin: boolean;
  offset: number;
  readonly resolve?: () => void;
  readonly reject?: (err: Error) => void;
}

interface QueuedInbound {
  readonly data: Uint8Array;
  readonly aux: number;
}

interface PendingOpen {
  readonly streamId: number;
  readonly kind: StreamKind;
  readonly lanes: StreamLanes;
  readonly chunks: Uint8Array[];
  bytes: number;
}

class MuxStreamImpl implements MuxStream {
  readonly id: number;
  readonly kind: StreamKind;
  readonly sendLane: LaneClass;
  readonly recvLane: LaneClass;
  readonly openPayload: Uint8Array;

  private readonly mux: Multiplexer;
  private readonly recvWindow: number;
  private readonly outbound: OutboundItem[] = [];
  private readonly recvQueue: QueuedInbound[] = [];
  private readonly reassemblyChunks: Uint8Array[] = [];

  private reassemblyBytes = 0;
  private reassemblyAux = 0;
  private recvBuffered = 0;
  private receivedBytes = 0n;
  private consumedBytes = 0n;
  private advertisedCredit: bigint;
  private peerCredit: bigint;
  private bytesSent = 0n;

  private localEnded = false;
  private remoteEnded = false;
  private cancelled = false;
  private paused = false;
  private pauseBypass?: (msg: Uint8Array, aux: number) => boolean;
  private endDelivered = false;
  private cancelDelivered = false;
  private inReadyQueue = false;

  private messageHandler?: (msg: Uint8Array, aux: number) => void;
  private endHandler?: () => void;
  private cancelHandler?: (code: CancelCodeValue, reason: string) => void;
  private cancelInfo?: { code: CancelCodeValue; reason: string };

  constructor(
    mux: Multiplexer,
    id: number,
    kind: StreamKind,
    sendLane: LaneClass,
    recvLane: LaneClass,
    openPayload: Uint8Array,
    initialWindow: number,
    recvWindow: number,
    remoteEnded = false,
  ) {
    this.mux = mux;
    this.id = id;
    this.kind = kind;
    this.sendLane = sendLane;
    this.recvLane = recvLane;
    this.openPayload = openPayload;
    this.recvWindow = recvWindow;
    this.advertisedCredit = BigInt(initialWindow);
    this.peerCredit = BigInt(initialWindow);
    this.remoteEnded = remoteEnded;
  }

  /** Advertises the expanded bulk receive window immediately once the peer already
   * holds the stream (called on responder accept for bulk-receiving streams). */
  advertiseExpandedWindow(): void {
    const target = BigInt(this.recvWindow);
    if (this.cancelled || this.remoteEnded || target <= this.advertisedCredit) return;
    this.advertisedCredit = target;
    this.mux._sendControlFrame(encodeFrame(FrameType.CREDIT, 0, this.id, 0, encodeCreditPayload(target)));
  }

  get closed(): boolean {
    return this.cancelled || (this.localEnded && this.remoteEnded && this.outbound.length === 0 && this.recvQueue.length === 0);
  }

  get recvBufferedBytes(): number {
    return this.recvBuffered + this.reassemblyBytes;
  }

  get currentReassemblyBytes(): number {
    return this.reassemblyBytes;
  }

  get currentRecvQueueBytes(): number {
    return this.recvBuffered;
  }

  get isInReadyQueue(): boolean {
    return this.inReadyQueue;
  }

  setInReadyQueue(v: boolean): void {
    this.inReadyQueue = v;
  }

  /** Enqueues initial OPEN frames for locally initiated streams. */
  enqueueOpen(aux: number, payload: Uint8Array, fin: boolean): void {
    if (fin) this.localEnded = true;
    this.outbound.push({ kind: 'open', data: payload, aux, fin, offset: 0 });
    this.mux._enqueueReadyStream(this);
  }

  send(msg: Uint8Array, opts: StreamSendOptions = {}): Promise<void> {
    if (this.cancelled || this.localEnded || this.mux.closed) {
      return Promise.reject(new Error('stream closed'));
    }
    if (msg.byteLength > this.mux.maxMessageBytes) {
      return Promise.reject(
        new FrameCodecError('message_too_large', `message length ${msg.byteLength} exceeds ${this.mux.maxMessageBytes}`),
      );
    }
    const fin = opts.fin ?? false;
    const aux = opts.aux ?? 0;
    if (fin) this.localEnded = true;
    return new Promise<void>((resolve, reject) => {
      this.outbound.push({ kind: 'data', data: msg, aux, fin, offset: 0, resolve, reject });
      this.mux._enqueueReadyStream(this);
    });
  }

  trySend(msg: Uint8Array, opts: StreamSendOptions = {}): boolean {
    if (this.cancelled || this.localEnded || this.mux.closed) return false;
    if (msg.byteLength > this.mux.maxMessageBytes) return false;
    const fin = opts.fin ?? false;
    const aux = opts.aux ?? 0;
    if (fin) this.localEnded = true;
    this.outbound.push({ kind: 'data', data: msg, aux, fin, offset: 0 });
    this.mux._enqueueReadyStream(this);
    return true;
  }

  end(): void {
    if (this.cancelled || this.localEnded || this.mux.closed) return;
    this.localEnded = true;
    this.outbound.push({ kind: 'fin', data: EMPTY, aux: 0, fin: true, offset: 0 });
    this.mux._enqueueReadyStream(this);
  }

  cancel(code: CancelCodeValue = CancelCode.CANCELLED, reason = ''): void {
    if (this.cancelled) return;
    this.mux._cancelStream(this, code, reason, true);
  }

  onMessage(fn: (msg: Uint8Array, aux: number) => void): void {
    this.messageHandler = fn;
    if (!this.paused) this.drainRecvQueue();
  }

  pause(bypass?: (msg: Uint8Array, aux: number) => boolean): void {
    this.paused = true;
    this.pauseBypass = bypass;
  }

  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.pauseBypass = undefined;
    this.drainRecvQueue();
  }

  onEnd(fn: () => void): void {
    this.endHandler = fn;
    if (this.remoteEnded && this.recvQueue.length === 0 && !this.endDelivered && !this.cancelled) {
      this.endDelivered = true;
      queueMicrotask(() => {
        if (!this.cancelled) this.endHandler?.();
      });
    }
  }

  onCancel(fn: (code: CancelCodeValue, reason: string) => void): void {
    this.cancelHandler = fn;
    if (this.cancelled && !this.cancelDelivered && this.cancelInfo) {
      this.cancelDelivered = true;
      const info = this.cancelInfo;
      queueMicrotask(() => this.cancelHandler?.(info.code, info.reason));
    }
  }

  /** Whether this stream currently has an outbound frame permitted by flow credit. */
  hasSendableFrame(): boolean {
    if (this.cancelled || this.outbound.length === 0) return false;
    const head = this.outbound[0]!;
    if (head.kind === 'open' || head.kind === 'fin') return true;
    if (head.data.byteLength === 0) return true;
    return this.bytesSent < this.peerCredit;
  }

  /** Pops one encoded wire frame (up to maxPayload and available flow credit). */
  popNextFrame(maxPayload: number): Uint8Array | null {
    if (this.cancelled || this.outbound.length === 0) return null;
    const head = this.outbound[0]!;

    if (head.kind === 'fin') {
      this.outbound.shift();
      const frame = encodeFrame(FrameType.DATA, FrameFlag.FIN, this.id, 0, EMPTY);
      head.resolve?.();
      this.checkBothEnded();
      return frame;
    }

    if (head.kind === 'open') {
      const rem = head.data.byteLength - head.offset;
      if (rem <= maxPayload) {
        const slice = head.offset === 0 ? head.data : head.data.subarray(head.offset);
        this.outbound.shift();
        const flags = head.fin ? FrameFlag.FIN : 0;
        const frame = encodeFrame(FrameType.OPEN, flags, this.id, head.aux, slice);
        head.resolve?.();
        this.checkBothEnded();
        return frame;
      }
      const slice = head.data.subarray(head.offset, head.offset + maxPayload);
      head.offset += maxPayload;
      return encodeFrame(FrameType.OPEN, FrameFlag.MORE, this.id, head.aux, slice);
    }

    // DATA frame — constrained by both maxPayload and peerCredit
    if (head.data.byteLength === 0) {
      this.outbound.shift();
      const flags = head.fin ? FrameFlag.FIN : 0;
      const frame = encodeFrame(FrameType.DATA, flags, this.id, head.aux, EMPTY);
      head.resolve?.();
      this.checkBothEnded();
      return frame;
    }

    const creditLeftBig = this.peerCredit - this.bytesSent;
    if (creditLeftBig <= 0n) return null;
    const creditLeft = creditLeftBig > BigInt(maxPayload) ? maxPayload : Number(creditLeftBig);
    const rem = head.data.byteLength - head.offset;
    const take = Math.min(rem, maxPayload, creditLeft);
    const slice = head.data.subarray(head.offset, head.offset + take);
    head.offset += take;
    this.bytesSent += BigInt(take);
    const isLast = head.offset === head.data.byteLength;
    if (isLast) this.outbound.shift();
    const flags = isLast ? (head.fin ? FrameFlag.FIN : 0) : FrameFlag.MORE;
    const frame = encodeFrame(FrameType.DATA, flags, this.id, head.aux, slice);
    if (isLast) {
      head.resolve?.();
      this.checkBothEnded();
    }
    return frame;
  }

  /** Updates cumulative monotonic peer credit; returns true if stream became sendable. */
  applyPeerCredit(cumulative: bigint): boolean {
    if (this.cancelled || cumulative <= this.peerCredit) return false;
    this.peerCredit = cumulative;
    return this.hasSendableFrame();
  }

  /** Handles an incoming DATA frame on this stream. */
  handleData(frame: DecodedFrame): void {
    if (this.cancelled || this.remoteEnded) return;
    const payload = frame.payload;
    const len = payload.byteLength;
    const more = (frame.flags & FrameFlag.MORE) !== 0;
    const fin = (frame.flags & FrameFlag.FIN) !== 0;

    // Pure FIN (0-byte end-of-stream) when not mid-fragment
    if (!more && fin && len === 0 && this.reassemblyBytes === 0) {
      this.markRemoteEnded();
      return;
    }

    const nextMsgBytes = this.reassemblyBytes + len;
    if (nextMsgBytes > this.mux.maxMessageBytes) {
      this.mux._cancelStream(this, CancelCode.MESSAGE_TOO_LARGE, 'message exceeds maxMessageBytes', true);
      return;
    }

    if (more) {
      // Partial fragment: enforce reassembly and receive buffer caps.
      if (
        this.mux._wouldOverflowReassembly(len) ||
        this.recvBuffered + nextMsgBytes > this.mux.maxStreamRecvBytes ||
        this.mux._wouldOverflowSessionRecv(len)
      ) {
        this.mux._cancelStream(this, CancelCode.OVERFLOW, 'receive buffer overflow', true);
        return;
      }
      if (this.reassemblyChunks.length === 0) this.reassemblyAux = frame.aux;
      if (len > 0) {
        this.reassemblyChunks.push(payload.slice());
        this.reassemblyBytes += len;
        this.receivedBytes += BigInt(len);
        this.mux._addReassemblyBytes(len);
      }
      // If consumer is active & not backpressured, extend credit for a single
      // message larger than initialStreamWindow (up to cap + 1) so legitimate
      // large fragmented messages do not deadlock and messages exceeding the
      // stream/reassembly cap trip OVERFLOW instead of stalling at exact cap.
      if (!this.paused && this.messageHandler && this.recvQueue.length === 0) {
        const cap = Math.min(
          this.mux.maxStreamRecvBytes,
          this.mux.maxSessionReassemblyBytes,
          this.mux.maxSessionRecvBytes,
          this.mux.maxMessageBytes,
        );
        if (this.reassemblyBytes <= cap) {
          const desired = this.consumedBytes + BigInt(Math.min(this.reassemblyBytes + this.recvWindow, cap + 1));
          this.maybeSendCredit(desired);
        }
      }
      return;
    }

    // Final fragment (or single-frame message).
    // Multi-frame reassembled messages are bounded by the stream/reassembly caps
    // even when delivered directly to an active unpaused consumer; any buffered
    // message is also bounded by maxStreamRecvBytes and maxSessionRecvBytes.
    // Single-frame control messages approved by pauseBypass (e.g. reverse-direction
    // bridge credit or abort) deliver immediately while paused without lifting
    // backpressure on buffered payload chunks or reordering trailing body frames.
    const bypass =
      this.paused &&
      this.reassemblyChunks.length === 0 &&
      this.messageHandler !== undefined &&
      this.pauseBypass !== undefined &&
      this.pauseBypass(payload, frame.aux);
    const willBuffer = !bypass && (this.paused || !this.messageHandler || this.recvQueue.length > 0);
    if (
      (this.reassemblyChunks.length > 0 &&
        (nextMsgBytes > this.mux.maxStreamRecvBytes ||
          nextMsgBytes > this.mux.maxSessionReassemblyBytes ||
          this.mux._wouldOverflowSessionRecv(len))) ||
      (willBuffer && (this.recvBuffered + nextMsgBytes > this.mux.maxStreamRecvBytes || this.mux._wouldOverflowSessionRecv(len)))
    ) {
      this.mux._cancelStream(this, CancelCode.OVERFLOW, 'receive buffer overflow', true);
      return;
    }

    const aux = this.reassemblyChunks.length > 0 ? this.reassemblyAux : frame.aux;
    let msg: Uint8Array;
    if (this.reassemblyChunks.length > 0) {
      if (len > 0) this.reassemblyChunks.push(payload);
      msg = concatChunks(this.reassemblyChunks, nextMsgBytes);
      this.mux._addReassemblyBytes(-this.reassemblyBytes);
      this.reassemblyChunks.length = 0;
      this.reassemblyBytes = 0;
    } else {
      msg = payload.slice();
    }
    this.receivedBytes += BigInt(len);

    if (!willBuffer && this.messageHandler) {
      this.consumedBytes += BigInt(msg.byteLength);
      this.maybeSendCredit(this.consumedBytes + BigInt(this.recvWindow));
      this.messageHandler(msg, aux);
    } else {
      this.recvQueue.push({ data: msg, aux });
      this.recvBuffered += msg.byteLength;
      this.mux._addRecvBytes(msg.byteLength);
    }

    if (fin) this.markRemoteEnded();
  }

  private drainRecvQueue(): void {
    while (!this.paused && !this.cancelled && this.messageHandler && this.recvQueue.length > 0) {
      const item = this.recvQueue.shift()!;
      this.recvBuffered -= item.data.byteLength;
      this.mux._addRecvBytes(-item.data.byteLength);
      this.consumedBytes += BigInt(item.data.byteLength);
      this.maybeSendCredit(this.consumedBytes + BigInt(this.recvWindow));
      this.messageHandler(item.data, item.aux);
    }
    if (this.remoteEnded && this.recvQueue.length === 0 && !this.endDelivered && !this.cancelled) {
      this.endDelivered = true;
      this.endHandler?.();
      this.checkBothEnded();
    }
  }

  private maybeSendCredit(desired: bigint): void {
    if (this.cancelled || this.remoteEnded) return;
    if (desired <= this.advertisedCredit) return;
    const threshold = BigInt(Math.max(1, this.recvWindow >>> 1));
    const remaining = this.advertisedCredit - this.receivedBytes;
    const lowRemain = BigInt(Math.max(1, this.recvWindow >>> 2));
    if (desired - this.advertisedCredit >= threshold || remaining <= lowRemain) {
      this.advertisedCredit = desired;
      this.mux._sendControlFrame(encodeFrame(FrameType.CREDIT, 0, this.id, 0, encodeCreditPayload(desired)));
    }
  }

  private markRemoteEnded(): void {
    if (this.remoteEnded) return;
    this.remoteEnded = true;
    if (this.recvQueue.length === 0 && !this.endDelivered && !this.cancelled) {
      this.endDelivered = true;
      this.endHandler?.();
    }
    this.checkBothEnded();
  }

  private checkBothEnded(): void {
    if (!this.cancelled && this.localEnded && this.remoteEnded && this.outbound.length === 0 && this.recvQueue.length === 0) {
      this.mux._retireStream(this.id);
    }
  }

  /** Internal teardown on cancel or session close: frees all buffers immediately. */
  _terminate(code: CancelCodeValue, reason: string): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.pauseBypass = undefined;
    this.cancelInfo = { code, reason };

    if (this.reassemblyBytes > 0) {
      this.mux._addReassemblyBytes(-this.reassemblyBytes);
      this.reassemblyChunks.length = 0;
      this.reassemblyBytes = 0;
    }
    if (this.recvBuffered > 0) {
      this.mux._addRecvBytes(-this.recvBuffered);
      this.recvQueue.length = 0;
      this.recvBuffered = 0;
    }
    const err = new Error(reason ? `stream cancelled (${code}): ${reason}` : `stream cancelled (${code})`);
    for (const item of this.outbound.splice(0)) {
      item.reject?.(err);
    }
    if (this.cancelHandler && !this.cancelDelivered) {
      this.cancelDelivered = true;
      this.cancelHandler(code, reason);
    }
  }
}

export class Multiplexer {
  readonly role: 'initiator' | 'responder';
  readonly singlePipe: boolean;
  readonly maxFrameBytes: number;
  readonly maxPayload: number;
  readonly maxMessageBytes: number;
  readonly initialStreamWindow: number;
  readonly bulkStreamWindow: number;
  readonly maxStreamRecvBytes: number;
  readonly maxSessionRecvBytes: number;
  readonly maxSessionReassemblyBytes: number;
  readonly maxPreOpenCancels: number;
  readonly maxConcurrentStreams: number;

  private readonly transport: Transport;
  private readonly singlePipeBulkBurst: number;
  private readonly onStreamCb?: (stream: MuxStream) => void;
  private readonly onSessionMessageCb?: (msg: Uint8Array) => void;
  private readonly onCloseCb?: (reason: string) => void;

  private nextStreamId: number;
  private readonly peerParity: number;
  private peerConfirmedWatermark: number;
  private readonly peerSeenAboveWatermark = new Set<number>();
  private lastAcceptedPeerStreamId = 0;

  private readonly streams = new Map<number, MuxStreamImpl>();
  private readonly openingStreams = new Map<number, PendingOpen>();
  private readonly preOpenCancels = new Set<number>();

  private sessionMsgChunks: Uint8Array[] = [];
  private sessionMsgBytes = 0;

  private sessionReassemblyBytes = 0;
  private sessionRecvBytes = 0;

  private readonly controlFrames: Uint8Array[] = [];
  private readonly readyStreams: Record<LaneClass, MuxStreamImpl[]> = {
    control: [],
    events: [],
    bulk: [],
  };
  private readonly lanePaused: Record<LaneClass, boolean> = {
    control: false,
    events: false,
    bulk: false,
  };
  private pipePaused = false;
  private flushing = false;
  private bulkYieldScheduled = false;

  private nextPingId = 1;
  private readonly pendingPings = new Map<
    number,
    { sentAt: number; resolve: (rttMs: number) => void; reject: (err: Error) => void; timer?: ReturnType<typeof setTimeout> }
  >();

  private readonly framesSent: Record<LaneClass, number> = { control: 0, events: 0, bulk: 0 };
  private readonly framesRecv: Record<LaneClass, number> = { control: 0, events: 0, bulk: 0 };

  private _closed = false;
  private closeReason = '';

  constructor(transport: Transport, opts: MuxOptions) {
    this.transport = transport;
    this.role = opts.role;
    this.singlePipe = opts.singlePipe ?? isSinglePipe(transport);
    this.maxFrameBytes = Math.min(opts.maxFrameBytes ?? MAX_PLAINTEXT_FRAME, transport.maxMessage);
    if (this.maxFrameBytes <= FRAME_HEADER_LEN) {
      throw new RangeError(`maxFrameBytes must exceed header size ${FRAME_HEADER_LEN}, got ${this.maxFrameBytes}`);
    }
    this.maxPayload = this.maxFrameBytes - FRAME_HEADER_LEN;
    this.maxMessageBytes = opts.maxMessageBytes ?? MAX_MESSAGE_BYTES;
    this.initialStreamWindow = opts.initialStreamWindow ?? DEFAULT_INITIAL_STREAM_WINDOW;
    this.bulkStreamWindow =
      opts.bulkStreamWindow ?? (opts.initialStreamWindow !== undefined ? opts.initialStreamWindow : DEFAULT_BULK_STREAM_WINDOW);
    this.maxStreamRecvBytes = opts.maxStreamRecvBytes ?? DEFAULT_MAX_STREAM_RECV_BYTES;
    this.maxSessionRecvBytes = opts.maxSessionRecvBytes ?? DEFAULT_MAX_SESSION_RECV_BYTES;
    this.maxSessionReassemblyBytes = opts.maxSessionReassemblyBytes ?? DEFAULT_MAX_SESSION_REASSEMBLY_BYTES;
    this.maxPreOpenCancels = opts.maxPreOpenCancels ?? DEFAULT_MAX_PRE_OPEN_CANCELS;
    this.maxConcurrentStreams = opts.maxConcurrentStreams ?? DEFAULT_MAX_CONCURRENT_STREAMS;
    this.singlePipeBulkBurst = Math.max(1, opts.singlePipeBulkBurst ?? 2);

    this.onStreamCb = opts.onStream;
    this.onSessionMessageCb = opts.onSessionMessage;
    this.onCloseCb = opts.onClose;

    // Initiator allocates odd IDs (1,3,5...); responder allocates even IDs (2,4,6...).
    this.nextStreamId = this.role === 'initiator' ? 1 : 2;
    this.peerParity = this.role === 'initiator' ? 0 : 1;
    // Watermark starts 2 below first expected peer ID (0 for even -> next is 2; -1 for odd -> next is 1).
    this.peerConfirmedWatermark = this.role === 'initiator' ? 0 : -1;

    this.attachTransport();
  }

  get closed(): boolean {
    return this._closed;
  }

  stats(): MuxStats {
    return {
      openStreams: this.streams.size,
      openingStreams: this.openingStreams.size,
      preOpenCancels: this.preOpenCancels.size,
      sessionReassemblyBytes: this.sessionReassemblyBytes,
      sessionRecvBytes: this.sessionRecvBytes,
      framesSent: { ...this.framesSent },
      framesRecv: { ...this.framesRecv },
    };
  }

  private recvWindowFor(recvLane: LaneClass): number {
    if (recvLane !== 'bulk') return this.initialStreamWindow;
    const safeBulkCap = Math.max(this.initialStreamWindow, Math.floor(this.maxStreamRecvBytes / 2));
    return Math.max(this.initialStreamWindow, Math.min(this.bulkStreamWindow, safeBulkCap));
  }

  /** Opens a new outbound stream with fixed direction lanes for kind. */
  openStream(opts: OpenStreamOptions = {}): MuxStream {
    if (this._closed) throw new Error('multiplexer closed');
    if (this.streams.size >= this.maxConcurrentStreams) {
      throw new Error(`max concurrent streams (${this.maxConcurrentStreams}) reached`);
    }
    const kind = opts.kind ?? 'request';
    const lanes = opts.lanes ?? lanesForKind(kind);
    const payload = opts.payload ?? EMPTY;
    if (payload.byteLength > this.maxMessageBytes) {
      throw new FrameCodecError('message_too_large', `open payload ${payload.byteLength} exceeds ${this.maxMessageBytes}`);
    }
    const id = this.nextStreamId;
    if (id > 0xfffffffe) throw new Error('stream ID space exhausted');
    this.nextStreamId += 2;

    const recvWindow = this.recvWindowFor(lanes.resp);
    const stream = new MuxStreamImpl(this, id, kind, lanes.init, lanes.resp, payload, this.initialStreamWindow, recvWindow, false);
    this.streams.set(id, stream);
    stream.enqueueOpen(encodeOpenAux(kind, lanes), payload, opts.fin ?? false);
    return stream;
  }

  /** Sends a session-level control message (streamId=0) on the control lane. */
  sendSessionMessage(msg: Uint8Array): void {
    if (this._closed) throw new Error('multiplexer closed');
    const frames = fragmentMessage(FrameType.SESSION_MSG, 0, 0, msg, this.maxPayload, false, this.maxMessageBytes);
    for (const f of frames) this._sendControlFrame(f);
  }

  /** Sends a PING on the control lane and resolves with RTT in milliseconds. */
  ping(payload: Uint8Array = EMPTY, timeoutMs = 10_000): Promise<number> {
    if (this._closed) return Promise.reject(new Error('multiplexer closed'));
    if (payload.byteLength > 64) return Promise.reject(new RangeError('ping payload exceeds 64 bytes'));
    const seq = this.nextPingId++;
    if (this.nextPingId > 0xffffffff) this.nextPingId = 1;
    return new Promise<number>((resolve, reject) => {
      const sentAt = performance.now();
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pendingPings.delete(seq);
          reject(new Error(`ping ${seq} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      }
      this.pendingPings.set(seq, { sentAt, resolve, reject, timer });
      this._sendControlFrame(encodeFrame(FrameType.PING, 0, 0, seq, payload));
    });
  }

  /** Sends GOAWAY on control and closes the multiplexer and underlying
   * transport: at once, or graceMs later so that the frame leaves before a
   * transport that drops what it still holds on close (a WebRTC
   * DataChannel) ends; the peer closes when the frame arrives. */
  goaway(code = 0, reason = 'goaway', graceMs = 0): void {
    if (this._closed) return;
    this._sendControlFrame(encodeFrame(FrameType.GOAWAY, 0, 0, this.lastAcceptedPeerStreamId, encodeGoawayPayload(code, reason)));
    if (graceMs <= 0) {
      this.close(reason);
      return;
    }
    const timer = setTimeout(() => this.close(reason), graceMs);
    (timer as { unref?: () => void }).unref?.();
  }

  /** Closes the multiplexer and underlying transport immediately. */
  close(reason = 'closed'): void {
    if (this._closed) return;
    this._closed = true;
    this.closeReason = reason;

    const active = [...this.streams.values()];
    this.streams.clear();
    for (const s of active) s._terminate(CancelCode.CANCELLED, reason);

    for (const p of this.openingStreams.values()) this._addReassemblyBytes(-p.bytes);
    this.openingStreams.clear();
    this.preOpenCancels.clear();
    if (this.sessionMsgBytes > 0) {
      this._addReassemblyBytes(-this.sessionMsgBytes);
      this.sessionMsgChunks = [];
      this.sessionMsgBytes = 0;
    }

    this.controlFrames.length = 0;
    for (const lane of LANE_CLASSES) this.readyStreams[lane].length = 0;

    const pingErr = new Error(`multiplexer closed: ${reason}`);
    for (const p of this.pendingPings.values()) {
      if (p.timer !== undefined) clearTimeout(p.timer);
      p.reject(pingErr);
    }
    this.pendingPings.clear();

    this.transport.close(reason);
    this.onCloseCb?.(reason);
  }

  // ---- Internal helpers used by MuxStreamImpl

  _wouldOverflowReassembly(addBytes: number): boolean {
    return this.sessionReassemblyBytes + addBytes > this.maxSessionReassemblyBytes;
  }

  _wouldOverflowSessionRecv(addBytes: number): boolean {
    return this.sessionRecvBytes + this.sessionReassemblyBytes + addBytes > this.maxSessionRecvBytes;
  }

  _addReassemblyBytes(delta: number): void {
    this.sessionReassemblyBytes = Math.max(0, this.sessionReassemblyBytes + delta);
  }

  _addRecvBytes(delta: number): void {
    this.sessionRecvBytes = Math.max(0, this.sessionRecvBytes + delta);
  }

  _sendControlFrame(frame: Uint8Array): void {
    if (this._closed) return;
    this.controlFrames.push(frame);
    this.flush('control');
  }

  _enqueueReadyStream(stream: MuxStreamImpl): void {
    if (this._closed) return;
    if (!stream.isInReadyQueue && stream.hasSendableFrame()) {
      stream.setInReadyQueue(true);
      this.readyStreams[stream.sendLane].push(stream);
    }
    this.flush(stream.sendLane);
  }

  _cancelStream(stream: MuxStreamImpl, code: CancelCodeValue, reason: string, sendFrame: boolean): void {
    this.streams.delete(stream.id);
    if (sendFrame && !this._closed) {
      this._sendControlFrame(encodeFrame(FrameType.CANCEL, 0, stream.id, code, encodeCancelReason(reason)));
    }
    stream._terminate(code, reason);
  }

  _retireStream(id: number): void {
    this.streams.delete(id);
  }

  // ---- Transport wiring

  private attachTransport(): void {
    this.transport.onClose((reason) => {
      if (!this._closed) this.close(reason || this.closeReason || 'transport closed');
    });

    if (isSinglePipe(this.transport)) {
      this.transport.lanes.control.onMessage((msg) => this.handleIncomingFrame('control', msg, true));
      this.transport.lanes.control.onDrain(() => {
        this.pipePaused = false;
        this.lanePaused.control = false;
        this.lanePaused.events = false;
        this.lanePaused.bulk = false;
        this.flush('control');
      });
      return;
    }

    for (const lane of LANE_CLASSES) {
      this.transport.lanes[lane].onMessage((msg) => this.handleIncomingFrame(lane, msg, false));
      this.transport.lanes[lane].onDrain(() => {
        if (this.singlePipe) {
          this.pipePaused = false;
          this.flush('control');
        } else {
          this.lanePaused[lane] = false;
          this.flush(lane);
        }
      });
    }
  }

  // ---- Scheduling & flushing

  private flush(hintLane: LaneClass): void {
    if (this._closed) return;
    if (this.singlePipe) {
      this.flushSinglePipe();
    } else {
      this.flushMultiLane(hintLane);
    }
  }

  private popFromLaneQueue(lane: LaneClass): Uint8Array | null {
    const q = this.readyStreams[lane];
    let scanned = 0;
    const total = q.length;
    while (scanned < total && q.length > 0) {
      const stream = q.shift()!;
      scanned++;
      if (stream.closed || !stream.hasSendableFrame()) {
        stream.setInReadyQueue(false);
        continue;
      }
      const frame = stream.popNextFrame(this.maxPayload);
      if (stream.hasSendableFrame()) {
        // Round-robin: rotate stream to back of its priority queue.
        q.push(stream);
      } else {
        stream.setInReadyQueue(false);
      }
      if (frame) return frame;
    }
    return null;
  }

  private flushSinglePipe(): void {
    if (this.flushing || this._closed || this.pipePaused) return;
    this.flushing = true;
    let bulkSent = 0;
    try {
      while (!this._closed && !this.pipePaused) {
        // Strict priority: control frames > control streams > events streams > bulk streams.
        let sendLane: LaneClass;
        let frame: Uint8Array | null = null;

        if (this.controlFrames.length > 0) {
          sendLane = 'control';
          frame = this.controlFrames.shift()!;
        } else if ((frame = this.popFromLaneQueue('control')) !== null) {
          sendLane = 'control';
        } else if ((frame = this.popFromLaneQueue('events')) !== null) {
          sendLane = 'events';
        } else if (this.readyStreams.bulk.length > 0) {
          if (bulkSent >= this.singlePipeBulkBurst) {
            this.scheduleBulkContinuation();
            break;
          }
          frame = this.popFromLaneQueue('bulk');
          if (frame === null) break;
          sendLane = 'bulk';
          bulkSent++;
        } else {
          break;
        }

        this.framesSent[sendLane]++;
        const ok = this.transport.lanes[sendLane].send(frame);
        if (!ok) {
          this.pipePaused = true;
          break;
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private scheduleBulkContinuation(): void {
    if (this.bulkYieldScheduled || this._closed) return;
    this.bulkYieldScheduled = true;
    const run = () => {
      this.bulkYieldScheduled = false;
      if (!this._closed && !this.pipePaused) this.flushSinglePipe();
    };
    // setImmediate where the runtime has it (Node, Bun); the browser (the
    // mobile PWA) has none and continues in a microtask.
    const immediate = (globalThis as { setImmediate?: (fn: () => void) => unknown }).setImmediate;
    if (typeof immediate === 'function') {
      const h = immediate(run);
      (h as { unref?: () => void }).unref?.();
    } else {
      queueMicrotask(run);
    }
  }

  private flushMultiLane(lane: LaneClass): void {
    if (this._closed || this.lanePaused[lane]) return;
    while (!this._closed && !this.lanePaused[lane]) {
      let frame: Uint8Array | null = null;
      if (lane === 'control' && this.controlFrames.length > 0) {
        frame = this.controlFrames.shift()!;
      } else {
        frame = this.popFromLaneQueue(lane);
      }
      if (!frame) break;
      this.framesSent[lane]++;
      const ok = this.transport.lanes[lane].send(frame);
      if (!ok) {
        this.lanePaused[lane] = true;
        break;
      }
    }
  }

  // ---- Incoming frame dispatch

  private hasSeenPeerId(id: number): boolean {
    return id <= this.peerConfirmedWatermark || this.peerSeenAboveWatermark.has(id);
  }

  private markPeerIdSeen(id: number): boolean {
    if (id <= this.peerConfirmedWatermark) return true;
    this.peerSeenAboveWatermark.add(id);
    while (this.peerSeenAboveWatermark.has(this.peerConfirmedWatermark + 2)) {
      this.peerSeenAboveWatermark.delete(this.peerConfirmedWatermark + 2);
      this.peerConfirmedWatermark += 2;
    }
    return this.peerSeenAboveWatermark.size <= DEFAULT_MAX_OUT_OF_ORDER_IDS;
  }

  private recordPreOpenCancel(streamId: number): void {
    if (this.preOpenCancels.has(streamId)) return;
    if (this.maxPreOpenCancels <= 0) return;
    while (this.preOpenCancels.size >= this.maxPreOpenCancels) {
      const oldest = this.preOpenCancels.values().next().value;
      if (oldest === undefined) break;
      this.preOpenCancels.delete(oldest);
    }
    this.preOpenCancels.add(streamId);
  }

  private handleIncomingFrame(arrivedLane: LaneClass, raw: Uint8Array, sharedUnderlyingPipe: boolean): void {
    if (this._closed) return;
    this.framesRecv[arrivedLane]++;
    let frame: DecodedFrame;
    try {
      frame = decodeFrame(raw);
    } catch (e) {
      this.close(e instanceof Error ? e.message : 'malformed frame');
      return;
    }

    switch (frame.type) {
      case FrameType.OPEN:
        this.handleOpen(frame, arrivedLane, sharedUnderlyingPipe);
        return;
      case FrameType.DATA:
        this.handleData(frame, arrivedLane, sharedUnderlyingPipe);
        return;
      case FrameType.CANCEL:
        if (!sharedUnderlyingPipe && arrivedLane !== 'control') {
          this.close('CANCEL received on non-control lane');
          return;
        }
        this.handleCancel(frame);
        return;
      case FrameType.CREDIT:
        if (!sharedUnderlyingPipe && arrivedLane !== 'control') {
          this.close('CREDIT received on non-control lane');
          return;
        }
        this.handleCredit(frame);
        return;
      case FrameType.PING:
        if (!sharedUnderlyingPipe && arrivedLane !== 'control') {
          this.close('PING received on non-control lane');
          return;
        }
        this.handlePing(frame);
        return;
      case FrameType.GOAWAY: {
        const g = decodeGoawayPayload(frame.payload);
        this.close(g ? `goaway(${g.code}): ${g.reason}` : 'goaway');
        return;
      }
      case FrameType.SESSION_MSG:
        if (!sharedUnderlyingPipe && arrivedLane !== 'control') {
          this.close('SESSION_MSG received on non-control lane');
          return;
        }
        this.handleSessionMsg(frame);
        return;
    }
  }

  private handleOpen(frame: DecodedFrame, arrivedLane: LaneClass, sharedUnderlyingPipe: boolean): void {
    const id = frame.streamId;
    if ((id & 1) !== this.peerParity) {
      this.close(`invalid peer streamId parity: ${id}`);
      return;
    }
    const openMeta = decodeOpenAux(frame.aux);
    if (!openMeta) {
      this._sendControlFrame(encodeFrame(FrameType.CANCEL, 0, id, CancelCode.PROTOCOL_ERROR, encodeCancelReason('invalid open aux')));
      return;
    }
    if (!sharedUnderlyingPipe && openMeta.lanes.init !== arrivedLane) {
      this._sendControlFrame(encodeFrame(FrameType.CANCEL, 0, id, CancelCode.PROTOCOL_ERROR, encodeCancelReason('open lane mismatch')));
      return;
    }

    const more = (frame.flags & FrameFlag.MORE) !== 0;
    const fin = (frame.flags & FrameFlag.FIN) !== 0;

    // Pre-open cancel table hit: reject this OPEN without creating a stream.
    if (this.preOpenCancels.has(id)) {
      if (!more) this.preOpenCancels.delete(id);
      this.markPeerIdSeen(id);
      return;
    }

    // Continuation of a fragmented OPEN?
    const pending = this.openingStreams.get(id);
    if (pending) {
      const addLen = frame.payload.byteLength;
      if (pending.bytes + addLen > this.maxMessageBytes) {
        this.openingStreams.delete(id);
        this._addReassemblyBytes(-pending.bytes);
        this.markPeerIdSeen(id);
        this._sendControlFrame(
          encodeFrame(FrameType.CANCEL, 0, id, CancelCode.MESSAGE_TOO_LARGE, encodeCancelReason('open payload too large')),
        );
        return;
      }
      if (
        this._wouldOverflowReassembly(addLen) ||
        pending.bytes + addLen > this.maxStreamRecvBytes ||
        this._wouldOverflowSessionRecv(addLen)
      ) {
        this.openingStreams.delete(id);
        this._addReassemblyBytes(-pending.bytes);
        this.markPeerIdSeen(id);
        this._sendControlFrame(encodeFrame(FrameType.CANCEL, 0, id, CancelCode.OVERFLOW, encodeCancelReason('open reassembly overflow')));
        return;
      }
      if (addLen > 0) {
        pending.chunks.push(frame.payload.slice());
        pending.bytes += addLen;
        this._addReassemblyBytes(addLen);
      }
      if (more) return;
      this.openingStreams.delete(id);
      const openPayload = concatChunks(pending.chunks, pending.bytes);
      this._addReassemblyBytes(-pending.bytes);
      this.finishAcceptStream(id, pending.kind, pending.lanes, openPayload, fin);
      return;
    }

    // Never allow stream ID reuse within a session.
    if (this.streams.has(id) || this.hasSeenPeerId(id)) {
      return;
    }

    if (this.streams.size + this.openingStreams.size >= this.maxConcurrentStreams) {
      this.markPeerIdSeen(id);
      this._sendControlFrame(encodeFrame(FrameType.CANCEL, 0, id, CancelCode.REFUSED, encodeCancelReason('max streams reached')));
      return;
    }

    if (more) {
      const addLen = frame.payload.byteLength;
      if (addLen > this.maxMessageBytes) {
        this.markPeerIdSeen(id);
        this._sendControlFrame(
          encodeFrame(FrameType.CANCEL, 0, id, CancelCode.MESSAGE_TOO_LARGE, encodeCancelReason('open payload too large')),
        );
        return;
      }
      if (this._wouldOverflowReassembly(addLen) || addLen > this.maxStreamRecvBytes || this._wouldOverflowSessionRecv(addLen)) {
        this.markPeerIdSeen(id);
        this._sendControlFrame(encodeFrame(FrameType.CANCEL, 0, id, CancelCode.OVERFLOW, encodeCancelReason('open reassembly overflow')));
        return;
      }
      this._addReassemblyBytes(addLen);
      this.openingStreams.set(id, {
        streamId: id,
        kind: openMeta.kind,
        lanes: openMeta.lanes,
        chunks: addLen > 0 ? [frame.payload.slice()] : [],
        bytes: addLen,
      });
      return;
    }

    this.finishAcceptStream(id, openMeta.kind, openMeta.lanes, frame.payload.slice(), fin);
  }

  private finishAcceptStream(id: number, kind: StreamKind, lanes: StreamLanes, openPayload: Uint8Array, fin: boolean): void {
    if (!this.markPeerIdSeen(id)) {
      this.close('too many out-of-order stream IDs');
      return;
    }
    if (id > this.lastAcceptedPeerStreamId) this.lastAcceptedPeerStreamId = id;
    // Responder sends on lanes.resp and receives on lanes.init.
    const recvWindow = this.recvWindowFor(lanes.init);
    const stream = new MuxStreamImpl(this, id, kind, lanes.resp, lanes.init, openPayload, this.initialStreamWindow, recvWindow, fin);
    this.streams.set(id, stream);
    if (!fin && recvWindow > this.initialStreamWindow) {
      stream.advertiseExpandedWindow();
    }
    this.onStreamCb?.(stream);
  }

  private handleData(frame: DecodedFrame, arrivedLane: LaneClass, sharedUnderlyingPipe: boolean): void {
    const stream = this.streams.get(frame.streamId);
    if (!stream) {
      // Drop frames arriving after cancel or for unknown/retired streams.
      return;
    }
    if (!sharedUnderlyingPipe && arrivedLane !== stream.recvLane) {
      this._cancelStream(stream, CancelCode.PROTOCOL_ERROR, 'data arrived on wrong lane', true);
      return;
    }
    stream.handleData(frame);
  }

  private handleCancel(frame: DecodedFrame): void {
    const id = frame.streamId;
    const code = (frame.aux & 0xff) as CancelCodeValue;
    const reason = decodeCancelReason(frame.payload);

    const active = this.streams.get(id);
    if (active) {
      this._cancelStream(active, code, reason, false);
      return;
    }

    const opening = this.openingStreams.get(id);
    if (opening) {
      this.openingStreams.delete(id);
      this._addReassemblyBytes(-opening.bytes);
      this.markPeerIdSeen(id);
      return;
    }

    // Cancel arrived before OPEN (cross-lane reordering): record in bounded table.
    if ((id & 1) === this.peerParity && !this.hasSeenPeerId(id)) {
      this.recordPreOpenCancel(id);
    }
  }

  private handleCredit(frame: DecodedFrame): void {
    const stream = this.streams.get(frame.streamId);
    if (!stream) return;
    const cumulative = decodeCreditPayload(frame.payload);
    if (cumulative === null) {
      this._cancelStream(stream, CancelCode.PROTOCOL_ERROR, 'malformed credit frame', true);
      return;
    }
    if (stream.applyPeerCredit(cumulative)) {
      this._enqueueReadyStream(stream);
    }
  }

  private handlePing(frame: DecodedFrame): void {
    const isPong = (frame.flags & FrameFlag.PONG) !== 0;
    if (!isPong) {
      if (frame.payload.byteLength > 64) {
        this.close('oversized ping payload');
        return;
      }
      this._sendControlFrame(encodeFrame(FrameType.PING, FrameFlag.PONG, 0, frame.aux, frame.payload));
      return;
    }
    const pending = this.pendingPings.get(frame.aux);
    if (!pending) return;
    this.pendingPings.delete(frame.aux);
    if (pending.timer !== undefined) clearTimeout(pending.timer);
    pending.resolve(Math.max(0, performance.now() - pending.sentAt));
  }

  private handleSessionMsg(frame: DecodedFrame): void {
    const more = (frame.flags & FrameFlag.MORE) !== 0;
    const len = frame.payload.byteLength;
    const nextTotal = this.sessionMsgBytes + len;
    if (nextTotal > this.maxMessageBytes) {
      this.close('session message exceeds maxMessageBytes');
      return;
    }
    if (more) {
      if (this._wouldOverflowReassembly(len)) {
        this.close('session message reassembly overflow');
        return;
      }
      if (len > 0) {
        this.sessionMsgChunks.push(frame.payload.slice());
        this.sessionMsgBytes += len;
        this._addReassemblyBytes(len);
      }
      return;
    }
    let msg: Uint8Array;
    if (this.sessionMsgChunks.length > 0) {
      if (len > 0) this.sessionMsgChunks.push(frame.payload);
      msg = concatChunks(this.sessionMsgChunks, nextTotal);
      this._addReassemblyBytes(-this.sessionMsgBytes);
      this.sessionMsgChunks = [];
      this.sessionMsgBytes = 0;
    } else {
      msg = frame.payload.slice();
    }
    this.onSessionMessageCb?.(msg);
  }
}
