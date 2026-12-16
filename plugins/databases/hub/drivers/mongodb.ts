// MongoDB adapter backed by the official `mongodb` JavaScript driver.
// All filter/sort/update fields are strictly validated against operator
// injection ($-prefixed segments forbidden, values wrapped in explicit
// operators), and single-document updates/deletes verify original field
// values atomically to detect concurrent conflicts (409 conflict).
import { BSON, MongoClient, ObjectId, type MongoClientOptions } from '../../../../backend/shared/vendor/mongodb.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import { classifySystemError } from '../../../../backend/shared/lib/syserr.ts';
import {
  assertMongoCollection,
  assertMongoField,
  buildMongoFilter,
  buildMongoOptimisticMatch,
  buildMongoSort,
  mongoSnapshotField,
  sanitizeMongoDoc,
} from '../../shared/query.ts';
import {
  assertNoTruncatedKeyOrChanges,
  ConflictFail,
  engineFail,
  extractTruncatedRefs,
  DEFAULT_PAGE_SIZE,
  isBytesTag,
  isOidTag,
  isTruncatedRef,
  materializeFullCell,
  MAX_PAGE,
  MAX_PAGE_SIZE,
  MAX_ROWS_RESPONSE_BYTES,
  normalizeRow,
  normalizeRowsBounded,
  QueryFailCode,
  sanitizeDbError,
  verifyTruncatedColumns,
  type DbColumn,
  type DbConnectionSummary,
  type DbCredentials,
  type DbDriver,
  type DbObject,
  type DbSchemaResult,
  type DeleteRowInput,
  type DeleteRowResult,
  type DeleteRowsInput,
  type FetchCellInput,
  type FetchCellResult,
  type InsertRowInput,
  type InsertRowResult,
  type QueryRowsInput,
  type QueryRowsResult,
  type UpdateRowInput,
  type UpdateRowResult,
} from '../../shared/types.ts';

export interface MongoCursorLike {
  sort(spec: Record<string, 1 | -1>): MongoCursorLike;
  skip(n: number): MongoCursorLike;
  limit(n: number): MongoCursorLike;
  toArray(): Promise<Record<string, unknown>[]>;
}

// Only user-specified searches inherit collection collation. Keys,
// original values and receipts must use the same binary comparison.
type MongoSession = ReturnType<MongoClient['startSession']>;
type ExactOptions = { collation: { locale: 'simple' }; session?: MongoSession };
const exact: ExactOptions = { collation: { locale: 'simple' } };

export interface MongoCollectionLike {
  find(filter: Record<string, unknown>): MongoCursorLike;
  findOne(filter: Record<string, unknown>, options: ExactOptions): Promise<Record<string, unknown> | null>;
  countDocuments(filter: Record<string, unknown>, options?: ExactOptions): Promise<number>;
  insertOne(doc: Record<string, unknown>): Promise<{ insertedId: unknown }>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options: ExactOptions,
  ): Promise<{ matchedCount: number; modifiedCount: number }>;
  deleteOne(filter: Record<string, unknown>, options: ExactOptions): Promise<{ deletedCount: number }>;
  deleteMany(filter: Record<string, unknown>, options: ExactOptions): Promise<{ deletedCount: number }>;
}

export interface MongoDbLike {
  command(cmd: Record<string, unknown>): Promise<unknown>;
  listCollections(
    filter?: Record<string, unknown>,
    opts?: { nameOnly?: boolean },
  ): { toArray(): Promise<Array<{ name: string; type?: string }>> };
  collection(name: string): MongoCollectionLike;
}

export interface MongoClientLike {
  startSession?(): MongoSession;
  db(name?: string): MongoDbLike;
  close(): Promise<void>;
}

/** Converts JSON wire tags ({ $oid }, { $type: 'bytes' }) back into BSON values. */
export function coerceMongoValue(_field: string, v: unknown): unknown {
  if (v === null || v === undefined) return v;
  if (isOidTag(v)) return new ObjectId(v.$oid);
  if (isBytesTag(v)) return Buffer.from(v.base64, 'base64');
  if (Array.isArray(v)) return v.map((item) => coerceMongoValue('', item));
  if (typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      out[k] = coerceMongoValue(k, val);
    }
    return out;
  }
  return v;
}

function inferType(v: unknown): string {
  if (v === null || v === undefined) return 'null';
  if (isOidTag(v)) return 'objectId';
  if (isBytesTag(v)) return 'binary';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function inferColumns(docs: readonly Record<string, unknown>[]): DbColumn[] {
  const map = new Map<string, Set<string>>();
  map.set('_id', new Set());
  for (const d of docs) {
    for (const [k, v] of Object.entries(d)) {
      const set = map.get(k) ?? new Set<string>();
      set.add(inferType(v));
      map.set(k, set);
    }
  }
  return [...map.entries()].map(([name, types]) => {
    const nonNull = [...types].filter((t) => t !== 'null');
    return {
      name,
      type: nonNull.length ? nonNull.join(' | ') : 'mixed',
      nullable: name !== '_id',
      primaryKey: name === '_id',
    };
  });
}

/** A failure as the hub answers it: the engine's own errors with their
 * message as detail too (EngineFail), the driver's Fails as they are. */
function mapMongoError(e: unknown): Fail {
  return e instanceof Fail ? e : engineFail(mongoFailure(e));
}

/** The failure of an error of the engine's, its message sanitized. */
function mongoFailure(e: unknown): Fail {
  const code = (e as { code?: number | string })?.code;
  const msg = sanitizeDbError(e);
  if (code === 18 || code === 'AuthenticationFailed') return new Fail('auth_failed', 401, msg);
  if (code === 13) return new Fail('denied', 403, msg);
  if (code === 11000) return new Fail(QueryFailCode.Constraint, 409, msg);
  const name = (e as { name?: string })?.name ?? '';
  if (name.includes('Network') || name.includes('ServerSelection')) return new Fail('connect_failed', 502, msg);
  const sys = classifySystemError(e);
  if (sys) return new Fail(sys.code, sys.httpStatus, msg);
  return new Fail(QueryFailCode.QueryFailed, 400, msg);
}

/** Builds a safe MongoDB connection URI without injecting raw unescaped credentials. */
export function buildMongoUri(summary: DbConnectionSummary, creds: DbCredentials): string {
  const host = summary.host.includes(':') && !summary.host.startsWith('[') ? `[${summary.host}]` : summary.host;
  const dbPath = summary.database ? `/${encodeURIComponent(summary.database)}` : '/';
  const auth = summary.username
    ? creds.password
      ? `${encodeURIComponent(summary.username)}:${encodeURIComponent(creds.password)}@`
      : `${encodeURIComponent(summary.username)}@`
    : '';
  return `mongodb://${auth}${host}:${summary.port}${dbPath}`;
}

function byId(col: MongoCollectionLike, id: unknown, options = exact) {
  return col.findOne({ _id: { $eq: id } }, options);
}

async function conflict(col: MongoCollectionLike, id: unknown, options = exact) {
  const current = await byId(col, coerceMongoValue('_id', id), options);
  return new ConflictFail(current ? normalizeRow(current) : null);
}

type Snapshot = Pick<DeleteRowInput, 'key' | 'original'>;
async function matchSnapshot(col: MongoCollectionLike, row: Snapshot, options = exact, changes?: Record<string, unknown>) {
  const match = buildMongoOptimisticMatch(row.key, row.original, coerceMongoValue);
  const clauses = [match];
  for (const field of Object.keys(changes ?? {})) {
    // A field absent from a sparse document may have been added since
    // the page was read. Do not replace that value with the local edit.
    if (!Object.hasOwn(row.original, field)) clauses.push({ [field]: { $exists: false } });
  }
  const refs = extractTruncatedRefs(row.original);
  if (refs.length) {
    const current = await byId(col, coerceMongoValue('_id', row.key._id), options);
    if (!current) throw new ConflictFail(null);
    if (!verifyTruncatedColumns(current, refs)) throw new ConflictFail(normalizeRow(current));
    for (const [field] of refs)
      clauses.push(Object.hasOwn(current, field) ? mongoSnapshotField(field, current[field]) : { [field]: { $exists: false } });
  }
  return clauses.length === 1 ? match : { $and: clauses };
}

export class MongoDriver implements DbDriver {
  readonly engine = 'mongodb' as const;
  readonly readOnly: boolean;
  readonly database: string;
  readonly #client: MongoClientLike;
  readonly #db: MongoDbLike;
  #closed = false;

  constructor(client: MongoClientLike, opts: { database: string; readOnly: boolean }) {
    this.#client = client;
    this.database = opts.database || 'test';
    this.readOnly = opts.readOnly;
    this.#db = client.db(this.database);
  }

  static async open(summary: DbConnectionSummary, creds: DbCredentials): Promise<MongoDriver> {
    const uri = buildMongoUri(summary, creds);
    const options: MongoClientOptions = {
      maxPoolSize: 2,
      serverSelectionTimeoutMS: 10_000,
      connectTimeoutMS: 10_000,
      socketTimeoutMS: 30_000,
      directConnection: false,
      ...(creds.authSource ? { authSource: creds.authSource } : {}),
      ...(summary.ssl ? { tls: true, ...(creds.tlsCa ? { ca: creds.tlsCa } : {}) } : {}),
    };
    const client = new MongoClient(uri, options);
    try {
      await client.connect();
    } catch (e) {
      await client.close().catch(() => {});
      throw mapMongoError(e);
    }
    return new MongoDriver(client, {
      database: summary.database || 'test',
      readOnly: summary.readOnly,
    });
  }

  #assertOpen(): void {
    if (this.#closed) throw new Fail('session_closed', 410, 'database session is closed');
  }

  #assertWritable(): void {
    if (this.readOnly) throw new Fail('read_only', 403, 'connection is configured as read-only');
  }

  async #assertCollectionExists(name: string): Promise<string> {
    const clean = assertMongoCollection(name);
    const list = await this.#db.listCollections({ name: clean }, { nameOnly: true }).toArray();
    if (!list.some((c) => c.name === clean)) {
      throw new Fail('not_found', 404, `unknown collection: ${clean}`);
    }
    return clean;
  }

  async ping(): Promise<void> {
    this.#assertOpen();
    try {
      await this.#db.command({ ping: 1 });
    } catch (e) {
      throw mapMongoError(e);
    }
  }

  async schema(): Promise<DbSchemaResult> {
    this.#assertOpen();
    try {
      const list = await this.#db.listCollections({}, { nameOnly: true }).toArray();
      const names = list
        .map((c) => c.name)
        .filter((n) => !n.startsWith('system.'))
        .sort((a, b) => a.localeCompare(b));
      const objects: DbObject[] = [];
      for (const name of names) {
        const sample = (await this.#db.collection(name).find({}).limit(20).toArray()).map((r) => normalizeRow(r));
        objects.push({
          name,
          kind: 'collection',
          columns: inferColumns(sample),
        });
      }
      return {
        engine: 'mongodb',
        database: this.database,
        readOnly: this.readOnly,
        objects,
      };
    } catch (e) {
      throw mapMongoError(e);
    }
  }

  async queryRows(input: QueryRowsInput): Promise<QueryRowsResult> {
    this.#assertOpen();
    try {
      const colName = await this.#assertCollectionExists(input.table);
      const col = this.#db.collection(colName);
      const page = Math.min(MAX_PAGE, Math.max(1, Math.trunc(input.page ?? 1)));
      const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(input.pageSize ?? DEFAULT_PAGE_SIZE)));
      const filter = buildMongoFilter(input.filters ?? [], coerceMongoValue);
      const sort = buildMongoSort(input.sort ?? []);
      const total = await col.countDocuments(filter);
      let cursor = col.find(filter);
      if (Object.keys(sort).length > 0) cursor = cursor.sort(sort);
      const rawDocs = await cursor
        .skip((page - 1) * pageSize)
        .limit(pageSize)
        .toArray();
      const rows = normalizeRowsBounded(rawDocs, { primaryKeys: ['_id'] });
      return {
        columns: inferColumns(rows),
        rows,
        page,
        pageSize,
        total,
        hasMore: (page - 1) * pageSize + rows.length < total,
        primaryKeys: ['_id'],
        readOnly: this.readOnly,
      };
    } catch (e) {
      throw mapMongoError(e);
    }
  }

  async fetchCell(input: FetchCellInput): Promise<FetchCellResult> {
    this.#assertOpen();
    try {
      const colName = await this.#assertCollectionExists(input.table);
      if (!Object.hasOwn(input.key, '_id') || input.key._id === null || input.key._id === undefined || isTruncatedRef(input.key._id)) {
        throw new Fail('bad_request', 400, 'missing or invalid _id key for MongoDB document');
      }
      const field = assertMongoField(input.column, 'cell field');
      const col = this.#db.collection(colName);
      const doc = await byId(col, coerceMongoValue('_id', input.key._id));
      if (!doc) throw new Fail('not_found', 404, 'document not found');
      return materializeFullCell(Object.hasOwn(doc, field) ? doc[field] : undefined, input.maxBytes);
    } catch (e) {
      throw mapMongoError(e);
    }
  }

  async insertRow(input: InsertRowInput): Promise<InsertRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    try {
      const colName = await this.#assertCollectionExists(input.table);
      const doc = sanitizeMongoDoc(coerceMongoValue('', input.values) as Record<string, unknown>, { allowId: true });
      const col = this.#db.collection(colName);
      const res = await col.insertOne(doc);
      const found = await byId(col, res.insertedId);
      return {
        inserted: 1,
        row: normalizeRow(found ?? { _id: res.insertedId, ...doc }),
      };
    } catch (e) {
      throw mapMongoError(e);
    }
  }

  async updateRow(input: UpdateRowInput): Promise<UpdateRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    try {
      const colName = await this.#assertCollectionExists(input.table);
      const col = this.#db.collection(colName);
      assertNoTruncatedKeyOrChanges(input.key, ['_id'], input.original, input.changes);
      const setDoc = sanitizeMongoDoc(coerceMongoValue('', input.changes) as Record<string, unknown>, { allowId: false });
      if (Object.keys(setDoc).length === 0) {
        throw new Fail('bad_request', 400, 'at least one field change is required');
      }
      const match = await matchSnapshot(col, input, exact, setDoc);
      const res = await col.updateOne(match, { $set: setDoc }, exact);
      if (!res.matchedCount) throw await conflict(col, input.key._id);
      const after = await byId(col, coerceMongoValue('_id', input.key._id));
      return {
        updated: res.matchedCount,
        ...(after ? { row: normalizeRow(after) } : {}),
      };
    } catch (e) {
      throw mapMongoError(e);
    }
  }

  async deleteRow(input: DeleteRowInput): Promise<DeleteRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    try {
      const colName = await this.#assertCollectionExists(input.table);
      const col = this.#db.collection(colName);
      const match = await matchSnapshot(col, input);
      const res = await col.deleteOne(match, exact);
      if (!res.deletedCount) throw await conflict(col, input.key._id);
      return { deleted: res.deletedCount };
    } catch (e) {
      throw mapMongoError(e);
    }
  }

  async #deleteBatch(col: MongoCollectionLike, rows: Snapshot[], options: ExactOptions) {
    const matches = [];
    // A small request can expand many truncated previews back into whole
    // BSON values. Charge the expanded predicates before retaining them.
    let bytes = BSON.calculateObjectSize({ $or: [] });
    for (const row of rows) {
      const predicate = await matchSnapshot(col, row, options);
      bytes += BSON.calculateObjectSize(predicate) + String(matches.length).length + 2;
      if (bytes > MAX_ROWS_RESPONSE_BYTES) throw new Fail('too_large', 413, 'batch predicate exceeds the page byte limit');
      matches.push(predicate);
    }
    const filter = { $or: matches };
    if ((await col.countDocuments(filter, options)) !== matches.length) {
      for (const [i, match] of matches.entries()) {
        if (!(await col.findOne(match, options))) throw await conflict(col, rows[i]!.key._id, options);
      }
      // Repeated keys cannot satisfy the requested number of distinct rows.
      throw new ConflictFail(null);
    }
    const res = await col.deleteMany(filter, options);
    if (options.session && res.deletedCount !== matches.length) throw new ConflictFail(null);
    return { deleted: res.deletedCount };
  }

  async deleteRows(input: DeleteRowsInput): Promise<DeleteRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    if (!input.rows.length) throw new Fail('bad_request', 400, 'empty delete');
    if (input.rows.length === 1) return this.deleteRow({ ...input.rows[0]!, table: input.table });
    try {
      const col = this.#db.collection(await this.#assertCollectionExists(input.table));
      const hello = (await this.#db.command({ hello: 1 })) as { setName?: string; msg?: string };
      if (!hello.setName && hello.msg !== 'isdbgrid') return await this.#deleteBatch(col, input.rows, exact);
      // Use one snapshot on a replica set or router. Do not replay a
      // destructive transaction or fall back after an uncertain commit.
      const session = this.#client.startSession?.();
      if (!session) throw new Fail(QueryFailCode.QueryFailed, 400, 'transaction unavailable');
      try {
        session.startTransaction({ readConcern: { level: 'snapshot' } });
        const result = await this.#deleteBatch(col, input.rows, { ...exact, session });
        await session.commitTransaction();
        return result;
      } catch (error) {
        if (session.inTransaction()) {
          await session.abortTransaction().catch(() => {});
          if ((error as { code?: number })?.code === 112) throw new ConflictFail(null);
        }
        throw error;
      } finally {
        await session.endSession();
      }
    } catch (error) {
      throw mapMongoError(error);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#client.close();
  }
}
