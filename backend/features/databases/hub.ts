// Database Viewer hub side (PLAN.md §11.2):
//
//   - Default OFF plugin (`plugins.databases.enabled`, owner: 'backend').
//   - External databases (PostgreSQL, MySQL, MongoDB) under `/api/p/databases/*`:
//       GET    /api/p/databases/connections
//       POST   /api/p/databases/connections
//       PATCH  /api/p/databases/connections/:connId
//       DELETE /api/p/databases/connections/:connId
//       POST   /api/p/databases/connections/:connId/test
//       DELETE /api/p/databases/connections/:connId/session
//       GET    /api/p/databases/connections/:connId/schema
//       GET    /api/p/databases/connections/:connId/rows
//       POST   /api/p/databases/connections/:connId/rows
//       PATCH  /api/p/databases/connections/:connId/rows
//       POST   /api/p/databases/connections/:connId/rows/delete
//       POST   /api/p/databases/connections/:connId/rows/delete-many
//   - Machine-side SQLite databases under `/api/m/:id/p/databases/*`:
//       GET    /api/m/:id/p/databases/sqlite/schema
//       GET    /api/m/:id/p/databases/sqlite/rows
//       POST   /api/m/:id/p/databases/sqlite/rows
//       PATCH  /api/m/:id/p/databases/sqlite/rows
//       POST   /api/m/:id/p/databases/sqlite/rows/delete
//       POST   /api/m/:id/p/databases/sqlite/rows/delete-many
//       DELETE /api/m/:id/p/databases/sqlite/session
//
// All routes are tagged owner: 'backend' in backend/kernel/ownership.ts.
// Reads require `view`; connection management and data writes require `operate`
// and are audited without logging passwords or row contents.
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { watchFiles } from '#shared/host/userfile.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { assertLocalHubPathAllowed } from '#kernel/access/hubstate.ts';
import { besideSettings } from '#kernel/config/paths.ts';
import { defineFeature, type FeatureDef } from '#kernel/feature.ts';
import { Fail } from '#kernel/fail.ts';
import { jsonBody } from '#kernel/http/app.ts';
import type { Ctx } from '#kernel/http/env.ts';
import { MongoDriver } from './drivers/mongodb.ts';
import { MysqlDriver } from './drivers/mysql.ts';
import { PostgresDriver } from './drivers/postgres.ts';
import { databasesProtocol, ERROR_CODES } from './protocol.ts';
import { DEFAULT_IDLE_MINUTES, DEFAULT_MAX_SESSIONS, SessionManager } from './sessions.ts';
import { settings } from './settings.ts';
import { ConnectionStore } from './store.ts';
import {
  CONN_ID_RE,
  ConflictFail,
  createConnectionSchema,
  DEFAULT_PAGE_SIZE,
  deleteRowBodySchema,
  deleteRowsBodySchema,
  EngineFail,
  fetchCellBodySchema,
  insertRowBodySchema,
  isBytesTag,
  MAX_BODY,
  MAX_CELL_EXPORT_BYTES,
  MAX_CELL_FULL_BYTES,
  MAX_DELETE_BODY,
  MAX_FILTERS,
  MAX_IDENT_LEN,
  MAX_PAGE,
  MAX_PAGE_SIZE,
  MAX_ROW_BODY,
  MAX_SORTS,
  QueryFailCode,
  rowFilterSchema,
  rowSortSchema,
  sqliteDeleteBodySchema,
  sqliteDeleteRowsBodySchema,
  sqliteFetchCellBodySchema,
  sqliteInsertBodySchema,
  sqliteUpdateBodySchema,
  updateConnectionSchema,
  updateRowBodySchema,
  type DbConnectionSummary,
  type DbCredentials,
  type DbDriver,
  type FetchCellResult,
  type QueryRowsInput,
  type RowFilter,
  type RowSort,
} from './types.ts';

export type DriverOpener = (summary: DbConnectionSummary, creds: DbCredentials) => Promise<DbDriver>;

export interface DatabasesOptions {
  /** Override driver creation (unit tests). */
  openDriver?: DriverOpener;
  /** Override connection store (unit tests). */
  store?: ConnectionStore;
  /** Override session manager (unit tests). */
  sessions?: SessionManager;
  /** How often idle sessions are reaped (default 30 s). */
  reapEveryMs?: number;
  now?: () => number;
}

export interface DatabasesFeature extends FeatureDef {
  store(): ConnectionStore | undefined;
  sessions(): SessionManager | undefined;
  /** Whether a single-shot idle-reap timer is currently armed (for tests). */
  hasReapTimer(): boolean;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

const noStore = (c: Ctx) => c.header('Cache-Control', 'no-store');
const json = (c: Ctx, body: object, status: 200 | 201 = 200) => {
  noStore(c);
  return c.json(body, status);
};

/** Streams a single cell's full value as a download attachment without
 * base64-wrapping binary payloads in JSON. */
function cellDownloadResponse(table: string, column: string, res: FetchCellResult): Response {
  const safeBase = `${table}_${column}`.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 96) || 'cell';
  let bytes: Uint8Array;
  let contentType: string;
  let ext: string;
  if (res.kind === 'bytes' && isBytesTag(res.value)) {
    bytes = Buffer.from(res.value.base64, 'base64');
    contentType = 'application/octet-stream';
    ext = 'bin';
  } else if (res.kind === 'text' && typeof res.value === 'string') {
    bytes = Buffer.from(res.value, 'utf8');
    contentType = 'text/plain; charset=utf-8';
    ext = 'txt';
  } else {
    bytes = Buffer.from(JSON.stringify(res.value, null, 2), 'utf8');
    contentType = 'application/json; charset=utf-8';
    ext = 'json';
  }
  const chunkSize = 64 * 1024;
  let offset = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(bytes.byteLength),
      'Content-Disposition': `attachment; filename="${safeBase}.${ext}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Cell-Sha256': res.sha256,
      'X-Cell-Byte-Length': String(res.byteLength),
    },
  });
}

const filtersArraySchema = z.array(rowFilterSchema).max(MAX_FILTERS);
const sortsArraySchema = z.array(rowSortSchema).max(MAX_SORTS);

function defaultOpenDriver(summary: DbConnectionSummary, creds: DbCredentials): Promise<DbDriver> {
  switch (summary.engine) {
    case 'postgres':
      return Promise.resolve(PostgresDriver.open(summary, creds));
    case 'mysql':
      return Promise.resolve(MysqlDriver.open(summary, creds));
    case 'mongodb':
      return MongoDriver.open(summary, creds);
  }
}

function parseConnId(raw: string | undefined): string {
  if (!raw || !CONN_ID_RE.test(raw)) throw new Fail('not_found', 404, 'unknown database connection');
  return raw;
}

function parsePositiveInt(raw: string | null, fallback: number, min: number, max: number, name: string): number {
  if (raw === null || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new Fail('bad_request', 400, `${name} must be a positive integer`);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Fail('bad_request', 400, `${name} must be between ${min} and ${max}`);
  }
  return n;
}

function parseJsonQueryParam<S extends z.ZodType>(raw: string | null, schema: S, name: string): z.output<S> | undefined {
  if (raw === null || raw === '') return undefined;
  if (Buffer.byteLength(raw, 'utf8') > 32_768) throw new Fail('bad_request', 400, `${name} is too large`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Fail('bad_request', 400, `${name} must be valid JSON`);
  }
  const res = schema.safeParse(parsed);
  if (!res.success) {
    throw new Fail('bad_request', 400, `${name}: ${res.error.issues[0]?.message ?? 'invalid'}`);
  }
  return res.data;
}

function parseRowsQueryParams(q: URLSearchParams): QueryRowsInput {
  const table = q.get('table') ?? '';
  if (!table || Buffer.byteLength(table, 'utf8') > MAX_IDENT_LEN || /[\u0000-\u001f\u007f]/.test(table)) {
    throw new Fail('bad_request', 400, 'table is required');
  }
  const schemaRaw = q.get('schema');
  const schema = schemaRaw !== null && schemaRaw !== '' ? schemaRaw : undefined;
  if (schema && (Buffer.byteLength(schema, 'utf8') > MAX_IDENT_LEN || /[\u0000-\u001f\u007f]/.test(schema))) {
    throw new Fail('bad_request', 400, 'invalid schema');
  }
  const page = parsePositiveInt(q.get('page'), 1, 1, MAX_PAGE, 'page');
  const pageSize = parsePositiveInt(q.get('pageSize'), DEFAULT_PAGE_SIZE, 1, MAX_PAGE_SIZE, 'pageSize');
  const filters: RowFilter[] | undefined = parseJsonQueryParam(q.get('filters'), filtersArraySchema, 'filters');
  const sort: RowSort[] | undefined = parseJsonQueryParam(q.get('sort'), sortsArraySchema, 'sort');
  return {
    ...(schema ? { schema } : {}),
    table,
    page,
    pageSize,
    ...(filters ? { filters } : {}),
    ...(sort ? { sort } : {}),
  };
}

function parseSqlitePathQuery(q: URLSearchParams): string {
  const path = q.get('path') ?? '';
  if (!path || Buffer.byteLength(path, 'utf8') > 4096 || path.includes('\0')) {
    throw new Fail('bad_request', 400, 'path is required');
  }
  return path;
}

/** The codes a node's SQLite fails with from SQLite's own errors alone
 * (drivers/sqlite.ts mapSqliteError), whose detail is SQLite's words. */
const SQLITE_ENGINE_STATUS: Readonly<Record<string, number>> = {
  [QueryFailCode.Constraint]: 409,
  [QueryFailCode.QueryFailed]: 400,
  busy: 503,
  no_space: 507,
  corrupt_store: 500,
  read_only_fs: 403,
};

/** Translates machine-agent Fail codes (such as `conflict`, `read_only`,
 * `refused`, `too_many_sessions`) into proper HTTP statuses & bodies; a
 * failure of SQLite's own (SQLITE_ENGINE_STATUS) into an EngineFail, its
 * message the answer's detail too. */
export function mapMachineError(e: unknown): never {
  if (e instanceof Fail) {
    if (e.code === 'conflict') {
      let current: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(e.message.replace(/^(?:conflict:\s*)+/, '')) as { current?: unknown };
        if (parsed && typeof parsed.current === 'object' && parsed.current !== null && !Array.isArray(parsed.current)) {
          current = parsed.current as Record<string, unknown>;
        }
      } catch {
        // leave current null
      }
      throw new ConflictFail(current);
    }
    if (e.code === 'read_only' || e.code === 'refused' || e.code === 'denied') {
      throw new Fail(e.code, 403, e.message, { detail: e.detail });
    }
    if (e.code === 'too_many_sessions') {
      throw new Fail(e.code, 429, e.message, { detail: e.detail });
    }
    if (e.code === 'too_large') {
      throw new Fail(e.code, 413, e.message, { detail: e.detail });
    }
    if (e.code === 'ambiguous_row') {
      throw new Fail(e.code, 409, e.message, { detail: e.detail });
    }
    const status = SQLITE_ENGINE_STATUS[e.code];
    if (status !== undefined) {
      // The node's refusal carries SQLite's words as its detail
      // (#machine/dispatch.ts refusal).
      throw new EngineFail(e.code, status, e.detail ?? '');
    }
  }
  throw e;
}

export function databasesFeature(o: DatabasesOptions = {}): DatabasesFeature {
  let storeRef: ConnectionStore | undefined;
  let sessionsRef: SessionManager | undefined;
  let hasReapTimerRef = () => false;

  const def = defineFeature({
    id: 'databases',
    operation: 'databases',
    defaultOff: true,
    settings,
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const settingsFile = ctx.settings.path;
      const openDriver = o.openDriver ?? defaultOpenDriver;
      const now = o.now ?? Date.now;

      const store =
        o.store ??
        new ConnectionStore({
          metaFile: settingsFile ? besideSettings(settingsFile, 'databases') : '',
          credentialsFile: settingsFile ? besideSettings(settingsFile, 'databases-credentials') : '',
          keyFile: settingsFile ? join(dirname(settingsFile), 'databases.key') : '',
          logger: ctx.logger,
          ...(o.now ? { now: () => new Date(o.now!()) } : {}),
        });
      storeRef = store;

      const readMaxSessions = () => {
        const n = ctx.settings.number?.('databases.maxSessions');
        return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_SESSIONS;
      };
      const readIdleMs = () => {
        const mins = ctx.settings.number?.('databases.sessionIdle');
        const effective = Number.isFinite(mins) && mins > 0 ? mins : DEFAULT_IDLE_MINUTES;
        return effective * 60_000;
      };

      const sessions =
        o.sessions ??
        new SessionManager({
          maxSessions: readMaxSessions,
          idleMs: readIdleMs,
          now: o.now,
          logger: ctx.logger,
        });
      sessionsRef = sessions;

      let reapTimer: ReturnType<typeof setTimeout> | undefined;
      let serviceActive = false;
      hasReapTimerRef = () => reapTimer !== undefined;

      const clearReapTimer = () => {
        if (reapTimer !== undefined) {
          clearTimeout(reapTimer);
          reapTimer = undefined;
        }
      };

      const scheduleReap = () => {
        clearReapTimer();
        if (!serviceActive || sessions.size === 0) return;
        const idleMs = readIdleMs();
        let earliest = Infinity;
        for (const s of sessions.list()) {
          if (s.inFlight > 0) continue;
          const t = Date.parse(s.lastUsed);
          if (Number.isFinite(t) && t < earliest) earliest = t;
        }
        if (!Number.isFinite(earliest)) return;
        let delay = Math.max(1, earliest + idleMs - now());
        if (o.reapEveryMs !== undefined) delay = Math.min(delay, Math.max(1, o.reapEveryMs));
        delay = Math.min(delay, MAX_TIMEOUT_MS);
        reapTimer = setTimeout(() => {
          reapTimer = undefined;
          if (!serviceActive) return;
          const disabled = !(ctx.enabledFor('desktop') || ctx.enabledFor('remote'));
          void sessions
            .reap(readIdleMs(), disabled)
            .then((n) => {
              if (n > 0) ctx.broadcast({ t: 'changed', kind: 'sessions' });
            })
            .finally(() => scheduleReap());
        }, delay);
        reapTimer.unref?.();
      };

      ctx.service('sessions', async (signal) => {
        serviceActive = true;
        const unsubSettings = ctx.settings.onChange((changes) => {
          if (!serviceActive) return;
          if (changes.some((ch) => ch.key === 'plugins.databases.enabled')) {
            if (!(ctx.enabledFor('desktop') || ctx.enabledFor('remote'))) {
              void sessions.reap(readIdleMs(), true).finally(() => scheduleReap());
              return;
            }
          }
          if (changes.some((ch) => ch.key === 'databases.sessionIdle')) {
            scheduleReap();
          }
        });
        scheduleReap();
        await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));
        serviceActive = false;
        clearReapTimer();
        unsubSettings();
        await sessions.closeAll();
        store.close();
      });

      if (store.metaFile || store.credentialsFile) {
        ctx.service('files', (signal) =>
          watchFiles(signal, [store.metaFile, store.credentialsFile].filter(Boolean), () => {
            if (store.reload()) ctx.broadcast({ t: 'changed', kind: 'connections' });
          }),
        );
      }

      const runWithConnection = async <T>(
        connId: string,
        fn: (driver: DbDriver, summary: DbConnectionSummary) => Promise<T>,
      ): Promise<T> => {
        const { summary, credentials } = store.resolve(connId);
        const disposePassword = credentials.password ? defaultRedactor.register(credentials.password, `db:${connId}`) : undefined;
        try {
          return await sessions.withSession(
            connId,
            summary.engine,
            () => openDriver(summary, credentials),
            (driver) => fn(driver, summary),
            disposePassword,
          );
        } finally {
          scheduleReap();
        }
      };

      // ---- External database connection management & browsing (/api/p/databases/*) ----

      ctx.api.get('/connections', (c) =>
        json(c, {
          connections: store.list(),
          sessions: sessions.list(),
          maxSessions: readMaxSessions(),
        }),
      );

      ctx.api.post('/connections', ctx.mutating('connection_create'), jsonBody(createConnectionSchema, { limit: MAX_BODY }), (c) => {
        const input = c.req.valid('json');
        const created = store.create(input);
        // Never audit passwords, TLS keys, or raw connection strings.
        Object.assign(c.var.audit, {
          connId: created.id,
          engine: created.engine,
          host: created.host,
          port: created.port,
          readOnly: created.readOnly,
        });
        ctx.broadcast({ t: 'changed', kind: 'connections' });
        return json(c, { connection: created }, 201);
      });

      ctx.api.patch(
        '/connections/:connId',
        ctx.mutating('connection_update'),
        jsonBody(updateConnectionSchema, { limit: MAX_BODY }),
        async (c) => {
          const connId = parseConnId(c.req.param('connId'));
          const patch = c.req.valid('json');
          const updated = store.update(connId, patch);
          await sessions.close(connId);
          scheduleReap();
          Object.assign(c.var.audit, {
            connId: updated.id,
            engine: updated.engine,
            host: updated.host,
            port: updated.port,
            readOnly: updated.readOnly,
          });
          ctx.broadcast({ t: 'changed', kind: 'connections' });
          return json(c, { connection: updated });
        },
      );

      ctx.api.delete('/connections/:connId', ctx.mutating('connection_delete'), async (c) => {
        const connId = parseConnId(c.req.param('connId'));
        await sessions.close(connId);
        scheduleReap();
        if (!store.delete(connId)) throw new Fail('not_found', 404, 'unknown database connection');
        c.var.audit.connId = connId;
        ctx.broadcast({ t: 'changed', kind: 'connections' });
        return json(c, { ok: true });
      });

      ctx.api.post('/connections/:connId/test', ctx.mutating('connection_test'), async (c) => {
        const connId = parseConnId(c.req.param('connId'));
        const { summary, credentials } = store.resolve(connId);
        const disposePassword = credentials.password ? defaultRedactor.register(credentials.password, `db:${connId}`) : undefined;
        Object.assign(c.var.audit, { connId, engine: summary.engine });
        const start = Date.now();
        try {
          const driver = await openDriver(summary, credentials);
          try {
            await driver.ping(c.req.raw.signal);
            return json(c, { ok: true, latencyMs: Date.now() - start });
          } finally {
            await driver.close().catch(() => {});
          }
        } finally {
          disposePassword?.();
        }
      });

      ctx.api.delete('/connections/:connId/session', ctx.mutating('session_close'), async (c) => {
        const connId = parseConnId(c.req.param('connId'));
        c.var.audit.connId = connId;
        const closed = await sessions.close(connId);
        scheduleReap();
        if (closed) ctx.broadcast({ t: 'changed', kind: 'sessions', sessionId: connId });
        return json(c, { ok: true, closed });
      });

      ctx.api.get('/connections/:connId/schema', async (c) => {
        const connId = parseConnId(c.req.param('connId'));
        const res = await runWithConnection(connId, (driver) => driver.schema(c.req.raw.signal));
        return json(c, res);
      });

      ctx.api.get('/connections/:connId/rows', async (c) => {
        const connId = parseConnId(c.req.param('connId'));
        const query = parseRowsQueryParams(new URL(c.req.url).searchParams);
        const res = await runWithConnection(connId, (driver) => driver.queryRows(query, c.req.raw.signal));
        return json(c, res);
      });

      ctx.api.post('/connections/:connId/cell', jsonBody(fetchCellBodySchema, { limit: MAX_BODY }), async (c) => {
        const connId = parseConnId(c.req.param('connId'));
        const body = c.req.valid('json');
        const maxBytes = body.download ? MAX_CELL_EXPORT_BYTES : MAX_CELL_FULL_BYTES;
        const res = await runWithConnection(connId, (driver) =>
          driver.fetchCell(
            {
              ...(body.schema ? { schema: body.schema } : {}),
              table: body.table,
              key: body.key,
              column: body.column,
              maxBytes,
            },
            c.req.raw.signal,
          ),
        );
        if (body.download) return cellDownloadResponse(body.table, body.column, res);
        return json(c, res);
      });

      ctx.api.post(
        '/connections/:connId/rows',
        ctx.mutating('row_insert'),
        jsonBody(insertRowBodySchema, { limit: MAX_ROW_BODY }),
        async (c) => {
          const connId = parseConnId(c.req.param('connId'));
          const body = c.req.valid('json');
          Object.assign(c.var.audit, { connId, table: body.table, ...(body.schema ? { schema: body.schema } : {}) });
          const res = await runWithConnection(connId, (driver) => driver.insertRow(body, c.req.raw.signal));
          ctx.broadcast({ t: 'changed', kind: 'table', sessionId: connId, table: body.table });
          return json(c, res, 201);
        },
      );

      ctx.api.patch(
        '/connections/:connId/rows',
        ctx.mutating('row_update'),
        jsonBody(updateRowBodySchema, { limit: MAX_ROW_BODY }),
        async (c) => {
          const connId = parseConnId(c.req.param('connId'));
          const body = c.req.valid('json');
          Object.assign(c.var.audit, { connId, table: body.table, ...(body.schema ? { schema: body.schema } : {}) });
          const res = await runWithConnection(connId, (driver) => driver.updateRow(body, c.req.raw.signal));
          ctx.broadcast({ t: 'changed', kind: 'table', sessionId: connId, table: body.table });
          return json(c, res);
        },
      );

      ctx.api.post(
        '/connections/:connId/rows/delete',
        ctx.mutating('row_delete'),
        jsonBody(deleteRowBodySchema, { limit: MAX_BODY }),
        async (c) => {
          const connId = parseConnId(c.req.param('connId'));
          const body = c.req.valid('json');
          Object.assign(c.var.audit, { connId, table: body.table, ...(body.schema ? { schema: body.schema } : {}) });
          const res = await runWithConnection(connId, (driver) => driver.deleteRow(body, c.req.raw.signal));
          ctx.broadcast({ t: 'changed', kind: 'table', sessionId: connId, table: body.table });
          return json(c, res);
        },
      );

      // Several rows (at most a page's) in one transaction: all or none. The
      // audit says how many, never which.
      ctx.api.post(
        '/connections/:connId/rows/delete-many',
        ctx.mutating('rows_delete'),
        jsonBody(deleteRowsBodySchema, { limit: MAX_DELETE_BODY }),
        async (c) => {
          const connId = parseConnId(c.req.param('connId'));
          const body = c.req.valid('json');
          Object.assign(c.var.audit, {
            connId,
            table: body.table,
            ...(body.schema ? { schema: body.schema } : {}),
            rows: body.rows.length,
          });
          const res = await runWithConnection(connId, (driver) => driver.deleteRows(body, c.req.raw.signal));
          ctx.broadcast({ t: 'changed', kind: 'table', sessionId: connId, table: body.table });
          return json(c, res);
        },
      );

      // ---- Machine-scoped SQLite endpoints (/api/m/:id/p/databases/sqlite/*) ----

      ctx.machineApi.get('/sqlite/schema', async (c) => {
        const q = new URL(c.req.url).searchParams;
        const path = parseSqlitePathQuery(q);
        assertLocalHubPathAllowed({
          machine: c.var.machine,
          level: c.var.level,
          action: 'read',
          paths: [path],
          settingsPath: ctx.settings.path,
        });
        try {
          const res = await ctx.call(c.var.machine, databasesProtocol, 'schema', { path, allowWrite: false }, { signal: c.req.raw.signal });
          return json(c, res);
        } catch (e) {
          mapMachineError(e);
        }
      });

      ctx.machineApi.get('/sqlite/rows', async (c) => {
        const q = new URL(c.req.url).searchParams;
        const path = parseSqlitePathQuery(q);
        const query = parseRowsQueryParams(q);
        assertLocalHubPathAllowed({
          machine: c.var.machine,
          level: c.var.level,
          action: 'read',
          paths: [path],
          settingsPath: ctx.settings.path,
        });
        try {
          const res = await ctx.call(
            c.var.machine,
            databasesProtocol,
            'rows',
            {
              path,
              table: query.table,
              ...(query.page !== undefined ? { page: query.page } : {}),
              ...(query.pageSize !== undefined ? { pageSize: query.pageSize } : {}),
              ...(query.filters ? { filters: query.filters } : {}),
              ...(query.sort ? { sort: query.sort } : {}),
              allowWrite: false,
            },
            { signal: c.req.raw.signal },
          );
          return json(c, res);
        } catch (e) {
          mapMachineError(e);
        }
      });

      ctx.machineApi.post('/sqlite/cell', jsonBody(sqliteFetchCellBodySchema, { limit: MAX_BODY }), async (c) => {
        const body = c.req.valid('json');
        assertLocalHubPathAllowed({
          machine: c.var.machine,
          level: c.var.level,
          action: 'read',
          paths: [body.path],
          settingsPath: ctx.settings.path,
        });
        const maxBytes = body.download ? MAX_CELL_EXPORT_BYTES : MAX_CELL_FULL_BYTES;
        try {
          const res = await ctx.call(
            c.var.machine,
            databasesProtocol,
            'cell',
            {
              path: body.path,
              table: body.table,
              key: body.key,
              column: body.column,
              maxBytes,
            },
            { signal: c.req.raw.signal },
          );
          if (body.download) return cellDownloadResponse(body.table, body.column, res);
          return json(c, res);
        } catch (e) {
          if (e instanceof Fail && e.code === 'bad_params' && /unknown action/.test(e.message)) {
            throw new Fail('outdated', 400, "the machine's node does not support single-cell fetch");
          }
          mapMachineError(e);
        }
      });

      ctx.machineApi.post(
        '/sqlite/rows',
        ctx.mutating('sqlite_insert'),
        jsonBody(sqliteInsertBodySchema, { limit: MAX_ROW_BODY }),
        async (c) => {
          const body = c.req.valid('json');
          Object.assign(c.var.audit, { path: body.path, table: body.table });
          assertLocalHubPathAllowed({
            machine: c.var.machine,
            level: c.var.level,
            action: 'write',
            paths: [body.path],
            settingsPath: ctx.settings.path,
          });
          if (body.allowWrite !== true) {
            throw new Fail('read_only', 403, 'SQLite editing must be explicitly enabled');
          }
          try {
            const res = await ctx.call(c.var.machine, databasesProtocol, 'insert', body, { signal: c.req.raw.signal });
            ctx.broadcast({ t: 'changed', kind: 'table', table: body.table }, c.var.machine.id);
            return json(c, res, 201);
          } catch (e) {
            mapMachineError(e);
          }
        },
      );

      ctx.machineApi.patch(
        '/sqlite/rows',
        ctx.mutating('sqlite_update'),
        jsonBody(sqliteUpdateBodySchema, { limit: MAX_ROW_BODY }),
        async (c) => {
          const body = c.req.valid('json');
          Object.assign(c.var.audit, { path: body.path, table: body.table });
          assertLocalHubPathAllowed({
            machine: c.var.machine,
            level: c.var.level,
            action: 'write',
            paths: [body.path],
            settingsPath: ctx.settings.path,
          });
          if (body.allowWrite !== true) {
            throw new Fail('read_only', 403, 'SQLite editing must be explicitly enabled');
          }
          try {
            const res = await ctx.call(c.var.machine, databasesProtocol, 'update', body, { signal: c.req.raw.signal });
            ctx.broadcast({ t: 'changed', kind: 'table', table: body.table }, c.var.machine.id);
            return json(c, res);
          } catch (e) {
            mapMachineError(e);
          }
        },
      );

      ctx.machineApi.post(
        '/sqlite/rows/delete',
        ctx.mutating('sqlite_delete'),
        jsonBody(sqliteDeleteBodySchema, { limit: MAX_BODY }),
        async (c) => {
          const body = c.req.valid('json');
          Object.assign(c.var.audit, { path: body.path, table: body.table });
          assertLocalHubPathAllowed({
            machine: c.var.machine,
            level: c.var.level,
            action: 'write',
            paths: [body.path],
            settingsPath: ctx.settings.path,
          });
          if (body.allowWrite !== true) {
            throw new Fail('read_only', 403, 'SQLite editing must be explicitly enabled');
          }
          try {
            const res = await ctx.call(c.var.machine, databasesProtocol, 'delete', body, { signal: c.req.raw.signal });
            ctx.broadcast({ t: 'changed', kind: 'table', table: body.table }, c.var.machine.id);
            return json(c, res);
          } catch (e) {
            mapMachineError(e);
          }
        },
      );

      ctx.machineApi.post(
        '/sqlite/rows/delete-many',
        ctx.mutating('sqlite_rows_delete'),
        jsonBody(sqliteDeleteRowsBodySchema, { limit: MAX_DELETE_BODY }),
        async (c) => {
          const body = c.req.valid('json');
          Object.assign(c.var.audit, { path: body.path, table: body.table, rows: body.rows.length });
          assertLocalHubPathAllowed({
            machine: c.var.machine,
            level: c.var.level,
            action: 'write',
            paths: [body.path],
            settingsPath: ctx.settings.path,
          });
          if (body.allowWrite !== true) {
            throw new Fail('read_only', 403, 'SQLite editing must be explicitly enabled');
          }
          try {
            const res = await ctx.call(c.var.machine, databasesProtocol, 'deleteMany', body, { signal: c.req.raw.signal });
            ctx.broadcast({ t: 'changed', kind: 'table', table: body.table }, c.var.machine.id);
            return json(c, res);
          } catch (e) {
            // A node of an earlier release, until one of this build takes over.
            if (e instanceof Fail && e.code === 'bad_params' && /unknown action/.test(e.message))
              throw new Fail('outdated', 400, "the machine's node does not delete several rows at once");
            mapMachineError(e);
          }
        },
      );

      ctx.machineApi.delete('/sqlite/session', ctx.mutating('sqlite_close'), async (c) => {
        const path = parseSqlitePathQuery(new URL(c.req.url).searchParams);
        c.var.audit.path = path;
        assertLocalHubPathAllowed({
          machine: c.var.machine,
          level: c.var.level,
          action: 'read',
          paths: [path],
          settingsPath: ctx.settings.path,
        });
        try {
          const res = await ctx.call(c.var.machine, databasesProtocol, 'close', { path }, { signal: c.req.raw.signal });
          ctx.broadcast({ t: 'changed', kind: 'sessions' }, c.var.machine.id);
          return json(c, { ok: true, ...res });
        } catch (e) {
          mapMachineError(e);
        }
      });
    },
  });

  return Object.assign(def, {
    store: () => storeRef,
    sessions: () => sessionsRef,
    hasReapTimer: () => hasReapTimerRef(),
  });
}
