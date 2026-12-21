// Bounded hub-side TTL + LRU cache with per-key in-flight request coalescing.
// Multiple concurrent callers for the same key share one upstream probe; each
// caller may abort its own wait without cancelling the probe for other waiters,
// and when all waiters abort, the shared upstream signal aborts immediately so
// remote slots and child processes are freed.

/** Rough heap-byte estimate for a cached probe result, O(nodes)
 * without re-serializing large strings. */
export function estimateCacheBytes(v: unknown, depth = 0): number {
  if (v === null || v === undefined) return 0;
  switch (typeof v) {
    case 'string':
      return v.length * 2;
    case 'number':
    case 'boolean':
      return 8;
    case 'object': {
      if (v instanceof Uint8Array) return v.byteLength;
      if (depth >= 16) return Number.MAX_SAFE_INTEGER;
      if (v instanceof Map) {
        let n = 64;
        for (const [key, value] of v) n += 32 + estimateCacheBytes(key, depth + 1) + estimateCacheBytes(value, depth + 1);
        return n;
      }
      if (Array.isArray(v)) {
        let n = 32;
        for (let i = 0; i < v.length; i++) n += estimateCacheBytes(v[i], depth + 1);
        return n;
      }
      let n = 64;
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        n += k.length * 2 + estimateCacheBytes(val, depth + 1);
      }
      return n;
    }
    default:
      return 0;
  }
}

export interface CacheOptions<T = unknown> {
  /** Default TTL in ms (0 = in-flight coalescing only, no post-completion cache). */
  ttlMs: number;
  /** Maximum cached entries kept (LRU eviction). */
  maxEntries: number;
  /** Estimated byte budget for cached entries (LRU eviction). Override
   * sizeOf for values other than records, arrays, maps or byte buffers. */
  maxBytes?: number;
  /** Estimates an entry's byte size for maxBytes accounting. */
  sizeOf?: (value: T) => number;
  /** Clock function (injectable for tests). */
  now?: () => number;
  deadline?: (ms: number) => AbortSignal;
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

type Result<T> = { ok: true; value: T } | { ok: false; error: unknown };
interface InFlight<T> {
  waiters: Set<(result: Result<T>) => void>;
  ac: AbortController;
}

function join<T>(flight: InFlight<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const finish = (result: Result<T>) => {
      signal.removeEventListener('abort', cancel);
      if (result.ok) resolve(result.value);
      else reject(result.error);
    };
    const cancel = () => {
      flight.waiters.delete(finish);
      reject(signal.reason);
      if (!flight.waiters.size) flight.ac.abort();
    };
    flight.waiters.add(finish);
    if (signal.aborted) cancel();
    else signal.addEventListener('abort', cancel, { once: true });
  });
}

/** Bounded TTL + LRU cache with per-key in-flight coalescing. */
export class CoalesceCache<T> {
  private readonly entries = new Map<string, Entry<T>>();
  /** Only this flight can publish a result or accept new callers. */
  private readonly inflight = new Map<string, InFlight<T>>();
  /** All active flights per key, including refresh: true probes so
   * teardown can still cancel superseded reads. */
  private readonly active = new Map<string, Set<InFlight<T>>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly sizeOf: (value: T) => number;
  private readonly now: () => number;
  private readonly deadline: (ms: number) => AbortSignal;
  private totalBytes = 0;

  constructor(o: CacheOptions<T>) {
    this.ttlMs = o.ttlMs;
    this.maxEntries = o.maxEntries;
    this.maxBytes = o.maxBytes ?? 16 << 20;
    this.sizeOf = o.sizeOf ?? estimateCacheBytes;
    this.deadline = o.deadline ?? ((ms) => AbortSignal.timeout(ms));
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
        const now = this.now();
        const hit = this.entries.get(key);
        if (hit) {
          if (now - hit.at < ttl) {
            this.entries.delete(key);
            this.entries.set(key, hit);
            return hit.value;
          }
          this.deleteEntry(key);
        }
      }
      const pending = this.inflight.get(key);
      if (pending) return join(pending, o.signal);
    }

    const deadline = o.timeoutMs === undefined ? undefined : this.deadline(o.timeoutMs);
    if (deadline?.aborted) throw deadline.reason;
    const ac = new AbortController();
    const flight: InFlight<T> = { waiters: new Set(), ac };
    let set = this.active.get(key);
    if (!set) this.active.set(key, (set = new Set()));
    set.add(flight);
    this.inflight.set(key, flight);

    const expire = () => ac.abort(deadline?.reason);
    const abort = () => finish({ ok: false, error: ac.signal.reason });
    const finish = (result: Result<T>) => {
      if (!set.has(flight)) return;
      set.delete(flight);
      if (!set.size && this.active.get(key) === set) this.active.delete(key);
      if (this.inflight.get(key) === flight) this.inflight.delete(key);
      deadline?.removeEventListener('abort', expire);
      ac.signal.removeEventListener('abort', abort);
      for (const waiter of flight.waiters) waiter(result);
      flight.waiters.clear();
    };
    ac.signal.addEventListener('abort', abort, { once: true });
    deadline?.addEventListener('abort', expire, { once: true });

    // A plugin can synchronously read or invalidate this key inside fetch.
    const result = join(flight, o.signal);
    const fail = (error: unknown) => finish({ ok: false, error });
    if (!ac.signal.aborted) {
      try {
        fetch(ac.signal).then((value) => {
          try {
            if (ttl > 0 && this.inflight.get(key) === flight) this.store(key, value, flight);
            finish({ ok: true, value });
          } catch (error) {
            fail(error);
          }
        }, fail);
      } catch (error) {
        fail(error);
      }
    }
    return result;
  }

  put(key: string, value: T): void {
    this.inflight.delete(key);
    this.store(key, value);
  }

  private store(key: string, value: T, owner?: InFlight<T>): void {
    if (this.maxEntries <= 0 || this.maxBytes <= 0) return;
    const bytes = this.measure(value);
    const at = this.now();
    // Both accounting hooks may have invalidated or replaced the read.
    if (owner && this.inflight.get(key) !== owner) return;
    this.deleteEntry(key);
    if (bytes > this.maxBytes) return;
    this.entries.set(key, { value, at, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.deleteEntry(oldest);
    }
  }

  /** Ordinary invalidation preserves existing callers. Teardown additionally
   * rejects them, even when the upstream cannot be stopped. */
  invalidate(key: string, o: { abort?: boolean } = {}): void {
    this.deleteEntry(key);
    this.inflight.delete(key);
    if (o.abort) this.abortKeys([key]);
  }

  invalidatePrefix(prefix: string, o: { abort?: boolean } = {}): void {
    for (const k of this.entries.keys()) if (k.startsWith(prefix)) this.deleteEntry(k);
    for (const k of this.inflight.keys()) if (k.startsWith(prefix)) this.inflight.delete(k);
    if (o.abort) this.abortKeys([...this.active.keys()].filter((k) => k.startsWith(prefix)));
  }

  private abortKeys(keys: string[]): void {
    // Detach the entire batch before any abort handler can start a successor.
    const retired: InFlight<T>[] = [];
    for (const key of keys) {
      const set = this.active.get(key);
      if (!set) continue;
      this.active.delete(key);
      for (const flight of set) retired.push(flight);
    }
    for (const flight of retired) flight.ac.abort();
  }

  clear(o: { abort?: boolean } = {}): void {
    this.invalidatePrefix('', o);
  }
}
