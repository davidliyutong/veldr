// @state database-sqlite-handles | Node and resolved file | file replacement, mode switch, idle timeout, close or agent exit | validate the path before reuse | close each handle before replacing it | Machine SQLite handles
// @state-input sqlite-session | A synchronous SQLite operation owns its handle until the operation returns
import { closeSync, fstatSync, lstatSync, readSync, realpathSync } from 'node:fs';
import { fileIdentity } from '../../../backend/machine/sys/file-identity.ts';
import { NotRegular, openRegularSync } from '../../../backend/shared/host/regular.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { defineMachine, type ActionContext } from '../../../backend/machine/feature.ts';
import { Guard, codeOf } from '../../../backend/machine/guard.ts';
import { SqliteDriver } from '../shared/drivers/sqlite.ts';
import { databasesProtocol } from '../protocol.ts';
import { ConflictFail, type SqliteFile } from '../shared/types.ts';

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
  fileId: string;
  driver: SqliteDriver;
  lastUsed: number;
}

/** Validates that raw resolves to a regular SQLite file outside protected
 * directories (root, home ancestors, and the agent/hub data directory). */
export function resolveSqliteFile(raw: string, ctx: Pick<ActionContext, 'home' | 'base' | 'expand'>): SqliteFile {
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
  let opened;
  try {
    opened = openRegularSync(real, { noFollow: true });
  } catch (e) {
    if (e instanceof NotRegular) throw new Fail('not_a_file', 400, 'path is not a regular file');
    throw codeOf(e);
  }
  if (!opened) throw new Fail('not_found', 404, 'database file is missing');
  const { fd } = opened;
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (stat.size > 0n) {
      const header = Buffer.alloc(SQLITE_MAGIC.length);
      if (readSync(fd, header, 0, header.length, 0) !== header.length || !header.equals(SQLITE_MAGIC)) {
        throw new Fail('not_sqlite', 400, 'file is not a SQLite database');
      }
    }
    return { path: real, fileId: fileIdentity(stat) };
  } finally {
    closeSync(fd);
  }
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
      reapTimer = setTimeout(reap, delay);
      reapTimer.unref?.();
    };

    function closePath(path: string): boolean {
      const session = sessions.get(path);
      if (!session) return false;
      sessions.delete(path);
      try {
        session.driver.closeSync();
      } catch (err) {
        env.logger(`databases: close SQLite session: ${(err as Error).message}`);
      }
      return true;
    }

    function removeIdle() {
      const cutoff = now() - idleMs;
      for (const [path, session] of sessions) if (session.lastUsed <= cutoff) closePath(path);
    }

    function reap() {
      removeIdle();
      scheduleReap();
    }

    // Opening, switching modes and running a DatabaseSync statement must not
    // yield to another action or to shutdown between lookup and use.
    function openDriver({ path, fileId }: SqliteFile, readOnly: boolean): SqliteDriver {
      const existing = sessions.get(path);
      if (existing?.driver.readOnly === readOnly) {
        existing.lastUsed = now();
        return existing.driver;
      }
      if (existing) closePath(path);
      removeIdle();
      if (sessions.size >= maxSessions) {
        throw new Fail('too_many_sessions', 429, `at most ${maxSessions} SQLite sessions may be open on this machine`);
      }
      const driver = new SqliteDriver(path, { readOnly });
      try {
        // DatabaseSync opens by path. Do not publish or use a replacement
        // that arrived between reading the header and opening the driver.
        if (fileIdentity(lstatSync(path, { bigint: true })) !== fileId) throw new Fail('session_closed', 410, 'database file changed');
      } catch (error) {
        driver.closeSync();
        throw error;
      }
      sessions.set(path, { driver, fileId, lastUsed: now() });
      return driver;
    }

    function closeAll() {
      if (closed) return;
      closed = true;
      env.signal.removeEventListener('abort', closeAll);
      clearReapTimer();
      for (const path of sessions.keys()) closePath(path);
    }

    if (env.signal.aborted) closeAll();
    else env.signal.addEventListener('abort', closeAll, { once: true });

    async function run<T>(
      params: { path: string; allowWrite?: boolean } | { file: SqliteFile; allowWrite: boolean },
      ctx: ActionContext,
      action: (driver: SqliteDriver, fileId: string) => Promise<T>,
    ) {
      if (closed || ctx.signal.aborted) throw new Fail('session_closed', 410, 'database session is closed');
      const edit = 'file' in params;
      if (edit && !params.allowWrite) throw new Fail('read_only', 403, 'SQLite editing must be explicitly enabled');
      try {
        const file = resolveSqliteFile(edit ? params.file.path : params.path, ctx);
        const existing = sessions.get(file.path);
        if (existing && existing.fileId !== file.fileId) closePath(file.path);
        // Each writer carries its own observed identity. A read in another
        // window cannot make a stale edit valid again.
        if (edit && params.file.fileId !== file.fileId) throw new Fail('session_closed', 410, 'database file changed');
        return await action(openDriver(file, params.allowWrite !== true), file.fileId);
      } catch (err) {
        encodeWireError(err);
      } finally {
        scheduleReap();
      }
    }

    return {
      canSuspend: () => sessions.size === 0,
      housekeep: reap,
      close: closeAll,
      actions: {
        schema: (p, ctx) => run(p, ctx, async (driver, fileId) => ({ ...(await driver.schema()), engine: 'sqlite' as const, fileId })),
        rows: (p, ctx) => run(p, ctx, async (driver, fileId) => ({ ...(await driver.queryRows(p)), fileId })),
        cell: (p, ctx) => run(p, ctx, (driver) => driver.fetchCell(p)),
        insert: (p, ctx) => run(p, ctx, (driver) => driver.insertRow(p)),
        update: (p, ctx) => run(p, ctx, (driver) => driver.updateRow(p)),
        delete: (p, ctx) => run(p, ctx, (driver) => driver.deleteRow(p)),
        deleteMany: (p, ctx) => run(p, ctx, (driver) => driver.deleteRows(p)),
        close: async (p, ctx) => {
          const g = new Guard({ home: ctx.home, base: ctx.base, expand: ctx.expand });
          const abs = g.expand(p.path);
          let resolved = abs;
          try {
            resolved = realpathSync(abs);
          } catch {
            // file may have been removed after opening; try closing by expanded path
          }
          const removed = closePath(resolved) || (resolved !== abs && closePath(abs));
          scheduleReap();
          return { closed: removed };
        },
      },
    };
  });

export { databasesMachine as createPlugin };
