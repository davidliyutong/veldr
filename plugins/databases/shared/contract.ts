/** The engines of the databases the viewer shows. */
export const Engine = {
  Postgres: 'postgres',
  MySQL: 'mysql',
  MongoDB: 'mongodb',
  SQLite: 'sqlite',
} as const;
export type DbEngine = (typeof Engine)[keyof typeof Engine];
/** The engines of the servers a saved connection reaches. */
export type RemoteEngine = Exclude<DbEngine, typeof Engine.SQLite>;

/** The servers' engines, in the order the connection form offers them. */
export const REMOTE_ENGINES = [Engine.Postgres, Engine.MySQL, Engine.MongoDB] as const;
export const ENGINES = [...REMOTE_ENGINES, Engine.SQLite] as const;

export const DEFAULT_PORTS: Readonly<Record<RemoteEngine, number>> = {
  [Engine.Postgres]: 5432,
  [Engine.MySQL]: 3306,
  [Engine.MongoDB]: 27017,
};

/** Bounds shared by a restored query and the hub that reads it. */
export const MAX_IDENT_LEN = 128;
export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;
export const MAX_PAGE = 100_000;
export const MAX_FILTERS = 20;
export const MAX_SORTS = 5;
export const MAX_QUERY_PARAM_BYTES = 32_768;
/** Synthetic rowid column name for SQLite tables without an explicit primary key. */
export const SQLITE_ROWID_COL = '__rowid__';

/** A filter's comparison of a column with its value. */
export const FilterOp = {
  Eq: 'eq',
  Neq: 'neq',
  Gt: 'gt',
  Gte: 'gte',
  Lt: 'lt',
  Lte: 'lte',
  Like: 'like',
  IsNull: 'is_null',
  IsNotNull: 'is_not_null',
} as const;
export type FilterOp = (typeof FilterOp)[keyof typeof FilterOp];

/** The comparisons, in the order the filter bar offers them. */
export const FILTER_OPS: readonly FilterOp[] = Object.values(FilterOp);

/** Whether a comparison takes a value (IS NULL and IS NOT NULL do not). */
export const needsValue = (op: FilterOp): boolean => op !== FilterOp.IsNull && op !== FilterOp.IsNotNull;

/** What a database holds rows in. */
export const ObjectKind = {
  Table: 'table',
  View: 'view',
  Collection: 'collection',
} as const;
export type ObjectKind = (typeof ObjectKind)[keyof typeof ObjectKind];

/** The direction of a sort. */
export const SortDir = {
  Asc: 'asc',
  Desc: 'desc',
} as const;
export type SortDir = (typeof SortDir)[keyof typeof SortDir];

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

/** Why an object or write operation cannot guarantee safe, consistent writes. */
export const WriteDenyReason = {
  /** Connection is read-only, or SQLite editing has not been enabled. */
  ReadOnly: 'read_only',
  /** Target is a view, not a base table or writable collection. */
  View: 'view',
  /** Engine or server topology lacks transaction guarantees for this write. */
  Transactions: 'transactions',
  /** Table has no unique, non-null row identity for single-row writes. */
  NoPrimaryKey: 'no_primary_key',
  /** SQLite virtual table or its backing shadow table cannot guarantee safe row-level mutations. */
  VirtualTable: 'virtual_table',
  /** MongoDB time-series or capped collection restricts mutations. */
  UnsupportedCollection: 'unsupported_collection',
  /** Machine node is too old to verify SQLite file identity. */
  OutdatedNode: 'outdated_node',
} as const;
export type WriteDenyReason = (typeof WriteDenyReason)[keyof typeof WriteDenyReason];

/** Whether a single write operation is allowed, or why it is refused. */
export type WriteCapability = { readonly allowed: true } | { readonly allowed: false; readonly reason: WriteDenyReason };

/** Non-blocking caveats about side effects outside the edited row. */
export const WriteWarning = {
  /** Table defines triggers that may modify other tables (and on MySQL, non-transactional tables rollback cannot undo). */
  Triggers: 'triggers',
} as const;
export type WriteWarning = (typeof WriteWarning)[keyof typeof WriteWarning];

/** Per-table write capabilities declared by each driver and enforced across hub and UI. */
export interface TableWriteCapabilities {
  readonly insert: WriteCapability;
  readonly update: WriteCapability;
  readonly delete: WriteCapability;
  readonly deleteMany: WriteCapability;
  readonly warnings?: WriteWarning[];
}

export type WriteOp = 'insert' | 'update' | 'delete' | 'deleteMany';

/** Why a column cannot be freely written in every editor mode (omitted when writable). */
export const ColumnWriteMode = {
  /** Assigned by the database (generated or ALWAYS identity column): never written. */
  ReadOnly: 'read_only',
  /** May be supplied on insert, never modified on update (e.g. MongoDB _id). */
  InsertOnly: 'insert_only',
} as const;
export type ColumnWriteMode = (typeof ColumnWriteMode)[keyof typeof ColumnWriteMode];

export const ALLOW_WRITE: WriteCapability = { allowed: true };
export const denyWrite = (reason: WriteDenyReason): WriteCapability => ({ allowed: false, reason });

/** Builds a table's declared write capabilities from its structural & engine guarantees. */
export function buildTableCapabilities(spec: {
  readOnly?: boolean;
  denyAll?: WriteDenyReason;
  hasPrimaryKey: boolean;
  denyRowMutations?: WriteDenyReason;
  denyBatchDelete?: WriteDenyReason;
  warnings?: readonly WriteWarning[];
}): TableWriteCapabilities {
  const warnings = spec.warnings?.length ? [...spec.warnings] : undefined;
  const base = warnings ? { warnings } : {};
  if (spec.denyAll) {
    const d = denyWrite(spec.denyAll);
    return { insert: d, update: d, delete: d, deleteMany: d, ...base };
  }
  if (spec.readOnly) {
    const d = denyWrite(WriteDenyReason.ReadOnly);
    return { insert: d, update: d, delete: d, deleteMany: d, ...base };
  }
  const rowDeny = spec.denyRowMutations ?? (!spec.hasPrimaryKey ? WriteDenyReason.NoPrimaryKey : undefined);
  const rowCap = rowDeny ? denyWrite(rowDeny) : ALLOW_WRITE;
  const batchCap = rowDeny ? rowCap : spec.denyBatchDelete ? denyWrite(spec.denyBatchDelete) : ALLOW_WRITE;
  return {
    insert: ALLOW_WRITE,
    update: rowCap,
    delete: rowCap,
    deleteMany: batchCap,
    ...base,
  };
}

/** Derives effective UI write capabilities for a loaded table page, combining
 * driver-declared capabilities with pane-local SQLite write enablement,
 * connection read-only status, and legacy-node fallbacks. */
export function effectiveTableCapabilities(
  rowsResult: QueryRowsResult | null,
  opts: {
    isSqlite: boolean;
    sqliteAllowWrite: boolean;
    sqliteOutdated?: boolean;
    connectionReadOnly?: boolean;
    isView?: boolean;
  },
): TableWriteCapabilities {
  const declared = rowsResult?.capabilities;
  const base: TableWriteCapabilities =
    declared ??
    buildTableCapabilities({
      denyAll: opts.isView
        ? WriteDenyReason.View
        : rowsResult?.readOnlyReason === 'transactions'
          ? WriteDenyReason.Transactions
          : undefined,
      readOnly: !opts.isSqlite && (opts.connectionReadOnly || rowsResult?.readOnly),
      hasPrimaryKey: (rowsResult?.primaryKeys.length ?? 0) > 0,
    });

  const override = (cap: WriteCapability): WriteCapability => {
    if (!cap.allowed) return cap;
    if (opts.isView) return denyWrite(WriteDenyReason.View);
    if (opts.isSqlite) {
      if (opts.sqliteOutdated) return denyWrite(WriteDenyReason.OutdatedNode);
      if (!opts.sqliteAllowWrite) return denyWrite(WriteDenyReason.ReadOnly);
    } else if (opts.connectionReadOnly || rowsResult?.readOnly) {
      return denyWrite(WriteDenyReason.ReadOnly);
    }
    return cap;
  };

  return {
    insert: override(base.insert),
    update: override(base.update),
    delete: override(base.delete),
    deleteMany: override(base.deleteMany),
    ...(base.warnings?.length ? { warnings: base.warnings } : {}),
  };
}

export interface DbColumn {
  generated?: boolean;
  writeMode?: ColumnWriteMode;
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  defaultValue?: string | null;
}

export interface DbObject {
  schema?: string;
  name: string;
  kind: ObjectKind;
  columns?: DbColumn[];
  rowCountEstimate?: number;
}

export interface SqliteFile {
  path: string;
  fileId: string;
}

export interface SqliteEdit extends SqliteFile {
  table: string;
  allowWrite: boolean;
}

export interface DbSchemaResult {
  /** Opaque SQLite file identity. Absent on older, read-only nodes. */
  fileId?: string;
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
  dir: SortDir;
}

export interface QueryRowsInput {
  schema?: string;
  table: string;
  page?: number;
  pageSize?: number;
  filters?: RowFilter[];
  sort?: RowSort[];
}

export const INT64_MIN = -9223372036854775808n;
export const INT64_MAX = 9223372036854775807n;
const CANONICAL_INT64_RE = /^(?:0|-?[1-9]\d{0,18})$/;

/** Parses a canonical signed 64-bit decimal integer string (no leading zeroes or `-0`). */
export function parseSignedInt64(v: unknown): bigint | undefined {
  if (typeof v !== 'string' || !CANONICAL_INT64_RE.test(v)) return undefined;
  const n = BigInt(v);
  return n >= INT64_MIN && n <= INT64_MAX ? n : undefined;
}

/** Whether `v` is a canonical signed 64-bit decimal integer string. */
export const isSignedInt64Literal = (v: unknown): v is string => parseSignedInt64(v) !== undefined;

export interface QueryRowsResult {
  fileId?: string;
  columns: DbColumn[];
  rows: Record<string, unknown>[];
  page: number;
  pageSize: number;
  total: number | null;
  hasMore: boolean;
  primaryKeys: string[];
  readOnly: boolean;
  readOnlyReason?: 'transactions';
  capabilities?: TableWriteCapabilities;
}
