// Both server SQL dialects validate before writing and compare exact values
// under the row lock. Their drivers own transaction and read-back semantics.
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import {
  buildDeleteQuery,
  buildSelectByKeyQuery,
  buildSelectCellByKeyQuery,
  buildSelectQuery,
  buildUpdateQuery,
  type BuiltSqlMutation,
} from '../../shared/query.ts';
import {
  ambiguousRowFail,
  checkAssignments,
  ConflictFail,
  lockedSnapshot,
  materializeFullCell,
  normalizeRow,
  normalizeRowsBounded,
  sameStringKeys,
  type DbColumn,
  type DeleteRowsInput,
  type FetchCellInput,
  type QueryRowsInput,
  type TableWriteCapabilities,
  type UpdateRowInput,
} from '../../shared/types.ts';

export interface SqlTable {
  schema: string;
  name: string;
  kind: 'table' | 'view';
  columns: DbColumn[];
  knownColumns: Set<string>;
  primaryKeys: string[];
  capabilities: TableWriteCapabilities;
  /** Columns whose SQL type lacks an `=` operator (verified under FOR UPDATE instead). */
  nonEqColumns?: ReadonlySet<string>;
}

type Dialect = 'mysql' | 'postgres';
type Row = Record<string, unknown>;
type Read = (query: BuiltSqlMutation) => Promise<Row[]>;
export interface SqlTransaction {
  read: Read;
  write(query: BuiltSqlMutation): Promise<{ count: number; row?: Row }>;
}

function target(meta: SqlTable) {
  return { schema: meta.schema, table: meta.name, knownColumns: meta.knownColumns, primaryKeys: meta.primaryKeys };
}

export async function readPage(dialect: Dialect, meta: SqlTable, input: QueryRowsInput, read: Read) {
  const { filters, sort, page, pageSize } = input;
  const built = buildSelectQuery(dialect, {
    ...target(meta),
    selectColumns: meta.columns.map((c) => c.name),
    filters,
    sort,
    page,
    pageSize,
  });
  const count = await read({ sql: built.countSql, params: built.countParams });
  const total = Number(count[0]?.cnt ?? 0);
  const rows = normalizeRowsBounded(await read(built), { primaryKeys: meta.primaryKeys });
  return {
    columns: meta.columns,
    rows,
    page: built.page,
    pageSize: built.pageSize,
    total,
    hasMore: (built.page - 1) * built.pageSize + rows.length < total,
    primaryKeys: meta.primaryKeys,
  };
}

export async function readCell(dialect: Dialect, meta: SqlTable, input: FetchCellInput, read: Read) {
  const rows = await read(buildSelectCellByKeyQuery(dialect, { ...target(meta), key: input.key, column: input.column }));
  if (!rows.length) throw new Fail('not_found', 404, 'row not found');
  if (rows.length > 1) throw ambiguousRowFail(rows.length);
  if (!sameStringKeys(rows[0]!, input.key)) throw new Fail('not_found', 404, 'row not found');
  return materializeFullCell(rows[0]![input.column], input.maxBytes);
}

type Edit = { kind: 'update'; row: UpdateRowInput } | { kind: 'delete'; row: DeleteRowsInput['rows'][number] };

function prepare(dialect: Dialect, meta: SqlTable, edit: Edit) {
  const { key, original } = edit.row;
  const spec = { ...target(meta), key, original, skipEqColumns: meta.nonEqColumns };
  const statement =
    edit.kind === 'update'
      ? buildUpdateQuery(dialect, { ...spec, changes: edit.row.changes, returning: dialect === 'postgres' })
      : buildDeleteQuery(dialect, spec);
  const byKey = buildSelectByKeyQuery(dialect, spec);
  const matches = lockedSnapshot(key, original, meta.nonEqColumns);
  const lock = matches && { matches, query: buildSelectByKeyQuery(dialect, { ...spec, limit: 2, forUpdate: true }) };
  return async (tx: SqlTransaction) => {
    if (lock) {
      const rows = await tx.read(lock.query);
      if (!rows.length) throw new ConflictFail(null);
      if (rows.length > 1) throw ambiguousRowFail(rows.length);
      if (!lock.matches(rows[0]!)) throw new ConflictFail(normalizeRow(rows[0]!));
    }
    const result = await tx.write(statement);
    if (result.count === 0) {
      const [current] = await tx.read(byKey);
      throw new ConflictFail(current ? normalizeRow(current) : null);
    }
    if (result.count > 1) throw ambiguousRowFail(result.count);
    return result;
  };
}

export function prepareUpdate(dialect: Dialect, meta: SqlTable, row: UpdateRowInput) {
  checkAssignments(meta, row.changes, 'update');
  return prepare(dialect, meta, { kind: 'update', row });
}

export function prepareDeletes(dialect: Dialect, meta: SqlTable, input: DeleteRowsInput) {
  // A bad key anywhere in the batch must refuse it before the first DELETE.
  const queries = input.rows.map((row) => prepare(dialect, meta, { kind: 'delete', row }));
  return async (tx: SqlTransaction) => {
    let deleted = 0;
    for (const run of queries) deleted += (await run(tx)).count;
    return { deleted };
  };
}
