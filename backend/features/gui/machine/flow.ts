// What a window may have on its way to its viewers: frames until their
// bytes reach the window's budget, at most MAX_INFLIGHT. The budget is what
// the connection delivers (the highest rate acknowledgements showed lately)
// in the shortest round trip seen lately (frame captured to drawn in the
// fastest viewer, which acknowledges it) plus a queue of the shorter of that
// round trip and QUEUE_DELAY or a quarter of it, whichever is longer: up to
// twice the round trip's worth on fast links, whose round trips vary a lot
// relative to the shortest, and about a quarter more on slow ones, where
// the queue would add most of the delay.
//
// Both are windowed: the highest rate of the last RATE_WINDOW (one to two
// halves of it), the shortest round trip of the last RTT_WINDOW. A window
// without acknowledgements (the program idle) keeps what was measured
// before it, so a window that was still for a while starts again at the
// rate its link took; a rate measured while the window had less to send
// than its budget (app-limited, as BBR calls it) may raise the rate but
// does not stand for it. The budget keeps a queue, so round trips measured
// while the link is the limit are longer than the shortest: when the
// budget held frames back and no round trip near the shortest came for
// RTT_PROBE, the queue drains, a frame goes with nothing ahead of it and
// until it is drawn the budget is its floor (BBR's ProbeRTT: frames keep
// going meanwhile, a few at a time). Times are milliseconds.

/** Frames sent but not acknowledged per window, at most. */
export const MAX_INFLIGHT = 32;
/** Budgets: the queue they may build, at least (once measured), at most. */
export const QUEUE_DELAY = 30;
export const MIN_BUDGET = 64 << 10;
export const MAX_BUDGET = 8 << 20;
/** Before anything was measured the budget allows two tiles of pictures,
 * at most this: a whole window's first update goes in one round trip. */
export const START_BUDGET = 1 << 20;
/** The delivery rate is the highest of about this long, the shortest
 * round trip the shortest. */
export const RATE_WINDOW = 2000;
export const RTT_WINDOW = 10_000;
/** The round trip is measured again (the queue drained) when the budget
 * held frames back and no round trip near the shortest came for this
 * long. */
export const RTT_PROBE = 10_000;
/** Bytes per pixel of pictures until measured: JPEG of a rendered scene,
 * PNG of one (sent once a window settles). */
export const JPEG_BPP = 0.1;
export const PNG_BPP = 1;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const NO_RECT: Rect = { x: 0, y: 0, w: 0, h: 0 };

export const isEmpty = (r: Rect) => r.w <= 0 || r.h <= 0;

export function union(r: Rect, o: Rect): Rect {
  if (isEmpty(r)) return o;
  if (isEmpty(o)) return r;
  const x0 = Math.min(r.x, o.x);
  const y0 = Math.min(r.y, o.y);
  const x1 = Math.max(r.x + r.w, o.x + o.w);
  const y1 = Math.max(r.y + r.h, o.y + o.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** r limited to a w×h drawable. */
export function clip(r: Rect, w: number, h: number): Rect {
  const x0 = Math.max(r.x, 0);
  const y0 = Math.max(r.y, 0);
  const x1 = Math.min(r.x + r.w, w);
  const y1 = Math.min(r.y + r.h, h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** A captured rectangle is at most this a side: even a huge window costs
 * bounded memory per frame. */
export const TILE = 1024;

/** r in rectangles of at most TILE×TILE, row by row. */
export function tiles(r: Rect): Rect[] {
  const out: Rect[] = [];
  for (let y = r.y; y < r.y + r.h; y += TILE)
    for (let x = r.x; x < r.x + r.w; x += TILE) out.push({ x, y, w: Math.min(TILE, r.x + r.w - x), h: Math.min(TILE, r.y + r.h - y) });
  return out;
}

export interface SentFrame {
  seq: number;
  /** Captured. */
  at: number;
  bytes: number;
  /** When captured: Flow.delivered, the time it was reached and the
   * capture of the frame acknowledged then. The delivery rate is measured
   * from there, over the longer of the time the bytes took to be sent and
   * to be acknowledged, so acknowledgements arriving together (the
   * browser draws in order) do not make it look faster. */
  delivered: number;
  deliveredAt: number;
  firstSent: number;
  /** Sent with room to spare in the budget: its rate tells what the
   * window sent, not what the link takes. */
  appLimited?: boolean;
}

/** Whether sequence number a comes after b (32 bits, wrapping). */
export const after = (a: number, b: number) => ((a - b) | 0) > 0;

/** The highest (or lowest) of samples over one to two spans: a span
 * without samples keeps what the one before it measured. */
export class Windowed {
  private cur = 0;
  private prev = 0;
  private from = -Infinity;
  private readonly span: number;
  private readonly max: boolean;

  constructor(span: number, max: boolean) {
    this.span = span;
    this.max = max;
  }

  private best(a: number, b: number): number {
    if (!a) return b;
    if (!b) return a;
    return this.max ? Math.max(a, b) : Math.min(a, b);
  }

  /** The value (0: nothing measured). */
  get value(): number {
    return this.best(this.cur, this.prev);
  }

  add(v: number, now: number): void {
    if (now - this.from >= this.span) {
      if (this.cur) this.prev = this.cur;
      this.cur = 0;
      this.from = now;
    }
    this.cur = this.best(this.cur, v);
  }

  /** Starts from v (tests, and a flow that takes over a measurement). */
  static of(span: number, max: boolean, v: number, now: number): Windowed {
    const w = new Windowed(span, max);
    w.add(v, now);
    return w;
  }
}

export class Flow {
  inflight: SentFrame[] = [];
  /** Of inflight (estimates until encoded). */
  bytes = 0;
  /** Bytes acknowledged since watched. */
  delivered = 0;
  /** Of the last acknowledgement (0: none). */
  ackedAt = 0;
  /** Capture of the frame it acknowledged. */
  sentAt = 0;
  /** Round trips and delivery rates (bytes per second). */
  rtt = new Windowed(RTT_WINDOW / 2, false);
  rate = new Windowed(RATE_WINDOW / 2, true);
  /** When a round trip near the shortest came last, and when the budget
   * last held frames back. */
  lowRTTAt = 0;
  limitedAt = 0;
  /** Measuring the round trip again: the queue drains, then probeSeq (0
   * before) goes alone, and the budget is MIN_BUDGET until it is drawn. */
  probing = false;
  probeSeq = 0;
  /** Estimates for frames not encoded yet: bytes per pixel of JPEG and of
   * PNG pictures, bytes of the last video frame. */
  jpegBpp = 0;
  pngBpp = 0;
  videoBytes = 0;

  get minRTT(): number {
    return this.rtt.value;
  }

  get maxRate(): number {
    return this.rate.value;
  }

  /** Starts from a measured round trip and rate. */
  seed(rtt: number, rate: number, now: number): this {
    this.rtt = Windowed.of(RTT_WINDOW / 2, false, rtt, now);
    this.rate = Windowed.of(RATE_WINDOW / 2, true, rate, now);
    this.lowRTTAt = now;
    return this;
  }

  /** How many bytes may be on their way. */
  budget(): number {
    const rtt = this.minRTT;
    const rate = this.maxRate;
    if (rtt === 0 || rate === 0) return Math.max(MIN_BUDGET, Math.min(2 * this.estimate({ x: 0, y: 0, w: TILE, h: TILE }), START_BUDGET));
    const queue = Math.min(rtt, Math.max(rtt / 4, QUEUE_DELAY));
    return Math.max(MIN_BUDGET, Math.min(Math.trunc((rate * (rtt + queue)) / 1000), MAX_BUDGET));
  }

  /** The bytes and frames a window may send now. With nothing on its way
   * one frame goes, however large. */
  room(now: number): [number, number] {
    if (!this.probing && this.minRTT !== 0 && this.limitedAt > this.lowRTTAt && now - this.lowRTTAt > RTT_PROBE) {
      this.probing = true;
      this.probeSeq = 0;
    }
    if (this.probing && this.probeSeq === 0 && this.inflight.length > 0) return [0, 0];
    let room = (this.probing ? MIN_BUDGET : this.budget()) - this.bytes;
    if (this.inflight.length === 0) room = Math.max(room, 1);
    return [room, MAX_INFLIGHT - this.inflight.length];
  }

  /** The budget held back changes of the window. */
  limited(now: number): void {
    this.limitedAt = now;
  }

  /** The expected size of a picture of r. */
  estimate(r: Rect, lossless = false): number {
    const bpp = lossless ? this.pngBpp || PNG_BPP : this.jpegBpp || JPEG_BPP;
    return Math.trunc(r.w * r.h * bpp) + 1;
  }

  /** Learns the size of a picture of pixels. */
  sized(bytes: number, pixels: number, lossless: boolean): void {
    const bpp = bytes / pixels;
    if (lossless) this.pngBpp = this.pngBpp === 0 ? bpp : 0.8 * this.pngBpp + 0.2 * bpp;
    else this.jpegBpp = this.jpegBpp === 0 ? bpp : 0.8 * this.jpegBpp + 0.2 * bpp;
  }

  /** Takes a round trip and the delivery rate it showed. A rate measured
   * while app-limited counts only where it is higher. */
  sample(rtt: number, rate: number, now: number, appLimited = false): void {
    const min = this.minRTT;
    if (min === 0 || rtt <= min * 1.25 + 2) this.lowRTTAt = now;
    this.rtt.add(rtt, now);
    if (!appLimited || rate > this.maxRate) this.rate.add(rate, now);
  }
}
