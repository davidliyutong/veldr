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

export interface DbColumn {
  generated?: boolean;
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
}
