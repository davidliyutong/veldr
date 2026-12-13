// Machine-side SQLite handler (PLAN.md §11.2): opens SQLite files on a local
// or remote machine via Node's built-in `node:sqlite`, defaulting to read-only
// mode unless the user explicitly enables editing (`allowWrite: true`).
//
// Security & lifecycle invariants:
//   - Paths are expanded, symlink-resolved, and guarded against the root,
//     home ancestors, and the agent/hub data directory (`ctx.base`).
//   - Non-regular files and non-SQLite files (missing the 16-byte SQLite 3
//     header magic) are rejected before opening.
//   - Open SQLite handles are bounded (MAX_SQLITE_SESSIONS = 16), reaped after
//     10 minutes idle, and closed on explicit close or agent exit.
import { closeSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { Fail } from '#shared/lib/fail.ts';
import { defineMachine, type ActionContext } from '#machine/feature.ts';
import { Guard, codeOf } from '#machine/guard.ts';
import { SqliteDriver } from './drivers/sqlite.ts';
import { databasesProtocol } from './protocol.ts';
import { ConflictFail } from './types.ts';

const SQLITE_MAGIC = Buffer.from('SQLite format 3\0', 'ascii');
const MAX_TIMEOUT_MS = 2_147_483_647;
export const MAX_SQLITE_SESSIONS = 16;
export const SQLITE_IDLE_MS = 10 * 60_000;

export interface DatabasesMachineOptions {
  maxSessions?: number;
  idleMs?: number;
  now?: () => number;
}

interface SqliteSession {
  path: string;
  readOnly: boolean;
  driver: SqliteDriver;
  lastUsed: number;
}

/** Validates that raw resolves to a regular SQLite file outside protected
 * directories (root, home ancestors, and the agent/hub data directory). */
export function resolveSqliteFile(raw: string, ctx: Pick<ActionContext, 'home' | 'base' | 'expand'>): string {
  const g = new Guard({ home: ctx.home, base: ctx.base, expand: ctx.expand });
  const abs = g.resolve(raw);
  let real: string;
  try {
    real = realpathSync(abs);
  } catch (e) {
    throw codeOf(e);
  }
  // Re-check resolved symlink target against the protected directory guard.
  g.resolve(real);
  let st;
  try {
    st = statSync(real);
  } catch (e) {
    throw codeOf(e);
  }
  if (!st.isFile()) throw new Fail('not_a_file', 400, 'path is not a regular file');
  if (st.size > 0) {
    if (st.size < SQLITE_MAGIC.length) throw new Fail('not_sqlite', 400, 'file is not a SQLite database');
    const fd = openSync(real, 'r');
    try {
      const header = Buffer.alloc(SQLITE_MAGIC.length);
      const n = readSync(fd, header, 0, SQLITE_MAGIC.length, 0);
      if (n < SQLITE_MAGIC.length || !header.equals(SQLITE_MAGIC)) {
        throw new Fail('not_sqlite', 400, 'file is not a SQLite database');
      }
    } finally {
      closeSync(fd);
    }
  }
  return real;
}

function encodeWireError(e: unknown): never {
  if (e instanceof ConflictFail) {
    throw new Fail('conflict', 409, JSON.stringify({ current: e.current }));
  }
  if (e instanceof Fail) throw e;
  throw codeOf(e);
}

export const databasesMachine = (o: DatabasesMachineOptions = {}) =>
  defineMachine(databasesProtocol, (env) => {
    const maxSessions = Math.max(1, o.maxSessions ?? MAX_SQLITE_SESSIONS);
    const idleMs = Math.max(1_000, o.idleMs ?? SQLITE_IDLE_MS);
    const now = o.now ?? (() => Date.now());
    const sessions = new Map<string, SqliteSession>();
    let reapTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const clearReapTimer = () => {
      if (reapTimer !== undefined) {
        clearTimeout(reapTimer);
        reapTimer = undefined;
      }
    };

    const scheduleReap = () => {
      clearReapTimer();
      if (closed || env.signal.aborted || sessions.size === 0) return;
      let earliest = Infinity;
      for (const s of sessions.values()) {
        if (s.lastUsed < earliest) earliest = s.lastUsed;
      }
      if (!Number.isFinite(earliest)) return;
      const delay = Math.min(MAX_TIMEOUT_MS, Math.max(1, earliest + idleMs - now()));
      reapTimer = setTimeout(() => {
        reapTimer = undefined;
        void reap().finally(() => scheduleReap());
      }, delay);
      reapTimer.unref?.();
    };

    const closePath = async (resolvedPath: string): Promise<boolean> => {
      const s = sessions.get(resolvedPath);
      if (!s) return false;
      sessions.delete(resolvedPath);
      scheduleReap();
      await s.driver.close().catch(() => {});
      return true;
    };

    const reap = async (cutoffMs = idleMs): Promise<number> => {
      const cutoff = now() - cutoffMs;
      let closedCount = 0;
      for (const [key, s] of [...sessions.entries()]) {
        if (s.lastUsed <= cutoff) {
          sessions.delete(key);
          await s.driver.close().catch(() => {});
          closedCount++;
        }
      }
      scheduleReap();
      return closedCount;
    };

    const openDriver = async (resolvedPath: string, readOnly: boolean): Promise<SqliteDriver> => {
      const existing = sessions.get(resolvedPath);
      if (existing) {
        if (existing.readOnly === readOnly) {
          existing.lastUsed = now();
          scheduleReap();
          return existing.driver;
        }
        // Switching between read-only and read-write: close the prior handle
        // first so the process never holds competing SQLite locks on one file.
        sessions.delete(resolvedPath);
        await existing.driver.close().catch(() => {});
      }

      await reap();
      if (sessions.size >= maxSessions) {
        throw new Fail('too_many_sessions', 429, `at most ${maxSessions} SQLite sessions may be open on this machine`);
      }

      const driver = new SqliteDriver(resolvedPath, { readOnly });
      sessions.set(resolvedPath, {
        path: resolvedPath,
        readOnly,
        driver,
        lastUsed: now(),
      });
      scheduleReap();
      return driver;
    };

    const closeAll = async () => {
      closed = true;
      clearReapTimer();
      const list = [...sessions.values()];
      sessions.clear();
      await Promise.all(list.map((s) => s.driver.close().catch(() => {})));
    };

    env.signal.addEventListener('abort', () => void closeAll(), { once: true });

    return {
      housekeep: async () => {
        await reap();
      },
      close: closeAll,
      actions: {
        schema: async (p, ctx) => {
          const resolved = resolveSqliteFile(p.path, ctx);
          try {
            // Schema introspection always uses read-only mode unless a writable
            // handle was explicitly requested.
            const driver = await openDriver(resolved, !(p.allowWrite === true));
            const res = await driver.schema();
            return { ...res, engine: 'sqlite' as const };
          } catch (e) {
            encodeWireError(e);
          }
        },

        rows: async (p, ctx) => {
          const resolved = resolveSqliteFile(p.path, ctx);
          try {
            const driver = await openDriver(resolved, !(p.allowWrite === true));
            return await driver.queryRows({
              table: p.table,
              page: p.page,
              pageSize: p.pageSize,
              filters: p.filters,
              sort: p.sort,
            });
          } catch (e) {
            encodeWireError(e);
          }
        },

        cell: async (p, ctx) => {
          const resolved = resolveSqliteFile(p.path, ctx);
          try {
            const driver = await openDriver(resolved, true);
            return await driver.fetchCell({
              table: p.table,
              key: p.key,
              column: p.column,
              ...(p.maxBytes !== undefined ? { maxBytes: p.maxBytes } : {}),
            });
          } catch (e) {
            encodeWireError(e);
          }
        },

        insert: async (p, ctx) => {
          if (p.allowWrite !== true) {
            throw new Fail('read_only', 403, 'SQLite editing must be explicitly enabled');
          }
          const resolved = resolveSqliteFile(p.path, ctx);
          try {
            const driver = await openDriver(resolved, false);
            return await driver.insertRow({ table: p.table, values: p.values });
          } catch (e) {
            encodeWireError(e);
          }
        },

        update: async (p, ctx) => {
          if (p.allowWrite !== true) {
            throw new Fail('read_only', 403, 'SQLite editing must be explicitly enabled');
          }
          const resolved = resolveSqliteFile(p.path, ctx);
          try {
            const driver = await openDriver(resolved, false);
            return await driver.updateRow({
              table: p.table,
              key: p.key,
              original: p.original,
              changes: p.changes,
            });
          } catch (e) {
            encodeWireError(e);
          }
        },

        delete: async (p, ctx) => {
          if (p.allowWrite !== true) {
            throw new Fail('read_only', 403, 'SQLite editing must be explicitly enabled');
          }
          const resolved = resolveSqliteFile(p.path, ctx);
          try {
            const driver = await openDriver(resolved, false);
            return await driver.deleteRow({
              table: p.table,
              key: p.key,
              original: p.original,
            });
          } catch (e) {
            encodeWireError(e);
          }
        },

        deleteMany: async (p, ctx) => {
          if (p.allowWrite !== true) {
            throw new Fail('read_only', 403, 'SQLite editing must be explicitly enabled');
          }
          const resolved = resolveSqliteFile(p.path, ctx);
          try {
            const driver = await openDriver(resolved, false);
            return await driver.deleteRows({ table: p.table, rows: p.rows });
          } catch (e) {
            encodeWireError(e);
          }
        },

        close: async (p, ctx) => {
          const g = new Guard({ home: ctx.home, base: ctx.base, expand: ctx.expand });
          const abs = g.expand(p.path);
          let resolved = abs;
          try {
            resolved = realpathSync(abs);
          } catch {
            // file may have been removed after opening; try closing by expanded path
          }
          const closed = (await closePath(resolved)) || (resolved !== abs && (await closePath(abs)));
          return { closed };
        },
      },
    };
  });
