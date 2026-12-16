// @state database-sessions | Hub and saved connection ID | connection change, close, timeout or shutdown | share one opening per current connection | retain the slot until the last request releases the pool | Database driver pools
// @state-input database-connections | A replaced connection must not reuse a pool opened for its previous settings
import type { Logger } from '../../../backend/shared/lib/log.ts';
import { waitForResult } from '../../../backend/shared/lib/wait.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import type { DbDriver, RemoteEngine } from '../shared/types.ts';

export const DEFAULT_MAX_SESSIONS = 16;
export const HARD_MAX_SESSIONS = 64;
export const DEFAULT_IDLE_MINUTES = 10;

export interface SessionInfo {
  connId: string;
  engine: RemoteEngine;
  createdAt: string;
  lastUsed: string;
  inFlight: number;
}

type SessionKey = string | { probe: string; signal: AbortSignal };

interface SessionEntry {
  key: SessionKey;
  connId: string;
  engine: RemoteEngine;
  state: { kind: 'opening'; ready: Promise<DbDriver> } | { kind: 'open'; driver: DbDriver; createdAt: number };
  lastUsed: number;
  inFlight: number;
  onClose?: () => void;
}

export interface SessionManagerOptions {
  /** Maximum concurrent open driver sessions (clamped to 1..HARD_MAX_SESSIONS). */
  maxSessions?: () => number;
  /** Idle timeout in milliseconds before an unused session is reaped. */
  idleMs?: () => number;
  now?: () => number;
  logger: Logger;
}

export class SessionManager {
  readonly #sessions = new Map<SessionKey, SessionEntry>();
  // A retired pool still owns a slot until its driver has finished closing.
  #occupied = 0;
  readonly #maxSessions: () => number;
  readonly #idleMs: () => number;
  readonly #now: () => number;
  readonly #log: Logger;

  constructor(o: SessionManagerOptions) {
    this.#maxSessions = o.maxSessions ?? (() => DEFAULT_MAX_SESSIONS);
    this.#idleMs = o.idleMs ?? (() => DEFAULT_IDLE_MINUTES * 60_000);
    this.#now = o.now ?? (() => Date.now());
    this.#log = o.logger;
  }

  #cap(): number {
    const raw = this.#maxSessions();
    if (!Number.isFinite(raw)) return DEFAULT_MAX_SESSIONS;
    return Math.min(HARD_MAX_SESSIONS, Math.max(1, Math.trunc(raw)));
  }

  #idleTimeout(): number {
    const raw = this.#idleMs();
    if (!Number.isFinite(raw) || raw < 1000) return DEFAULT_IDLE_MINUTES * 60_000;
    return raw;
  }

  /** A probe always opens a fresh driver, never a pooled connection. Both
   * count against the same limit until the driver really closes. */
  withSession<T>(
    target: SessionKey,
    engine: RemoteEngine,
    open: () => Promise<DbDriver>,
    fn: (driver: DbDriver) => Promise<T>,
    onClose?: () => void,
  ): Promise<T> {
    const key = typeof target === 'string' ? target : { ...target };
    const current = this.#sessions.get(key);
    if (current) {
      onClose?.(); // The existing pool owns its redaction registration.
      return this.#use(current, fn);
    }

    // Publish ownership before yielding to reclamation or the driver.
    const entry: SessionEntry = {
      key,
      connId: typeof key === 'string' ? key : key.probe,
      engine,
      onClose,
      inFlight: 0,
      lastUsed: this.#now(),
      state: { kind: 'opening', ready: Promise.resolve().then(() => this.#open(entry, open)) },
    };
    this.#sessions.set(key, entry);
    return waitForResult(this.#use(entry, fn), typeof key === 'string' ? undefined : key.signal);
  }

  #check(entry: SessionEntry): void {
    if (typeof entry.key !== 'string') entry.key.signal.throwIfAborted();
    if (this.#sessions.get(entry.key) !== entry) throw new Fail('session_closed', 410, 'database session is closed');
  }

  async #use<T>(entry: SessionEntry, fn: (driver: DbDriver) => Promise<T>): Promise<T> {
    const { key } = entry;
    entry.inFlight++;
    try {
      const driver = entry.state.kind === 'open' ? entry.state.driver : await entry.state.ready;
      this.#check(entry);
      entry.lastUsed = this.#now();
      const result = await fn(driver);
      if (typeof key !== 'string') this.#check(entry);
      return result;
    } finally {
      entry.inFlight--;
      entry.lastUsed = this.#now();
      if (!entry.inFlight) {
        // Only a successfully opened, current pool can be reused.
        if (this.#sessions.get(key) === entry && (entry.state.kind === 'opening' || typeof key !== 'string')) this.#sessions.delete(key);
        if (this.#sessions.get(key) !== entry) await this.#release(entry);
      }
    }
  }

  async #open(entry: SessionEntry, open: () => Promise<DbDriver>): Promise<DbDriver> {
    await this.reap();
    this.#check(entry);
    const cap = this.#cap();
    if (this.#occupied >= cap) throw new Fail('too_many_sessions', 429, `at most ${cap} database sessions may be open at once`);
    this.#occupied++;
    try {
      const driver = await open();
      entry.state = { kind: 'open', driver, createdAt: this.#now() };
      return driver;
    } catch (err) {
      this.#occupied--;
      throw err;
    }
  }

  // Detach every matching entry before yielding. Running work releases its
  // own retired driver when the last request ends.
  async #retire(matches: (entry: SessionEntry) => boolean): Promise<number> {
    const idle: SessionEntry[] = [];
    let count = 0;
    for (const entry of this.#sessions.values()) {
      if (!matches(entry)) continue;
      this.#sessions.delete(entry.key);
      count++;
      if (!entry.inFlight) idle.push(entry);
    }
    await Promise.all(idle.map((entry) => this.#release(entry)));
    return count;
  }

  reap(idleMs = this.#idleTimeout(), forceAll = false): Promise<number> {
    const cutoff = this.#now() - idleMs;
    return this.#retire((entry) => forceAll || (!entry.inFlight && entry.lastUsed <= cutoff));
  }

  async close(connId: string): Promise<boolean> {
    return (await this.#retire((entry) => entry.connId === connId)) > 0;
  }

  /** Closes every open session. */
  async closeAll(): Promise<void> {
    await this.reap(0, true);
  }

  list(): SessionInfo[] {
    const active: SessionInfo[] = [];
    for (const { key, connId, engine, state, lastUsed, inFlight } of this.#sessions.values()) {
      if (typeof key === 'string' && state.kind === 'open') {
        active.push({
          connId,
          engine,
          createdAt: new Date(state.createdAt).toISOString(),
          lastUsed: new Date(lastUsed).toISOString(),
          inFlight,
        });
      }
    }
    return active;
  }

  get size(): number {
    return this.#sessions.size;
  }

  async #release(entry: SessionEntry): Promise<void> {
    if (entry.state.kind === 'open') {
      try {
        await entry.state.driver.close();
      } catch (e) {
        this.#log(`databases: close session ${entry.connId}: ${(e as Error).message}`);
      } finally {
        this.#occupied--;
      }
    }
    entry.onClose?.();
  }
}
