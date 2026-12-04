// Bounded hub-side TTL + LRU cache with per-key in-flight request coalescing.
// Multiple concurrent callers for the same key share one upstream probe; each
// caller may abort its own wait without cancelling the probe for other waiters,
// and when all waiters abort, the shared upstream signal aborts immediately so
// remote slots and child processes are freed.

export interface CacheOptions<T = unknown> {
  /** Default TTL in ms (0 = in-flight coalescing only, no post-completion cache). */
  ttlMs: number;
  /** Maximum cached entries kept (LRU eviction). */
  maxEntries: number;
  /** Optional total byte budget for cached entries (LRU eviction). Requires
   * sizeOf; single entries larger than maxBytes are not cached. */
  maxBytes?: number;
  /** Estimates an entry's byte size for maxBytes accounting. */
  sizeOf?: (value: T) => number;
  /** Clock function (injectable for tests). */
  now?: () => number;
}

export interface CacheGetOptions {
  signal: AbortSignal;
  /** Per-call TTL override in ms (defaults to the cache's ttlMs). */
  ttlMs?: number;
  /** Optional upper bound on the shared upstream call, in ms. */
  timeoutMs?: number;
  /** Bypass any cached entry and start a fresh probe. */
  refresh?: boolean;
}

interface Entry<T> {
  value: T;
  at: number;
  bytes: number;
}

interface InFlight<T> {
  promise: Promise<T>;
  waiters: number;
  ac: AbortController;
  stale: boolean;
}

function waitWithSignal<T>(p: Promise<T>, signal: AbortSignal, onCancel: () => void): Promise<T> {
  if (signal.aborted) {
    onCancel();
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      onCancel();
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/** Bounded TTL + LRU cache with per-key in-flight coalescing. */
export class CoalesceCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  private readonly inflight = new Map<string, InFlight<T>>();
  /** All active flights per key, including refresh: true probes so
   * invalidations and superseding refreshes mark/abort every in-flight call. */
  private readonly active = new Map<string, Set<InFlight<T>>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes?: number;
  private readonly sizeOf?: (value: T) => number;
  private readonly now: () => number;
  private totalBytes = 0;

  constructor(o: CacheOptions<T>) {
    this.ttlMs = o.ttlMs;
    this.maxEntries = o.maxEntries;
    this.maxBytes = o.maxBytes;
    this.sizeOf = o.sizeOf;
    this.now = o.now ?? Date.now;
  }

  /** Number of entries currently held in the cache. */
  get size(): number {
    return this.entries.size;
  }

  /** Total estimated bytes currently held in the cache. */
  get bytes(): number {
    return this.totalBytes;
  }

  private measure(value: T): number {
    if (!this.sizeOf) return 0;
    const n = this.sizeOf(value);
    return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 0;
  }

  private deleteEntry(key: string): void {
    const prev = this.entries.get(key);
    if (!prev) return;
    this.entries.delete(key);
    this.totalBytes -= prev.bytes;
  }

  /** Returns a fresh cached value, coalesces onto an active in-flight probe,
   * or invokes fetch(sharedSignal) once and caches the result. Never caches
   * errors. */
  async get(key: string, o: CacheGetOptions, fetch: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (o.signal.aborted) throw o.signal.reason;
    const ttl = o.ttlMs ?? this.ttlMs;
    if (!o.refresh) {
      if (ttl > 0) {
        const hit = this.entries.get(key);
        if (hit) {
          if (this.now() - hit.at < ttl) {
            this.entries.delete(key);
            this.entries.set(key, hit);
            return hit.value;
          }
          this.deleteEntry(key);
        }
      }
      const pending = this.inflight.get(key);
      if (pending) {
        pending.waiters++;
        return waitWithSignal(pending.promise, o.signal, () => this.dropWaiter(key, pending));
      }
    } else {
      // A forced refresh supersedes any older in-flight probe for this key so
      // an earlier probe finishing afterward cannot overwrite newer data.
      const prior = this.active.get(key);
      if (prior) for (const f of prior) f.stale = true;
      this.inflight.delete(key);
    }

    const ac = new AbortController();
    const sharedSignal = o.timeoutMs !== undefined ? AbortSignal.any([ac.signal, AbortSignal.timeout(o.timeoutMs)]) : ac.signal;
    const flight: InFlight<T> = {
      promise: undefined as unknown as Promise<T>,
      waiters: 1,
      ac,
      stale: false,
    };
    let set = this.active.get(key);
    if (!set) this.active.set(key, (set = new Set()));
    set.add(flight);

    let raw: Promise<T>;
    try {
      raw = fetch(sharedSignal);
    } catch (err) {
      this.detach(key, flight);
      throw err;
    }
    flight.promise = raw.then(
      (value) => {
        if (!flight.stale && ttl > 0) this.put(key, value);
        this.detach(key, flight);
        return value;
      },
      (err) => {
        this.detach(key, flight);
        throw err;
      },
    );
    flight.promise.catch(() => {});
    if (!flight.stale) this.inflight.set(key, flight);
    return waitWithSignal(flight.promise, o.signal, () => this.dropWaiter(key, flight));
  }

  private detach(key: string, flight: InFlight<T>): void {
    if (this.inflight.get(key) === flight) this.inflight.delete(key);
    const set = this.active.get(key);
    if (set) {
      set.delete(flight);
      if (set.size === 0) this.active.delete(key);
    }
  }

  private dropWaiter(key: string, flight: InFlight<T>): void {
    flight.waiters--;
    if (flight.waiters <= 0) {
      flight.stale = true;
      this.detach(key, flight);
      flight.ac.abort();
    }
  }

  put(key: string, value: T): void {
    this.deleteEntry(key);
    if (this.maxEntries <= 0) return;
    if (this.maxBytes !== undefined && this.maxBytes <= 0) return;
    const bytes = this.measure(value);
    if (this.maxBytes !== undefined && bytes > this.maxBytes) return;
    this.entries.set(key, { value, at: this.now(), bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || (this.maxBytes !== undefined && this.totalBytes > this.maxBytes)) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.deleteEntry(oldest);
    }
  }

  /** Drops key from the cache and detaches any in-flight probe so it will not
   * repopulate stale data when it resolves. */
  invalidate(key: string, o: { abort?: boolean } = {}): void {
    this.deleteEntry(key);
    this.inflight.delete(key);
    const set = this.active.get(key);
    if (set) {
      this.active.delete(key);
      for (const f of set) {
        f.stale = true;
        if (o.abort) f.ac.abort();
      }
    }
  }

  /** Drops every entry and detaches every in-flight probe whose key starts
   * with prefix. */
  invalidatePrefix(prefix: string, o: { abort?: boolean } = {}): void {
    for (const k of [...this.entries.keys()]) {
      if (k.startsWith(prefix)) this.deleteEntry(k);
    }
    for (const k of [...this.inflight.keys()]) {
      if (k.startsWith(prefix)) this.inflight.delete(k);
    }
    for (const [k, set] of [...this.active.entries()]) {
      if (k.startsWith(prefix)) {
        this.active.delete(k);
        for (const f of set) {
          f.stale = true;
          if (o.abort) f.ac.abort();
        }
      }
    }
  }

  clear(o: { abort?: boolean } = {}): void {
    this.entries.clear();
    this.totalBytes = 0;
    this.inflight.clear();
    const sets = [...this.active.values()];
    this.active.clear();
    for (const set of sets) {
      for (const f of set) {
        f.stale = true;
        if (o.abort) f.ac.abort();
      }
    }
  }
}
