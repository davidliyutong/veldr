// Shared types, limits, Zod schemas, error classes and JSON-safe value
// normalization for the Database Viewer feature (PLAN.md §11.2).
import { z } from 'zod';
import { Fail } from '#kernel/fail.ts';

export const REMOTE_ENGINES = ['postgres', 'mysql', 'mongodb'] as const;
export type RemoteEngine = (typeof REMOTE_ENGINES)[number];

export const ENGINES = ['postgres', 'mysql', 'mongodb', 'sqlite'] as const;
export type DbEngine = (typeof ENGINES)[number];

export const DEFAULT_PORTS: Readonly<Record<RemoteEngine, number>> = {
  postgres: 5432,
  mysql: 3306,
  mongodb: 27017,
};

export const FILTER_OPS = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'is_null', 'is_not_null'] as const;
export type FilterOp = (typeof FILTER_OPS)[number];

/** Maximum saved database connections per Hub namespace. */
export const MAX_CONNECTIONS = 128;
/** Maximum length of a connection display name. */
export const MAX_NAME_LEN = 128;
/** Maximum length of a hostname. */
export const MAX_HOST_LEN = 255;
/** Maximum length of a SQL/MongoDB identifier. */
export const MAX_IDENT_LEN = 128;
/** Maximum length of a database or username field. */
export const MAX_FIELD_LEN = 256;
/** Maximum length of a stored password or TLS CA string. */
export const MAX_SECRET_LEN = 65_536;
/** Row pagination bounds. */
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
export const MAX_PAGE = 100_000;
/** Query complexity bounds. */
export const MAX_FILTERS = 20;
export const MAX_SORTS = 5;
export const MAX_ROW_FIELDS = 256;
/** Request JSON body cap (1 MiB). */
export const MAX_BODY = 1 << 20;
/** The most rows one delete of several removes: a page's. */
export const MAX_DELETE_ROWS = MAX_PAGE_SIZE;
/** A delete of several rows carries each row's snapshot: up to a page of
 * them (8 MiB). */
export const MAX_DELETE_BODY = 8 << 20;
/** Synthetic rowid column name for SQLite tables without an explicit primary key. */
export const SQLITE_ROWID_COL = '__rowid__';

export const CONN_ID_RE = /^db_[0-9a-f]{16}$/;
const NO_CTRL_RE = /^[^\u0000-\u001f\u007f]*$/;

/** Connection metadata safe to return to UI clients (never holds secrets or DSNs). */
export interface DbConnectionSummary {
  id: string;
  name: string;
  engine: RemoteEngine;
  host: string;
  port: number;
  database: string;
  username: string;
  ssl: boolean;
  hasPassword: boolean;
  readOnly: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Secret material encrypted at rest with the Hub key. */
export interface DbCredentials {
  password?: string;
  authSource?: string;
  tlsCa?: string;
}

export interface DbColumn {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  defaultValue?: string | null;
}

export interface DbObject {
  schema?: string;
  name: string;
  kind: 'table' | 'view' | 'collection';
  columns?: DbColumn[];
  rowCountEstimate?: number;
}

export interface DbSchemaResult {
  engine: DbEngine;
  database: string;
  readOnly: boolean;
  objects: DbObject[];
}

export interface RowFilter {
  column: string;
  op: FilterOp;
  value?: unknown;
}

export interface RowSort {
  column: string;
  dir: 'asc' | 'desc';
}

export interface QueryRowsInput {
  schema?: string;
  table: string;
  page?: number;
  pageSize?: number;
  filters?: RowFilter[];
  sort?: RowSort[];
}

export interface QueryRowsResult {
  columns: DbColumn[];
  rows: Record<string, unknown>[];
  page: number;
  pageSize: number;
  total: number | null;
  hasMore: boolean;
  primaryKeys: string[];
  readOnly: boolean;
}

export interface InsertRowInput {
  schema?: string;
  table: string;
  values: Record<string, unknown>;
}

export interface InsertRowResult {
  inserted: number;
  row?: Record<string, unknown>;
}

export interface UpdateRowInput {
  schema?: string;
  table: string;
  key: Record<string, unknown>;
  original: Record<string, unknown>;
  changes: Record<string, unknown>;
}

export interface UpdateRowResult {
  updated: number;
  row?: Record<string, unknown>;
}

export interface DeleteRowInput {
  schema?: string;
  table: string;
  key: Record<string, unknown>;
  original: Record<string, unknown>;
}

export interface DeleteRowResult {
  deleted: number;
}

/** Rows to delete together, each by its key and as it was read. */
export interface DeleteRowsInput {
  schema?: string;
  table: string;
  rows: { key: Record<string, unknown>; original: Record<string, unknown> }[];
}

/** Uniform adapter interface implemented by Postgres, MySQL, MongoDB and SQLite drivers. */
export interface DbDriver {
  readonly engine: DbEngine;
  readonly readOnly: boolean;
  ping(signal?: AbortSignal): Promise<void>;
  schema(signal?: AbortSignal): Promise<DbSchemaResult>;
  queryRows(input: QueryRowsInput, signal?: AbortSignal): Promise<QueryRowsResult>;
  insertRow(input: InsertRowInput, signal?: AbortSignal): Promise<InsertRowResult>;
  updateRow(input: UpdateRowInput, signal?: AbortSignal): Promise<UpdateRowResult>;
  deleteRow(input: DeleteRowInput, signal?: AbortSignal): Promise<DeleteRowResult>;
  /** Deletes every row or none: each by its key, checked against its
   * snapshot as deleteRow checks one (409 conflict, 409 ambiguous_row). */
  deleteRows(input: DeleteRowsInput, signal?: AbortSignal): Promise<DeleteRowResult>;
  close(): Promise<void>;
}

/** Returned with HTTP 409 when an optimistic concurrency check detects that
 * the target row changed or was deleted between load and write. */
export class ConflictFail extends Fail {
  readonly current: Record<string, unknown> | null;

  constructor(current: Record<string, unknown> | null, message = 'row was modified or deleted concurrently') {
    super('conflict', 409, message);
    this.current = current;
  }

  override body(): { error: string; message: string; current: Record<string, unknown> | null } {
    return { ...super.body(), current: this.current };
  }
}

/** The codes of failures the database reported about what the user asked
 * of it. */
export const QueryFailCode = {
  /** A change a constraint of the table refused (409). */
  Constraint: 'constraint',
  /** A read or change the database could not run (400). */
  QueryFailed: 'query_failed',
} as const;
export type QueryFailCode = (typeof QueryFailCode)[keyof typeof QueryFailCode];

/** A failure a database engine reported (the drivers' map*Error): its
 * message, sanitized and bounded (sanitizeDbError), is the answer's
 * `detail` too, external text the UI shows as it is after the code's text
 * ("UNIQUE constraint failed: users.email", "no such column: x", a
 * server's refusal of the sign-in). The failures of the plugin's own
 * checks carry none: their messages are the log's. */
export class EngineFail extends Fail {
  constructor(code: string, status: number, detail: string) {
    super(code, status, detail || code, { detail });
  }
}

/** The failure f of an engine's error as the hub answers it. */
export const engineFail = (f: Fail): EngineFail => new EngineFail(f.code, f.status, f.message);

/** Returned with HTTP 409 when a single-row update or delete matched more than
 * one row: the driver rolls the write back, so nothing changed. */
export function ambiguousRowFail(rows: number): Fail {
  return new Fail('ambiguous_row', 409, `the row's key matched ${rows} rows; nothing was changed`);
}

const cleanString = (max: number) => z.string().max(max).regex(NO_CTRL_RE, 'control characters are not allowed');

export const hostSchema = cleanString(MAX_HOST_LEN)
  .trim()
  .min(1, 'host is required')
  .refine((s) => !/\s/.test(s) && !s.includes('://') && !s.includes('@') && !s.includes('/'), 'host must be a hostname or IP address');

export const createConnectionSchema = z.object({
  name: cleanString(MAX_NAME_LEN).trim().min(1, 'name is required'),
  engine: z.enum(REMOTE_ENGINES),
  host: hostSchema,
  port: z.number().int().min(1).max(65535).optional(),
  database: cleanString(MAX_FIELD_LEN).trim().max(MAX_FIELD_LEN).default(''),
  username: cleanString(MAX_FIELD_LEN).trim().max(MAX_FIELD_LEN).default(''),
  password: z.string().max(MAX_SECRET_LEN).optional(),
  authSource: cleanString(MAX_FIELD_LEN).trim().optional(),
  tlsCa: z.string().max(MAX_SECRET_LEN).optional(),
  ssl: z.boolean().default(false),
  readOnly: z.boolean().default(false),
});
export type CreateConnectionInput = z.output<typeof createConnectionSchema>;

export const updateConnectionSchema = z.object({
  name: cleanString(MAX_NAME_LEN).trim().min(1).optional(),
  engine: z.enum(REMOTE_ENGINES).optional(),
  host: hostSchema.optional(),
  port: z.number().int().min(1).max(65535).optional(),
  database: cleanString(MAX_FIELD_LEN).trim().optional(),
  username: cleanString(MAX_FIELD_LEN).trim().optional(),
  /** Pass a string to set/replace password, null to clear it, or omit to keep unchanged
   * (changing engine/host/port without providing a new password clears the old secret). */
  password: z.string().max(MAX_SECRET_LEN).nullable().optional(),
  authSource: cleanString(MAX_FIELD_LEN).trim().nullable().optional(),
  tlsCa: z.string().max(MAX_SECRET_LEN).nullable().optional(),
  ssl: z.boolean().optional(),
  readOnly: z.boolean().optional(),
});
export type UpdateConnectionInput = z.output<typeof updateConnectionSchema>;

export const rowFilterSchema = z.object({
  column: cleanString(MAX_IDENT_LEN).min(1),
  op: z.enum(FILTER_OPS),
  value: z.unknown().optional(),
});

export const rowSortSchema = z.object({
  column: cleanString(MAX_IDENT_LEN).min(1),
  dir: z.enum(['asc', 'desc']),
});

export const rowRecordSchema = z
  .record(z.string().min(1).max(MAX_IDENT_LEN), z.unknown())
  .refine((r) => Object.keys(r).length <= MAX_ROW_FIELDS, `at most ${MAX_ROW_FIELDS} fields per row`);

export const insertRowBodySchema = z.object({
  schema: cleanString(MAX_IDENT_LEN).optional(),
  table: cleanString(MAX_IDENT_LEN).min(1),
  values: rowRecordSchema,
});

export const updateRowBodySchema = z.object({
  schema: cleanString(MAX_IDENT_LEN).optional(),
  table: cleanString(MAX_IDENT_LEN).min(1),
  key: rowRecordSchema,
  original: rowRecordSchema,
  changes: rowRecordSchema,
});

export const deleteRowBodySchema = z.object({
  schema: cleanString(MAX_IDENT_LEN).optional(),
  table: cleanString(MAX_IDENT_LEN).min(1),
  key: rowRecordSchema,
  original: rowRecordSchema,
});

/** Rows to delete together: 1 to MAX_DELETE_ROWS, each named once. */
export const deleteRowsSchema = z
  .array(z.object({ key: rowRecordSchema, original: rowRecordSchema }))
  .min(1)
  .max(MAX_DELETE_ROWS)
  .refine((rows) => new Set(rows.map((r) => JSON.stringify(r.key))).size === rows.length, 'a row is named twice');

export const deleteRowsBodySchema = z.object({
  schema: cleanString(MAX_IDENT_LEN).optional(),
  table: cleanString(MAX_IDENT_LEN).min(1),
  rows: deleteRowsSchema,
});

export const sqlitePathSchema = z
  .string()
  .min(1, 'path is required')
  .max(4096)
  .refine((s) => !s.includes('\0'), 'invalid path');

export const sqliteInsertBodySchema = z.object({
  path: sqlitePathSchema,
  table: cleanString(MAX_IDENT_LEN).min(1),
  values: rowRecordSchema,
  allowWrite: z.boolean().default(false),
});

export const sqliteUpdateBodySchema = z.object({
  path: sqlitePathSchema,
  table: cleanString(MAX_IDENT_LEN).min(1),
  key: rowRecordSchema,
  original: rowRecordSchema,
  changes: rowRecordSchema,
  allowWrite: z.boolean().default(false),
});

export const sqliteDeleteBodySchema = z.object({
  path: sqlitePathSchema,
  table: cleanString(MAX_IDENT_LEN).min(1),
  key: rowRecordSchema,
  original: rowRecordSchema,
  allowWrite: z.boolean().default(false),
});

export const sqliteDeleteRowsBodySchema = z.object({
  path: sqlitePathSchema,
  table: cleanString(MAX_IDENT_LEN).min(1),
  rows: deleteRowsSchema,
  allowWrite: z.boolean().default(false),
});

/** Tagged wire encoding for binary blobs so byte columns survive JSON round-trips. */
export interface BytesTag {
  $type: 'bytes';
  base64: string;
}

export function isBytesTag(v: unknown): v is BytesTag {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as Record<string, unknown>).$type === 'bytes' &&
    typeof (v as Record<string, unknown>).base64 === 'string' &&
    Object.keys(v).length === 2
  );
}

/** Tagged wire encoding for MongoDB ObjectId values. */
export interface OidTag {
  $oid: string;
}

export function isOidTag(v: unknown): v is OidTag {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as Record<string, unknown>).$oid === 'string' &&
    /^[0-9a-fA-F]{24}$/.test((v as Record<string, unknown>).$oid as string) &&
    Object.keys(v).length === 1
  );
}

/** Converts a driver cell value into a JSON-safe representation. */
export function normalizeValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') {
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : v.toString();
  }
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
    return { $type: 'bytes', base64: Buffer.from(v).toString('base64') } satisfies BytesTag;
  }
  if (typeof v === 'object') {
    // MongoDB BSON ObjectId / Binary / Decimal128 / Long duck-typing (avoids importing mongodb in shared types).
    const bs = v as { _bsontype?: string; toHexString?: () => string; toString?: () => string; buffer?: Uint8Array };
    if (bs._bsontype === 'ObjectId' && typeof bs.toHexString === 'function') {
      return { $oid: bs.toHexString() } satisfies OidTag;
    }
    if (bs._bsontype === 'Binary' && bs.buffer instanceof Uint8Array) {
      return { $type: 'bytes', base64: Buffer.from(bs.buffer).toString('base64') } satisfies BytesTag;
    }
    if ((bs._bsontype === 'Decimal128' || bs._bsontype === 'Long') && typeof bs.toString === 'function') {
      return bs.toString();
    }
    if (Array.isArray(v)) return v.map(normalizeValue);
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = normalizeValue(val);
    return out;
  }
  return v;
}

export function normalizeRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = normalizeValue(v);
  return out;
}

/** Decodes JSON wire values for SQL parameters (turning BytesTag back into Buffer). */
export function coerceSqlParam(v: unknown): unknown {
  if (v === undefined) return null;
  if (isBytesTag(v)) return Buffer.from(v.base64, 'base64');
  return v;
}

/** Strips URI credentials (scheme://user:pass@host) and caps length before
 * returning or logging database driver errors. */
export function sanitizeDbError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const redacted = raw.replace(/([a-z][a-z0-9+.-]*:\/\/)([^@\s/]+)@/gi, '$1***@');
  return redacted.length > 512 ? redacted.slice(0, 512) + '…' : redacted;
}
