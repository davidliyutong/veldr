// L1 liveness of a hublink session: whether its peer still answers, told by
// the multiplexer's PING (a frame type of L1 since its first version, which
// every peer's multiplexer answers by itself, `./mux`).
//
// A link busy with other frames may hold a PONG back behind them, so a PING
// that times out while frames still arrive from the peer does not count:
// the peer is there. Every frame the peer sends is encrypted under the
// session's keys, so an answer also proves that the peer holds them (which
// a replayed first handshake message does not).
//
// Uses no Node API: the mobile PWA runs it in the browser.
import type { MuxLike } from './mux';

const EMPTY = new Uint8Array(0);

const framesFrom = (mux: Pick<MuxLike, 'stats'>): number => {
  const { control, events, bulk } = mux.stats().framesRecv;
  return control + events + bulk;
};

const unref = (t: ReturnType<typeof setTimeout>): void => {
  (t as { unref?: () => void }).unref?.();
};

/** Pings the peer once: true when it answered, or when frames came from it
 * while waiting; false when nothing came within timeoutMs or the
 * multiplexer closed. */
export async function probePeer(mux: Pick<MuxLike, 'closed' | 'stats' | 'ping'>, timeoutMs: number): Promise<boolean> {
  if (mux.closed) return false;
  const before = framesFrom(mux);
  try {
    await mux.ping(EMPTY, timeoutMs);
    return true;
  } catch {
    return !mux.closed && framesFrom(mux) !== before;
  }
}

export interface KeepAliveOptions {
  /** Time between the end of one probe and the next. */
  readonly intervalMs: number;
  /** How long each probe waits for its answer. */
  readonly timeoutMs: number;
  /** Probes in a row without an answer after which the peer is taken for gone. */
  readonly misses: number;
  /** Called once when the peer is taken for gone; the caller ends the session. */
  readonly onDead: () => void;
}

/** Probes the peer every intervalMs until stopped or the multiplexer
 * closes, calling onDead after `misses` probes in a row went unanswered.
 * Returns the function that stops it. */
export function keepAlive(mux: Pick<MuxLike, 'closed' | 'stats' | 'ping'>, opts: KeepAliveOptions): () => void {
  let stopped = false;
  let missed = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    if (stopped || mux.closed) return;
    timer = setTimeout(() => void probe(), opts.intervalMs);
    unref(timer);
  };
  const probe = async () => {
    timer = undefined;
    if (stopped || mux.closed) return;
    const alive = await probePeer(mux, opts.timeoutMs);
    if (stopped || mux.closed) return;
    missed = alive ? 0 : missed + 1;
    if (missed >= Math.max(1, opts.misses)) {
      stopped = true;
      opts.onDead();
      return;
    }
    schedule();
  };
  schedule();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
  };
}
