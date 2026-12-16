// L0 Transport interface for hublink (PLAN.md §6.2).
//
// Upper layers (L1 multiplexer, L2 Noise IK session) depend ONLY on the types
// and pure helpers defined in this module — never on concrete transports.

export type LaneClass = 'control' | 'events' | 'bulk';

export const LANE_CLASSES: readonly LaneClass[] = ['control', 'events', 'bulk'] as const;

export const LANE_ID: Readonly<Record<LaneClass, number>> = {
  control: 0,
  events: 1,
  bulk: 2,
};

/** Optional 4th lane ID for unordered, non-retransmitting GUI video frames over WebRTC. */
export const MEDIA_LANE_ID = 3;

export type AllLaneClass = LaneClass | 'media';

export const ALL_LANE_ID: Readonly<Record<AllLaneClass, number>> = {
  control: 0,
  events: 1,
  bulk: 2,
  media: 3,
};

export function laneFromId(id: number): LaneClass | undefined {
  switch (id) {
    case 0:
      return 'control';
    case 1:
      return 'events';
    case 2:
      return 'bulk';
    default:
      return undefined;
  }
}

export function allLaneFromId(id: number): AllLaneClass | undefined {
  if (id === MEDIA_LANE_ID) return 'media';
  return laneFromId(id);
}

export interface Lane {
  /** Enqueues a single message on this lane. Returns false when the lane
   * exceeds its high-water mark; the caller should pause sending on this lane
   * until onDrain fires. */
  send(msg: Uint8Array): boolean;
  /** Registers a callback invoked when the lane drains after backpressure. */
  onDrain(fn: () => void): void;
  /** Sets the active receiver for messages arriving on this lane, replacing
   * any previous receiver (used when L2 transitions from handshake to data). */
  onMessage(fn: (msg: Uint8Array) => void): void;
}

export type TransportKind = 'stdio' | 'socket' | 'ssh' | 'memory' | 'rtc' | 'wss' | (string & {});

export interface Transport {
  /** On single-pipe transports (stdio, socket, ssh, wss), all three keys return
   * the same Lane instance. On multi-lane transports (memory, rtc), each key is
   * an independent ordered reliable Lane. */
  readonly lanes: Record<LaneClass, Lane>;
  /** Optional unordered, non-retransmitting Lane (`ordered: false, maxRetransmits: 0`)
   * carrying GUI window video frames on WebRTC transports. */
  readonly media?: Lane;
  /** Maximum size of a single transport message in bytes; at least 65536 (64 KiB). */
  readonly maxMessage: number;
  readonly kind: TransportKind;
  close(reason?: string): void;
  onClose(fn: (reason: string) => void): void;
}

/** Minimum Transport.maxMessage required by hublink (64 KiB). */
export const MIN_MAX_MESSAGE = 65536;

/** True when all three lanes share a single underlying pipe. */
export function isSinglePipe(transport: Transport): boolean {
  return transport.lanes.control === transport.lanes.events && transport.lanes.events === transport.lanes.bulk;
}

export const DEFAULT_PENDING_BYTES = 4 << 20;
// Payload byte limits alone cannot bound a queue of empty messages.
export const MAX_PENDING_MESSAGES = 4096;

type Receive = (message: Uint8Array) => void;
type Pending = { message: Uint8Array; next?: Pending };

/** One ordered lane. An empty message still costs a queue entry. Replacing
 * the receiver during a callback affects the next message, including one
 * already queued. Only unreliable media may discard earlier messages. */
export class LaneReceiver {
  private readonly overflow: (() => void) | 'drop-oldest';
  private readonly limit: number;
  private receiver?: Receive | null; // waiting, attached, or closed (null)
  private delivering = false;
  private first?: Pending;
  private last?: Pending;
  private bytes = 0;
  private count = 0;

  constructor(overflow: (() => void) | 'drop-oldest', limit = DEFAULT_PENDING_BYTES) {
    this.overflow = overflow;
    this.limit = limit;
  }

  close(): void {
    this.receiver = null;
    this.first = this.last = undefined;
    this.bytes = this.count = 0;
  }

  readonly onMessage = (fn: Receive): void => {
    if (this.receiver === null) return;
    this.receiver = fn;
    if (this.first && !this.delivering) this.deliver(this.take());
  };

  readonly push = (message: Uint8Array): void => {
    if (this.receiver === null) return;
    if (this.receiver && !this.delivering) return this.deliver(message);
    while (this.count >= MAX_PENDING_MESSAGES || this.bytes + message.byteLength > this.limit) {
      if (this.overflow !== 'drop-oldest') return this.overflow();
      if (!this.first) return;
      this.take();
    }
    // A slice of a socket read can otherwise retain the entire batch.
    const next = { message: message.byteLength === message.buffer.byteLength ? message : new Uint8Array(message) };
    if (this.last) this.last.next = next;
    else this.first = next;
    this.last = next;
    this.count++;
    this.bytes += message.byteLength;
  };

  private take(): Uint8Array {
    const { message, next } = this.first!;
    this.first = next;
    if (!next) this.last = undefined;
    this.count--;
    this.bytes -= message.byteLength;
    return message;
  }

  private deliver(message: Uint8Array): void {
    this.delivering = true;
    try {
      for (;;) {
        this.receiver!(message);
        if (!this.first) return;
        message = this.take();
      }
    } finally {
      this.delivering = false;
    }
  }
}

/** Read a control message, keeping the following messages in wire order
 * until the next receiver is installed and ready (including its reply).
 * A socket probe can keep the first message too, for one replay. */
export function firstControl<K extends TransportKind>(
  source: Transport & { kind: K },
  options: {
    timeoutMs: number;
    timeoutReason: string;
    error(reason?: string): Error;
    peek?: boolean;
  },
): Promise<{
  message: Uint8Array;
  transport: Transport & { kind: K };
  resume(): void;
}> {
  const lane = source.lanes.control;
  const inbox = new LaneReceiver(() => source.close('pre_handler_overflow'));
  let state:
    | { kind: 'waiting'; reject(error: Error): void }
    | { kind: 'held'; next?: Receive }
    | { kind: 'active' }
    | { kind: 'closed'; reason?: string };
  const control: Lane = {
    send: (msg) => lane.send(msg),
    onDrain: (fn) => lane.onDrain(fn),
    onMessage(fn) {
      if (state.kind === 'active') inbox.onMessage(fn);
      else if (state.kind === 'held') state.next = fn;
    },
  };
  const transport = {
    kind: source.kind,
    get maxMessage() {
      return source.maxMessage;
    },
    lanes: isSinglePipe(source) ? { control, bulk: control, events: control } : { ...source.lanes, control },
    media: source.media,
    close: (reason?: string) => source.close(reason),
    onClose: (fn: (reason: string) => void) => source.onClose(fn),
  };
  const resume = () => {
    if (state.kind === 'closed') throw options.error(state.reason);
    if (state.kind !== 'held') return;
    const { next } = state;
    state = { kind: 'active' };
    if (next) inbox.onMessage(next);
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = (reason?: string) => {
    if (state.kind === 'closed') return;
    clearTimeout(timer);
    inbox.close();
    if (state.kind === 'waiting') state.reject(options.error(reason));
    state = { kind: 'closed', reason };
  };
  return new Promise((resolve, reject) => {
    state = { kind: 'waiting', reject };
    if (options.timeoutMs > 0) {
      timer = setTimeout(() => {
        end();
        source.close(options.timeoutReason);
      }, options.timeoutMs);
      (timer as { unref?: () => void }).unref?.();
    }
    source.onClose(end);
    lane.onMessage((message) => {
      if (state.kind !== 'waiting') return;
      clearTimeout(timer);
      state = { kind: 'held' };
      if (options.peek) inbox.push(message);
      lane.onMessage(inbox.push);
      resolve({ message, transport, resume });
    });
  });
}
