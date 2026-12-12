// Bounded session manager for Hub-side external database connections
// (PostgreSQL, MySQL, MongoDB). Caps concurrent active driver pools and
// automatically reaps idle sessions after the configured timeout, when the
// plugin is disabled, or when the Hub shuts down (docs/deployment.md#remote-resources).
import type { Logger } from '#shared/lib/log.ts';
import { Fail } from '#kernel/fail.ts';
import type { DbDriver, RemoteEngine } from './types.ts';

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

interface SessionEntry {
  connId: string;
  engine: RemoteEngine;
  driver: DbDriver;
  createdAt: number;
  lastUsed: number;
  inFlight: number;
  pendingClose: boolean;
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
  readonly #sessions = new Map<string, SessionEntry>();
  readonly #opening = new Map<string, Promise<SessionEntry>>();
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

  /** Runs fn with an active driver for connId, reusing an existing session or
   * opening a new one within the concurrency bound. */
  async withSession<T>(
    connId: string,
    engine: RemoteEngine,
    open: () => Promise<DbDriver>,
    fn: (driver: DbDriver) => Promise<T>,
    onClose?: () => void,
  ): Promise<T> {
    const entry = await this.#acquire(connId, engine, open, onClose);
    try {
      return await fn(entry.driver);
    } finally {
      entry.inFlight = Math.max(0, entry.inFlight - 1);
      entry.lastUsed = this.#now();
      if (entry.pendingClose && entry.inFlight === 0) {
        this.#sessions.delete(connId);
        await this.#safeClose(entry);
      }
    }
  }

  async #acquire(connId: string, engine: RemoteEngine, open: () => Promise<DbDriver>, onClose?: () => void): Promise<SessionEntry> {
    const existing = this.#sessions.get(connId);
    if (existing && !existing.pendingClose) {
      onClose?.();
      existing.inFlight++;
      existing.lastUsed = this.#now();
      return existing;
    }

    const inflightOpen = this.#opening.get(connId);
    if (inflightOpen) {
      onClose?.();
      const entry = await inflightOpen;
      entry.inFlight++;
      entry.lastUsed = this.#now();
      return entry;
    }

    // Reap expired idle sessions before checking capacity so stale entries
    // never block new connections.
    await this.reap(this.#idleTimeout(), false);

    const cap = this.#cap();
    if (this.#sessions.size + this.#opening.size >= cap) {
      onClose?.();
      throw new Fail('too_many_sessions', 429, `at most ${cap} database sessions may be open at once`);
    }

    const opening = (async (): Promise<SessionEntry> => {
      let driver: DbDriver;
      try {
        driver = await open();
      } catch (e) {
        onClose?.();
        throw e;
      }
      const t = this.#now();
      const entry: SessionEntry = {
        connId,
        engine,
        driver,
        createdAt: t,
        lastUsed: t,
        inFlight: 0,
        pendingClose: false,
        onClose,
      };
      this.#sessions.set(connId, entry);
      return entry;
    })();

    this.#opening.set(connId, opening);
    try {
      const entry = await opening;
      entry.inFlight++;
      entry.lastUsed = this.#now();
      return entry;
    } finally {
      this.#opening.delete(connId);
    }
  }

  /** Closes sessions idle for at least idleMs (or all sessions when forceAll is
   * true, e.g. plugin disabled or Hub stopping). Returns the number closed. */
  async reap(idleMs = this.#idleTimeout(), forceAll = false): Promise<number> {
    const cutoff = this.#now() - idleMs;
    const toClose: SessionEntry[] = [];
    for (const [id, entry] of this.#sessions) {
      if (forceAll) {
        if (entry.inFlight === 0) {
          this.#sessions.delete(id);
          toClose.push(entry);
        } else {
          entry.pendingClose = true;
        }
      } else if (entry.inFlight === 0 && entry.lastUsed <= cutoff) {
        this.#sessions.delete(id);
        toClose.push(entry);
      }
    }
    await Promise.all(toClose.map((e) => this.#safeClose(e)));
    return toClose.length;
  }

  /** Closes a single session by connId (or schedules close once in-flight work finishes). */
  async close(connId: string): Promise<boolean> {
    const entry = this.#sessions.get(connId);
    if (!entry) return false;
    if (entry.inFlight > 0) {
      entry.pendingClose = true;
      return true;
    }
    this.#sessions.delete(connId);
    await this.#safeClose(entry);
    return true;
  }

  /** Closes every open session. */
  async closeAll(): Promise<void> {
    await this.reap(0, true);
  }

  list(): SessionInfo[] {
    return [...this.#sessions.values()]
      .filter((e) => !e.pendingClose)
      .map((e) => ({
        connId: e.connId,
        engine: e.engine,
        createdAt: new Date(e.createdAt).toISOString(),
        lastUsed: new Date(e.lastUsed).toISOString(),
        inFlight: e.inFlight,
      }));
  }

  get size(): number {
    return this.#sessions.size;
  }

  async #safeClose(entry: SessionEntry): Promise<void> {
    try {
      await entry.driver.close();
    } catch (e) {
      this.#log(`databases: close session ${entry.connId}: ${(e as Error).message}`);
    } finally {
      entry.onClose?.();
    }
  }
}
