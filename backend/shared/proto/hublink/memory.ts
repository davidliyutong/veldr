// L0 in-memory test transport faithfully simulating WebRTC DataChannels:
//   - Message-oriented with maxMessage (default 64 KiB, >= 65536).
//   - 3 independent ordered lanes (`control`, `events`, `bulk`) with
//     configurable out-of-order delivery across lanes (either manual
//     deterministic stepping or per-lane async delays).
//   - `bufferedAmount`-based backpressure with high/low watermarks & onDrain.
//   - Optional `singlePipe` mode for testing the L1 single-pipe scheduler.
import { LANE_CLASSES, MIN_MAX_MESSAGE, type Lane, type LaneClass, type Transport } from './transport';

export type MemorySide = 'client' | 'server';

export interface MemoryTransportOptions {
  /** Maximum message size in bytes (at least 65536). Default: 65536. */
  maxMessage?: number;
  /** Per-lane bufferedAmount high-water mark (send() returns false at/above). Default: 256 KiB. */
  highWaterMark?: number;
  /** Per-lane bufferedAmount low-water mark (onDrain fires at/below). Default: 64 KiB. */
  lowWaterMark?: number;
  /** When true, messages stay queued until link.deliverNext() / link.flush*() is called. */
  manualDelivery?: boolean;
  /** Optional per-lane delivery delay in ms (for async out-of-order simulation). */
  laneDelayMs?: Partial<Record<LaneClass, number>>;
  /** When true, all 3 lanes alias one shared Lane (simulating single-pipe transport). */
  singlePipe?: boolean;
}

export interface MemorySentRecord {
  readonly from: MemorySide;
  readonly lane: LaneClass;
  readonly bytes: number;
}

export type MemoryInterceptor = (from: MemorySide, lane: LaneClass, msg: Uint8Array) => Uint8Array | null;

export interface MemoryLinkController {
  /** Total messages currently queued (or filtered by side / lane). */
  pendingCount(from?: MemorySide, lane?: LaneClass): number;
  /** Delivers the oldest queued message on (from, lane) to the peer. */
  deliverNext(from: MemorySide, lane: LaneClass): boolean;
  /** Delivers all queued messages currently pending on (from, lane). */
  flushLane(from: MemorySide, lane: LaneClass): number;
  /** Delivers queued messages across all lanes and both sides until quiescent. */
  flushAll(maxSteps?: number): number;
  /** Current bufferedAmount (in-flight bytes) on (from, lane). */
  bufferedAmount(from: MemorySide, lane: LaneClass): number;
  /** Pauses automatic delivery on (from, lane). */
  pause(from: MemorySide, lane: LaneClass): void;
  /** Resumes automatic delivery on (from, lane). */
  resume(from: MemorySide, lane: LaneClass): void;
  /** Installs or clears an interceptor invoked before a message is delivered.
   * Return null to drop the message or a modified Uint8Array to tamper with it. */
  intercept(fn: MemoryInterceptor | null): void;
  /** Recorded telemetry of all messages sent across the pair. */
  readonly sent: readonly MemorySentRecord[];
}

export interface MemoryTransportPair {
  readonly client: Transport;
  readonly server: Transport;
  readonly link: MemoryLinkController;
}

interface LaneState {
  readonly queue: Uint8Array[];
  buffered: number;
  needsDrain: boolean;
  paused: boolean;
  scheduled: boolean;
  messageHandler?: (msg: Uint8Array) => void;
  readonly preHandler: Uint8Array[];
  readonly drainListeners: Set<() => void>;
}

function makeLaneState(): LaneState {
  return {
    queue: [],
    buffered: 0,
    needsDrain: false,
    paused: false,
    scheduled: false,
    preHandler: [],
    drainListeners: new Set(),
  };
}

export function createMemoryTransportPair(opts: MemoryTransportOptions = {}): MemoryTransportPair {
  const maxMessage = opts.maxMessage ?? MIN_MAX_MESSAGE;
  if (!Number.isInteger(maxMessage) || maxMessage < MIN_MAX_MESSAGE) {
    throw new RangeError(`maxMessage must be an integer >= ${MIN_MAX_MESSAGE}, got ${maxMessage}`);
  }
  const highWaterMark = opts.highWaterMark ?? 256 * 1024;
  const lowWaterMark = Math.min(opts.lowWaterMark ?? 64 * 1024, highWaterMark);
  const manual = opts.manualDelivery ?? false;
  const singlePipe = opts.singlePipe ?? false;
  const laneDelayMs = opts.laneDelayMs ?? {};

  let closed = false;
  let closeReason = '';
  let interceptor: MemoryInterceptor | null = null;
  const sent: MemorySentRecord[] = [];

  const closeListeners: Record<MemorySide, Set<(reason: string) => void>> = {
    client: new Set(),
    server: new Set(),
  };

  // In singlePipe mode, all three lane keys share the 'control' state on each side.
  const states: Record<MemorySide, Record<LaneClass, LaneState>> = {
    client: singlePipe
      ? (() => {
          const shared = makeLaneState();
          return { control: shared, events: shared, bulk: shared };
        })()
      : { control: makeLaneState(), events: makeLaneState(), bulk: makeLaneState() },
    server: singlePipe
      ? (() => {
          const shared = makeLaneState();
          return { control: shared, events: shared, bulk: shared };
        })()
      : { control: makeLaneState(), events: makeLaneState(), bulk: makeLaneState() },
  };

  const otherSide = (side: MemorySide): MemorySide => (side === 'client' ? 'server' : 'client');

  const closeBoth = (reason: string) => {
    if (closed) return;
    closed = true;
    closeReason = reason;
    for (const side of ['client', 'server'] as const) {
      const seen = new Set<LaneState>();
      for (const lane of LANE_CLASSES) {
        const st = states[side][lane];
        if (seen.has(st)) continue;
        seen.add(st);
        st.queue.length = 0;
        st.preHandler.length = 0;
        st.buffered = 0;
        st.drainListeners.clear();
      }
    }
    for (const side of ['client', 'server'] as const) {
      const listeners = [...closeListeners[side]];
      closeListeners[side].clear();
      for (const fn of listeners) fn(reason);
    }
  };

  const deliverOne = (from: MemorySide, lane: LaneClass): boolean => {
    if (closed) return false;
    const sender = states[from][lane];
    if (sender.queue.length === 0) return false;
    const raw = sender.queue.shift()!;
    sender.buffered = Math.max(0, sender.buffered - raw.byteLength);

    if (sender.needsDrain && sender.buffered <= lowWaterMark) {
      sender.needsDrain = false;
      for (const fn of [...sender.drainListeners]) {
        if (closed) break;
        fn();
      }
    }

    let msg: Uint8Array | null = raw;
    if (interceptor) {
      msg = interceptor(from, lane, raw);
    }
    if (msg === null || closed) return true;

    const receiver = states[otherSide(from)][lane];
    if (receiver.messageHandler) {
      receiver.messageHandler(msg);
    } else {
      receiver.preHandler.push(msg);
    }
    return true;
  };

  const scheduleAuto = (from: MemorySide, lane: LaneClass) => {
    if (manual || closed) return;
    const st = states[from][lane];
    if (st.paused || st.scheduled || st.queue.length === 0) return;
    st.scheduled = true;
    const delay = laneDelayMs[lane];
    const run = () => {
      st.scheduled = false;
      if (closed || st.paused) return;
      deliverOne(from, lane);
      if (!closed && !st.paused && st.queue.length > 0) scheduleAuto(from, lane);
    };
    if (delay !== undefined && delay > 0) {
      const t = setTimeout(run, delay);
      (t as { unref?: () => void }).unref?.();
    } else {
      queueMicrotask(run);
    }
  };

  const makeLane = (side: MemorySide, lane: LaneClass): Lane => {
    const st = states[side][lane];
    return {
      send(msg: Uint8Array): boolean {
        if (closed) return false;
        if (msg.byteLength > maxMessage) {
          throw new RangeError(`memory transport message ${msg.byteLength} exceeds maxMessage ${maxMessage}`);
        }
        const copy = msg.slice();
        sent.push({ from: side, lane: singlePipe ? 'control' : lane, bytes: copy.byteLength });
        st.queue.push(copy);
        st.buffered += copy.byteLength;
        scheduleAuto(side, lane);
        if (st.buffered >= highWaterMark) {
          st.needsDrain = true;
          return false;
        }
        return true;
      },
      onDrain(fn: () => void): void {
        if (closed) return;
        st.drainListeners.add(fn);
      },
      onMessage(fn: (msg: Uint8Array) => void): void {
        st.messageHandler = fn;
        if (closed) return;
        while (st.preHandler.length > 0 && !closed && st.messageHandler) {
          st.messageHandler(st.preHandler.shift()!);
        }
      },
    };
  };

  const makeTransport = (side: MemorySide): Transport => {
    let lanes: Record<LaneClass, Lane>;
    if (singlePipe) {
      const shared = makeLane(side, 'control');
      lanes = { control: shared, events: shared, bulk: shared };
    } else {
      lanes = {
        control: makeLane(side, 'control'),
        events: makeLane(side, 'events'),
        bulk: makeLane(side, 'bulk'),
      };
    }
    return {
      kind: 'memory',
      maxMessage,
      lanes,
      close(reason = 'closed') {
        closeBoth(reason);
      },
      onClose(fn: (reason: string) => void) {
        if (closed) {
          queueMicrotask(() => fn(closeReason));
          return;
        }
        closeListeners[side].add(fn);
      },
    };
  };

  const link: MemoryLinkController = {
    pendingCount(from?: MemorySide, lane?: LaneClass): number {
      const sides: readonly MemorySide[] = from ? [from] : ['client', 'server'];
      const lanes: readonly LaneClass[] = lane ? [lane] : singlePipe ? ['control'] : LANE_CLASSES;
      let count = 0;
      for (const s of sides) {
        for (const l of lanes) count += states[s][l].queue.length;
      }
      return count;
    },
    deliverNext(from: MemorySide, lane: LaneClass): boolean {
      return deliverOne(from, lane);
    },
    flushLane(from: MemorySide, lane: LaneClass): number {
      let n = 0;
      while (deliverOne(from, lane)) n++;
      return n;
    },
    flushAll(maxSteps = 100_000): number {
      let total = 0;
      const lanes: readonly LaneClass[] = singlePipe ? ['control'] : LANE_CLASSES;
      while (total < maxSteps) {
        let progressed = false;
        for (const s of ['client', 'server'] as const) {
          for (const l of lanes) {
            if (!states[s][l].paused && deliverOne(s, l)) {
              total++;
              progressed = true;
            }
          }
        }
        if (!progressed) break;
      }
      return total;
    },
    bufferedAmount(from: MemorySide, lane: LaneClass): number {
      return states[from][lane].buffered;
    },
    pause(from: MemorySide, lane: LaneClass): void {
      states[from][lane].paused = true;
    },
    resume(from: MemorySide, lane: LaneClass): void {
      const st = states[from][lane];
      if (!st.paused) return;
      st.paused = false;
      scheduleAuto(from, lane);
    },
    intercept(fn: MemoryInterceptor | null): void {
      interceptor = fn;
    },
    sent,
  };

  return {
    client: makeTransport('client'),
    server: makeTransport('server'),
    link,
  };
}
