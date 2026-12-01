// A token bucket: a burst of requests at once, then one per period, as
// what a machine's processes may ask of the hub's windows is bounded
// (`<slug> open`, backend/machine/open.ts and the terminals feature).

export class Bucket {
  private readonly burst: number;
  private readonly everyMs: number;
  private readonly now: () => number;
  private tokens: number;
  private last: number;

  constructor(burst: number, everyMs: number, now: () => number = () => performance.now()) {
    this.burst = burst;
    this.everyMs = everyMs;
    this.now = now;
    this.tokens = burst;
    this.last = now();
  }

  /** Whether a request may go now (and counts it). */
  take(): boolean {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + Math.max(0, t - this.last) / this.everyMs);
    this.last = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}
