// Shared types, limits, Zod schemas, error classes and JSON-safe value
// normalization for the Database Viewer feature (PLAN.md §11.2).
import { createHash } from 'node:crypto';
import { z } from '../../../backend/shared/vendor/zod.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import { defaultRedactor } from '../../../backend/shared/lib/redact.ts';

import {
  REMOTE_ENGINES,
  FILTER_OPS,
  MAX_IDENT_LEN,
  MAX_PAGE_SIZE,
  ColumnWriteMode,
  WriteDenyReason,
  type DbEngine,
  type DbColumn,
  type DbSchemaResult,
  type QueryRowsInput,
  type QueryRowsResult,
  type TableWriteCapabilities,
  type WriteOp,
} from './contract.ts';
export {
  ALLOW_WRITE,
  buildTableCapabilities,
  ColumnWriteMode,
  denyWrite,
  effectiveTableCapabilities,
  REMOTE_ENGINES,
  ENGINES,
  DEFAULT_PORTS,
  FILTER_OPS,
  MAX_IDENT_LEN,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  MAX_PAGE,
  MAX_FILTERS,
  MAX_SORTS,
  MAX_QUERY_PARAM_BYTES,
  parseSignedInt64,
  SQLITE_ROWID_COL,
  WriteDenyReason,
  WriteWarning,
  type FilterOp,
  type DbEngine,
  type RemoteEngine,
  type DbColumn,
  type DbObject,
  type DbConnectionSummary,
  type DbSchemaResult,
  type RowFilter,
  type RowSort,
  type QueryRowsInput,
  type QueryRowsResult,
  type SqliteEdit,
  type SqliteFile,
  type TableWriteCapabilities,
  type WriteCapability,
  type WriteOp,
} from './contract.ts';

/** Maximum saved database connections per Hub namespace. */
export const MAX_CONNECTIONS = 128;
/** Maximum length of a connection display name. */
export const MAX_NAME_LEN = 128;
/** Maximum length of a hostname. */
export const MAX_HOST_LEN = 255;
/** Maximum length of a database or username field. */
export const MAX_FIELD_LEN = 256;
/** Maximum length of a stored password or TLS CA string. */
export const MAX_SECRET_LEN = 65_536;
export const MAX_ROW_FIELDS = 256;
/** Request JSON body cap (1 MiB). */
export const MAX_BODY = 1 << 20;
/** Single-row insert/update JSON body cap (8 MiB, accommodating loaded large cells). */
export const MAX_ROW_BODY = 8 << 20;
/** The most rows one delete of several removes: a page's. */
export const MAX_DELETE_ROWS = MAX_PAGE_SIZE;
/** A delete of several rows carries each row's snapshot: up to a page of
 * them (8 MiB). */
export const MAX_DELETE_BODY = 8 << 20;
/** Maximum raw/UTF-8 byte length of a single cell returned inline in queryRows (64 KiB). */
export const MAX_CELL_PREVIEW_BYTES = 64 * 1024;
/** Preview prefix byte length included in a TruncatedCell stub. */
export const CELL_PREVIEW_SNIPPET_BYTES = 1024;
/** Maximum total serialized JSON byte length of a queryRows response (16 MiB). */
export const MAX_ROWS_RESPONSE_BYTES = 16 * 1024 * 1024;
/** Maximum raw byte length for on-demand single-cell full JSON fetch (4 MiB). */
export const MAX_CELL_FULL_BYTES = 4 * 1024 * 1024;
/** Maximum raw byte length for on-demand single-cell streaming export (16 MiB). */
export const MAX_CELL_EXPORT_BYTES = 16 * 1024 * 1024;

export const CONN_ID_RE = /^db_[0-9a-f]{16}$/;
const NO_CTRL_RE = /^[^\u0000-\u001f\u007f]*$/;

/** Secret material encrypted at rest with the Hub key. */
export interface DbCredentials {
  password?: string;
  authSource?: string;
  tlsCa?: string;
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

export interface FetchCellInput {
  schema?: string;
  table: string;
  key: Record<string, unknown>;
  column: string;
  maxBytes?: number;
}

export type CellValueKind = 'text' | 'bytes' | 'json' | 'null' | 'primitive';

export interface FetchCellResult {
  value: unknown;
  byteLength: number;
  sha256: string;
  kind: CellValueKind;
}

/** Uniform adapter interface implemented by Postgres, MySQL, MongoDB and SQLite drivers. */
export interface DbDriver {
  readonly engine: DbEngine;
  readonly readOnly: boolean;
  ping(signal?: AbortSignal): Promise<void>;
  schema(signal?: AbortSignal): Promise<DbSchemaResult>;
  queryRows(input: QueryRowsInput, signal?: AbortSignal): Promise<QueryRowsResult>;
  /** Reads a single cell's full value by unique key on demand (bounded by maxBytes). */
  fetchCell(input: FetchCellInput, signal?: AbortSignal): Promise<FetchCellResult>;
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

export const fetchCellBodySchema = z.object({
  schema: cleanString(MAX_IDENT_LEN).optional(),
  table: cleanString(MAX_IDENT_LEN).min(1),
  key: rowRecordSchema,
  column: cleanString(MAX_IDENT_LEN).min(1),
  download: z.boolean().optional(),
});

export const sqlitePathSchema = z
  .string()
  .min(1, 'path is required')
  .max(4096)
  .refine((s) => !s.includes('\0'), 'invalid path');

export const sqliteFileSchema = z.object({ path: sqlitePathSchema, fileId: cleanString(128).min(1) });
const sqliteWriteBody = sqliteFileSchema.extend({
  table: cleanString(MAX_IDENT_LEN).min(1),
  allowWrite: z.boolean().default(false),
});

export const sqliteInsertBodySchema = sqliteWriteBody.extend({ values: rowRecordSchema });
export const sqliteUpdateBodySchema = sqliteWriteBody.extend({
  key: rowRecordSchema,
  original: rowRecordSchema,
  changes: rowRecordSchema,
});
export const sqliteDeleteBodySchema = sqliteWriteBody.extend({ key: rowRecordSchema, original: rowRecordSchema });
export const sqliteDeleteRowsBodySchema = sqliteWriteBody.extend({ rows: deleteRowsSchema });

export const sqliteFetchCellBodySchema = z.object({
  path: sqlitePathSchema,
  table: cleanString(MAX_IDENT_LEN).min(1),
  key: rowRecordSchema,
  column: cleanString(MAX_IDENT_LEN).min(1),
  download: z.boolean().optional(),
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

/** Tagged wire encoding for MongoDB BSON Date values (preserves Date vs string). */
export interface DateTag {
  $type: 'date';
  value: string;
}

export function isDateTag(v: unknown): v is DateTag {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as Record<string, unknown>).$type === 'date' &&
    typeof (v as Record<string, unknown>).value === 'string' &&
    Object.keys(v).length === 2
  );
}

/** Tagged wire encoding for MongoDB BSON Decimal128 values (preserves exact decimal type). */
export interface Decimal128Tag {
  $type: 'decimal128';
  value: string;
}

export function isDecimal128Tag(v: unknown): v is Decimal128Tag {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as Record<string, unknown>).$type === 'decimal128' &&
    typeof (v as Record<string, unknown>).value === 'string' &&
    Object.keys(v).length === 2
  );
}

/** Tagged wire encoding for MongoDB BSON Long (64-bit integer) values. */
export interface LongTag {
  $type: 'long';
  value: string;
}

export function isLongTag(v: unknown): v is LongTag {
  return (
    typeof v === 'object' &&
    v !== null &&
    (v as Record<string, unknown>).$type === 'long' &&
    typeof (v as Record<string, unknown>).value === 'string' &&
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

/** Wire stub returned when a cell exceeds MAX_CELL_PREVIEW_BYTES (or the page
 * response byte budget). Carrying sha256 + byteLength lets UPDATE/DELETE verify
 * the cell inside the transaction without shipping the full value. */
export interface TruncatedCell {
  truncated: true;
  byteLength: number;
  sha256: string;
  preview: string;
}

/** Digest reference sent in `original` for a truncated column during UPDATE/DELETE. */
export interface TruncatedRef {
  truncated: true;
  byteLength: number;
  sha256: string;
  preview?: string;
}

const HEX64_RE = /^[0-9a-f]{64}$/;

export function isTruncatedRef(v: unknown): v is TruncatedRef {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const o = v as Record<string, unknown>;
  if (o.truncated !== true) return false;
  if (typeof o.byteLength !== 'number' || !Number.isSafeInteger(o.byteLength) || o.byteLength < 0) return false;
  if (typeof o.sha256 !== 'string' || !HEX64_RE.test(o.sha256)) return false;
  if (o.preview !== undefined && typeof o.preview !== 'string') return false;
  for (const k of Object.keys(o)) {
    if (k !== 'truncated' && k !== 'byteLength' && k !== 'sha256' && k !== 'preview') return false;
  }
  return true;
}

export function isTruncatedCell(v: unknown): v is TruncatedCell {
  return isTruncatedRef(v) && typeof v.preview === 'string';
}

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Slices a UTF-8 string to at most `maxBytes` bytes without splitting a surrogate pair. */
function sliceUtf8Prefix(s: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let bytes = 0;
  let end = 0;
  while (end < s.length) {
    const cp = s.codePointAt(end)!;
    const step = cp > 0xffff ? 2 : 1;
    const charBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end += step;
  }
  return s.slice(0, end);
}

/** Converts any driver value into its uncapped JSON-safe form (used inside
 * nested objects and for on-demand full single-cell fetch after size checking). */
function normalizeUncapped(v: unknown, preserveDates = false): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') {
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : v.toString();
  }
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) return null;
    const iso = v.toISOString();
    return preserveDates ? ({ $type: 'date', value: iso } satisfies DateTag) : iso;
  }
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
    return { $type: 'bytes', base64: Buffer.from(v.buffer, v.byteOffset, v.byteLength).toString('base64') } satisfies BytesTag;
  }
  if (typeof v === 'object') {
    // MongoDB BSON ObjectId / Binary / Decimal128 / Long duck-typing (avoids importing mongodb in shared types).
    const bs = v as { _bsontype?: string; toHexString?: () => string; toString?: () => string; buffer?: Uint8Array };
    if (bs._bsontype === 'ObjectId' && typeof bs.toHexString === 'function') {
      return { $oid: bs.toHexString() } satisfies OidTag;
    }
    if (bs._bsontype === 'Binary' && bs.buffer instanceof Uint8Array) {
      return {
        $type: 'bytes',
        base64: Buffer.from(bs.buffer.buffer, bs.buffer.byteOffset, bs.buffer.byteLength).toString('base64'),
      } satisfies BytesTag;
    }
    if (bs._bsontype === 'Decimal128' && typeof bs.toString === 'function') {
      return { $type: 'decimal128', value: bs.toString() } satisfies Decimal128Tag;
    }
    if (bs._bsontype === 'Long' && typeof bs.toString === 'function') {
      return { $type: 'long', value: bs.toString() } satisfies LongTag;
    }
    if (Array.isArray(v)) return v.map((item) => normalizeUncapped(item, preserveDates));
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) out[k] = normalizeUncapped(val, preserveDates);
    return out;
  }
  return v;
}

/** Extracts raw binary buffer if `v` is a Uint8Array, Buffer, or BSON Binary. */
function rawBinaryOf(v: unknown): Buffer | undefined {
  if (v instanceof Uint8Array || Buffer.isBuffer(v)) {
    return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  }
  if (typeof v === 'object' && v !== null) {
    const bs = v as { _bsontype?: string; buffer?: Uint8Array };
    if (bs._bsontype === 'Binary' && bs.buffer instanceof Uint8Array) {
      return Buffer.from(bs.buffer.buffer, bs.buffer.byteOffset, bs.buffer.byteLength);
    }
  }
  return undefined;
}

/** Computes the canonical byte length and SHA-256 digest of a raw driver cell
 * value, matching the exact digest emitted when normalizeValue truncates it. */
export function cellDigest(v: unknown, opts: { preserveDates?: boolean } = {}): { byteLength: number; sha256: string } {
  if (typeof v === 'string') {
    const buf = Buffer.from(v, 'utf8');
    return { byteLength: buf.byteLength, sha256: sha256Hex(buf) };
  }
  const bin = rawBinaryOf(v);
  if (bin) {
    return { byteLength: bin.byteLength, sha256: sha256Hex(bin) };
  }
  const norm = normalizeUncapped(v, opts.preserveDates);
  const buf = Buffer.from(JSON.stringify(norm), 'utf8');
  return { byteLength: buf.byteLength, sha256: sha256Hex(buf) };
}

export interface NormalizeValueOptions {
  /** Maximum byte length before returning a TruncatedCell stub (default MAX_CELL_PREVIEW_BYTES; Infinity disables truncation). */
  maxCellBytes?: number;
  /** Preview snippet byte budget inside a TruncatedCell stub (default CELL_PREVIEW_SNIPPET_BYTES). */
  previewBytes?: number;
  /** Emit tagged `{ $type: 'date', value }` instead of plain ISO strings (used by schemaless MongoDB so BSON Date round-trips cleanly). */
  preserveDates?: boolean;
}

/** Converts a driver cell value into a JSON-safe representation, capping large
 * text, binary, and JSON/document cells at MAX_CELL_PREVIEW_BYTES (64 KiB) so
 * large blobs are never base64-encoded or materialized in full during page loads. */
export function normalizeValue(v: unknown, opts: NormalizeValueOptions = {}): unknown {
  const maxCellBytes = opts.maxCellBytes ?? MAX_CELL_PREVIEW_BYTES;
  const previewBytes = opts.previewBytes ?? CELL_PREVIEW_SNIPPET_BYTES;
  const preserveDates = opts.preserveDates ?? false;
  if (v === null || v === undefined) return null;
  if (typeof v === 'string') {
    if (maxCellBytes !== Infinity) {
      const byteLength = Buffer.byteLength(v, 'utf8');
      if (byteLength > maxCellBytes) {
        return {
          truncated: true,
          byteLength,
          sha256: sha256Hex(Buffer.from(v, 'utf8')),
          preview: sliceUtf8Prefix(v, previewBytes),
        } satisfies TruncatedCell;
      }
    }
    return v;
  }
  const bin = rawBinaryOf(v);
  if (bin) {
    if (maxCellBytes !== Infinity && bin.byteLength > maxCellBytes) {
      return {
        truncated: true,
        byteLength: bin.byteLength,
        sha256: sha256Hex(bin),
        preview: bin.subarray(0, Math.min(bin.byteLength, Math.max(1, Math.floor(previewBytes / 2)))).toString('hex'),
      } satisfies TruncatedCell;
    }
    return { $type: 'bytes', base64: bin.toString('base64') } satisfies BytesTag;
  }
  if (typeof v === 'bigint' || v instanceof Date || typeof v !== 'object') {
    return normalizeUncapped(v, preserveDates);
  }
  // MongoDB ObjectId / Decimal128 / Long stay small primitives/tags.
  const bs = v as { _bsontype?: string; toHexString?: () => string; toString?: () => string };
  if (
    (bs._bsontype === 'ObjectId' && typeof bs.toHexString === 'function') ||
    ((bs._bsontype === 'Decimal128' || bs._bsontype === 'Long') && typeof bs.toString === 'function')
  ) {
    return normalizeUncapped(v, preserveDates);
  }
  const norm = normalizeUncapped(v, preserveDates);
  if (maxCellBytes !== Infinity) {
    const serialized = JSON.stringify(norm);
    const byteLength = Buffer.byteLength(serialized, 'utf8');
    if (byteLength > maxCellBytes) {
      return {
        truncated: true,
        byteLength,
        sha256: sha256Hex(Buffer.from(serialized, 'utf8')),
        preview: sliceUtf8Prefix(serialized, previewBytes),
      } satisfies TruncatedCell;
    }
  }
  return norm;
}

export function normalizeRow(row: Record<string, unknown>, opts: NormalizeValueOptions = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k] = normalizeValue(v, opts);
  return out;
}

/** Normalizes a page of rows while enforcing both the per-cell preview limit
 * (MAX_CELL_PREVIEW_BYTES) and the total response byte cap (MAX_ROWS_RESPONSE_BYTES).
 * When the page budget grows tight, remaining large non-key cells are downgraded
 * to TruncatedCell stubs (preserving valid sha256/byteLength); if even fully
 * stubbed rows exceed maxResponseBytes, fails with 413 too_large. */
export function normalizeRowsBounded(
  rawRows: readonly Record<string, unknown>[],
  opts: { maxCellBytes?: number; maxResponseBytes?: number; primaryKeys?: readonly string[]; preserveDates?: boolean } = {},
): Record<string, unknown>[] {
  const maxCellBytes = opts.maxCellBytes ?? MAX_CELL_PREVIEW_BYTES;
  const maxResponseBytes = opts.maxResponseBytes ?? MAX_ROWS_RESPONSE_BYTES;
  const preserveDates = opts.preserveDates ?? false;
  const pkSet = new Set(opts.primaryKeys ?? []);
  const out: Record<string, unknown>[] = [];
  let totalBytes = 2; // "[]"

  for (let i = 0; i < rawRows.length; i++) {
    const raw = rawRows[i]!;
    const remainingRows = rawRows.length - 1 - i;
    // Reserve headroom for remaining rows so early large rows do not starve later rows on the page.
    const reserveBytes = remainingRows * 320;
    let row = normalizeRow(raw, { maxCellBytes, preserveDates });
    let rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + (out.length > 0 ? 1 : 0);
    if (totalBytes + rowBytes + reserveBytes > maxResponseBytes) {
      // First compress non-key large cells to compact truncated stubs so row keys stay intact.
      const compact: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(raw)) {
        compact[k] = pkSet.has(k)
          ? normalizeValue(v, { maxCellBytes, preserveDates })
          : normalizeValue(v, { maxCellBytes: 256, previewBytes: 128, preserveDates });
      }
      row = compact;
      rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + (out.length > 0 ? 1 : 0);
      if (totalBytes + rowBytes > maxResponseBytes) {
        // Compress key cells too if still over budget.
        row = normalizeRow(raw, { maxCellBytes: 256, previewBytes: 128, preserveDates });
        rowBytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + (out.length > 0 ? 1 : 0);
      }
      if (totalBytes + rowBytes > maxResponseBytes) {
        throw new Fail('too_large', 413, `query response exceeds ${maxResponseBytes} byte limit; reduce page size`);
      }
    }
    totalBytes += rowBytes;
    out.push(row);
  }
  return out;
}

/** Returns all `[column, TruncatedRef]` entries present in an `original` row snapshot. */
export function extractTruncatedRefs(original: Record<string, unknown>): Array<[string, TruncatedRef]> {
  const out: Array<[string, TruncatedRef]> = [];
  for (const [k, v] of Object.entries(original)) {
    if (isTruncatedRef(v)) out.push([k, v]);
  }
  return out;
}

/** Rejects mutations where any primary key column is truncated (row cannot be
 * uniquely addressed) or where a caller attempts to write a truncated stub as a value. */
export function assertNoTruncatedKeyOrChanges(
  key: Record<string, unknown>,
  primaryKeys: readonly string[],
  original: Record<string, unknown>,
  changes?: Record<string, unknown>,
): void {
  for (const pk of primaryKeys) {
    if (isTruncatedRef(key[pk]) || isTruncatedRef(original[pk])) {
      throw new Fail('bad_request', 400, `cannot edit or delete row because primary key column "${pk}" is truncated`);
    }
  }
  if (changes) {
    for (const [col, val] of Object.entries(changes)) {
      if (isTruncatedRef(val)) {
        throw new Fail('bad_request', 400, `cannot write truncated stub for column "${col}"; load the full value first`);
      }
    }
  }
}

/** Enforces a declared table write capability before executing any mutation. */
export function assertWriteCapability(caps: TableWriteCapabilities, op: WriteOp): void {
  const cap = caps[op];
  if (cap.allowed) return;
  switch (cap.reason) {
    case WriteDenyReason.NoPrimaryKey:
      throw new Fail('no_primary_key', 400, 'table has no primary key; single-row edits require a primary key');
    case WriteDenyReason.OutdatedNode:
      throw new Fail('outdated', 400, "the machine's node cannot verify SQLite writes");
    case WriteDenyReason.View:
      throw new Fail('read_only', 403, `cannot ${op} on a view`);
    case WriteDenyReason.VirtualTable:
      throw new Fail('read_only', 403, `cannot ${op} on a virtual table`);
    case WriteDenyReason.Transactions:
      throw new Fail('read_only', 403, `cannot ${op} without transaction support`);
    case WriteDenyReason.UnsupportedCollection:
      throw new Fail('read_only', 403, `cannot ${op} on this collection type`);
    case WriteDenyReason.ReadOnly:
      throw new Fail('read_only', 403, 'database is open in read-only mode');
  }
}

export function checkAssignments(
  meta: { columns: readonly DbColumn[] },
  values: Record<string, unknown>,
  mode: 'insert' | 'update' = 'update',
) {
  for (const c of meta.columns) {
    if (!Object.hasOwn(values, c.name)) continue;
    if (c.generated || c.writeMode === ColumnWriteMode.ReadOnly) {
      throw new Fail('bad_request', 400, 'generated column');
    }
    if (mode === 'update' && c.writeMode === ColumnWriteMode.InsertOnly) {
      throw new Fail('bad_request', 400, `cannot modify column: ${c.name}`);
    }
  }
}

/** Canonical deep equality for normalized wire cell values (independent of
 * JSON object key ordering, strict on primitive types and exact strings). */
export function sameWireValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!sameWireValue(a[i], b[i])) return false;
    }
    return true;
  }
  const ak = Object.keys(a as Record<string, unknown>);
  const bk = Object.keys(b as Record<string, unknown>);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.hasOwn(b, k)) return false;
    if (!sameWireValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k])) return false;
  }
  return true;
}

/** Compares a raw driver cell value against an expected normalized wire value. */
export function sameCellValue(rawActual: unknown, expectedWire: unknown, opts: { preserveDates?: boolean } = {}): boolean {
  const actual = normalizeValue(rawActual, { maxCellBytes: Infinity, preserveDates: opts.preserveDates });
  const expected = expectedWire === undefined ? null : expectedWire;
  return sameWireValue(actual, expected);
}

/** Verifies every string or Long-tagged key column matches the fetched row
 * exactly (catches case-insensitive / accent-insensitive / RTRIM / PAD SPACE
 * collations and storage-type mismatches). */
export function sameStringKeys(row: Record<string, unknown>, key: Record<string, unknown>): boolean {
  return Object.entries(key).every(([k, v]) => {
    if (typeof v === 'string') return Object.hasOwn(row, k) && normalizeValue(row[k], { maxCellBytes: Infinity }) === v;
    if (isLongTag(v)) return Object.hasOwn(row, k) && sameCellValue(row[k], v);
    return true;
  });
}

// A server's equality predicate may fold case, accents or trailing spaces, and
// some types (e.g. PostgreSQL json/xml/geometric) have no `=` operator at all.
// Compare exact normalized values under the same row lock used to check digests.
export function lockedSnapshot(key: Record<string, unknown>, original: Record<string, unknown>, extraColumns?: ReadonlySet<string>) {
  const refs = extractTruncatedRefs(original);
  const exactChecks: Array<[string, unknown]> = [];
  for (const [name, value] of Object.entries(key)) {
    if (typeof value === 'string' || (value !== null && typeof value === 'object') || extraColumns?.has(name)) {
      exactChecks.push([name, value]);
    }
  }
  for (const [name, value] of Object.entries(original)) {
    if (isTruncatedRef(value)) continue;
    if (typeof value === 'string' || (value !== null && typeof value === 'object') || extraColumns?.has(name)) {
      exactChecks.push([name, value]);
    }
  }
  if (!refs.length && !exactChecks.length) return undefined;
  return (row: Record<string, unknown>) =>
    exactChecks.every(([name, expected]) => Object.hasOwn(row, name) && sameCellValue(row[name], expected)) &&
    verifyTruncatedColumns(row, refs);
}

/** Verifies every truncated column's canonical sha256 and byteLength against the
 * live row read inside the transaction. */
export function verifyTruncatedColumns(
  cur: Record<string, unknown>,
  refs: readonly (readonly [string, TruncatedRef])[],
  opts: { preserveDates?: boolean } = {},
): boolean {
  for (const [col, ref] of refs) {
    const val = Object.hasOwn(cur, col) ? cur[col] : undefined;
    const got = cellDigest(val, opts);
    if (got.byteLength !== ref.byteLength || got.sha256 !== ref.sha256) return false;
  }
  return true;
}

/** Enforces `maxBytes` before materializing a full single-cell value on demand. */
export function materializeFullCell(rawVal: unknown, requested?: number, opts: { preserveDates?: boolean } = {}): FetchCellResult {
  const maxBytes = Math.min(Math.max(1, requested ?? MAX_CELL_FULL_BYTES), MAX_CELL_EXPORT_BYTES);
  if (rawVal === null || rawVal === undefined) {
    const d = cellDigest(null, opts);
    return { value: null, byteLength: d.byteLength, sha256: d.sha256, kind: 'null' };
  }
  if (typeof rawVal === 'string') {
    const buf = Buffer.from(rawVal, 'utf8');
    if (buf.byteLength > maxBytes) {
      throw new Fail('too_large', 413, `cell value (${buf.byteLength} bytes) exceeds ${maxBytes} byte limit`);
    }
    return { value: rawVal, byteLength: buf.byteLength, sha256: sha256Hex(buf), kind: 'text' };
  }
  const bin = rawBinaryOf(rawVal);
  if (bin) {
    if (bin.byteLength > maxBytes) {
      throw new Fail('too_large', 413, `cell value (${bin.byteLength} bytes) exceeds ${maxBytes} byte limit`);
    }
    return {
      value: { $type: 'bytes', base64: bin.toString('base64') } satisfies BytesTag,
      byteLength: bin.byteLength,
      sha256: sha256Hex(bin),
      kind: 'bytes',
    };
  }
  const norm = normalizeUncapped(rawVal, opts.preserveDates);
  const serialized = JSON.stringify(norm);
  const buf = Buffer.from(serialized, 'utf8');
  if (buf.byteLength > maxBytes) {
    throw new Fail('too_large', 413, `cell value (${buf.byteLength} bytes) exceeds ${maxBytes} byte limit`);
  }
  const isTaggedScalar = isOidTag(norm) || isDateTag(norm) || isDecimal128Tag(norm) || isLongTag(norm);
  const isComplex = typeof norm === 'object' && norm !== null && !isTaggedScalar;
  return {
    value: norm,
    byteLength: buf.byteLength,
    sha256: sha256Hex(buf),
    kind: isComplex ? 'json' : 'primitive',
  };
}

/** Decodes JSON wire values for SQL parameters (turning BytesTag back into Buffer). */
export function coerceSqlParam(v: unknown): unknown {
  if (v === undefined) return null;
  if (isBytesTag(v)) return Buffer.from(v.base64, 'base64');
  return v;
}

/** Strips URI credentials, tokens, and control characters and caps length before
 * returning or logging database driver errors (delegated to SecretRedactor). */
export function sanitizeDbError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  return defaultRedactor.redactLine(raw, { maxChars: 512 });
}
