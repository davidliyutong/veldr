// Machine-side protocol for inspecting and (when explicitly enabled) editing
// SQLite database files on a local or remote machine via its Node agent.
// SQLite files open read-only by default; writes require allowWrite: true and
// optimistic concurrency verification against original row values.
import { z } from '../../backend/shared/vendor/zod.ts';
import { defineProtocol } from '../../backend/shared/contracts/protocol.ts';
import {
  deleteRowsSchema,
  MAX_CELL_EXPORT_BYTES,
  MAX_FILTERS,
  MAX_PAGE,
  MAX_PAGE_SIZE,
  MAX_SORTS,
  rowFilterSchema,
  rowRecordSchema,
  rowSortSchema,
  sqliteFileSchema,
  sqlitePathSchema,
} from './shared/types.ts';

import type { DbColumn } from './shared/contract.ts';

const columnWriteModeSchema = z.enum(['read_only', 'insert_only']);

const columnSchema = z.object({
  generated: z.boolean().optional(),
  writeMode: columnWriteModeSchema.optional(),
  name: z.string(),
  type: z.string(),
  nullable: z.boolean(),
  primaryKey: z.boolean(),
  defaultValue: z.string().nullable().optional(),
} satisfies { [K in keyof DbColumn]-?: z.ZodType<DbColumn[K]> });

const writeDenyReasonSchema = z.enum([
  'read_only',
  'view',
  'transactions',
  'no_primary_key',
  'virtual_table',
  'unsupported_collection',
  'outdated_node',
]);

const writeCapabilitySchema = z.discriminatedUnion('allowed', [
  z.object({ allowed: z.literal(true) }),
  z.object({ allowed: z.literal(false), reason: writeDenyReasonSchema }),
]);

const tableWriteCapabilitiesSchema = z.object({
  insert: writeCapabilitySchema,
  update: writeCapabilitySchema,
  delete: writeCapabilitySchema,
  deleteMany: writeCapabilitySchema,
  warnings: z.array(z.enum(['triggers'])).optional(),
});

const objectSchema = z.object({
  schema: z.string().optional(),
  name: z.string(),
  kind: z.enum(['table', 'view', 'collection']),
  columns: z.array(columnSchema).optional(),
  rowCountEstimate: z.number().optional(),
});

const schemaResult = z.object({
  fileId: sqliteFileSchema.shape.fileId.optional(),
  engine: z.literal('sqlite'),
  database: z.string(),
  readOnly: z.boolean(),
  objects: z.array(objectSchema),
});

const rowsResult = z.object({
  fileId: sqliteFileSchema.shape.fileId.optional(),
  columns: z.array(columnSchema),
  rows: z.array(z.record(z.string(), z.unknown())),
  page: z.number().int(),
  pageSize: z.number().int(),
  total: z.number().int().nullable(),
  hasMore: z.boolean(),
  primaryKeys: z.array(z.string()),
  readOnly: z.boolean(),
  capabilities: tableWriteCapabilitiesSchema.optional(),
});

// Nest the path: older nodes must reject the request before writing instead
// of silently stripping an unknown file identity from a legacy request.
const edit = z.object({ file: sqliteFileSchema, table: z.string().min(1).max(128), allowWrite: z.boolean() });
const QUERY_TIMEOUT_MS = 30_000;

export const databasesProtocol = defineProtocol('databases', {
  schema: {
    params: z.object({
      path: sqlitePathSchema,
      allowWrite: z.boolean().optional(),
    }),
    result: schemaResult,
    timeoutMs: QUERY_TIMEOUT_MS,
  },
  rows: {
    params: z.object({
      path: sqlitePathSchema,
      table: z.string().min(1).max(128),
      page: z.number().int().min(1).max(MAX_PAGE).optional(),
      pageSize: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
      filters: z.array(rowFilterSchema).max(MAX_FILTERS).optional(),
      sort: z.array(rowSortSchema).max(MAX_SORTS).optional(),
      allowWrite: z.boolean().optional(),
    }),
    result: rowsResult,
    timeoutMs: QUERY_TIMEOUT_MS,
  },
  /** On-demand full single-cell read by unique key (bounded by maxBytes).
   * Older nodes refuse with unknown action. */
  cell: {
    params: z.object({
      path: sqlitePathSchema,
      table: z.string().min(1).max(128),
      key: rowRecordSchema,
      column: z.string().min(1).max(128),
      maxBytes: z.number().int().min(1).max(MAX_CELL_EXPORT_BYTES).optional(),
    }),
    result: z.object({
      value: z.unknown(),
      byteLength: z.number().int().nonnegative(),
      sha256: z.string(),
      kind: z.enum(['text', 'bytes', 'json', 'null', 'primitive']),
    }),
    timeoutMs: QUERY_TIMEOUT_MS,
  },
  insert: {
    params: edit.extend({ values: rowRecordSchema }),
    result: z.object({
      inserted: z.number().int(),
      row: z.record(z.string(), z.unknown()).optional(),
    }),
    timeoutMs: QUERY_TIMEOUT_MS,
  },
  update: {
    params: edit.extend({
      key: rowRecordSchema,
      original: rowRecordSchema,
      changes: rowRecordSchema,
    }),
    result: z.object({
      updated: z.number().int(),
      row: z.record(z.string(), z.unknown()).optional(),
    }),
    timeoutMs: QUERY_TIMEOUT_MS,
  },
  delete: {
    params: edit.extend({ key: rowRecordSchema, original: rowRecordSchema }),
    result: z.object({
      deleted: z.number().int(),
    }),
    timeoutMs: QUERY_TIMEOUT_MS,
  },
  /** Several rows in one transaction, every one or none. A node of an
   * earlier release refuses the action (unknown action). */
  deleteMany: {
    params: edit.extend({ rows: deleteRowsSchema }),
    result: z.object({
      deleted: z.number().int(),
    }),
    timeoutMs: QUERY_TIMEOUT_MS,
  },
  close: {
    params: z.object({
      path: sqlitePathSchema,
    }),
    result: z.object({
      closed: z.boolean(),
    }),
    timeoutMs: 10_000,
  },
});

/** Public HTTP/protocol error codes emitted by the databases feature. */
export const ERROR_CODES = [
  'ambiguous_row',
  'auth_failed',
  'bad_request',
  'busy',
  'conflict',
  'connect_failed',
  'constraint',
  'corrupt',
  'credential_corrupt',
  'credential_key_invalid',
  'credential_key_unsafe',
  'denied',
  'fs_unsupported',
  'no_primary_key',
  'not_a_file',
  'not_found',
  'not_sqlite',
  'outdated',
  'query_failed',
  'read_only',
  'session_closed',
  'stale',
  'too_large',
  'too_many',
  'too_many_sessions',
] as const;
