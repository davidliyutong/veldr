// MongoDB adapter backed by the official `mongodb` JavaScript driver.
// All filter/sort/update fields are strictly validated against operator
// injection ($-prefixed segments forbidden, values wrapped in explicit
// operators), and single-document updates/deletes verify original field
// values atomically to detect concurrent conflicts (409 conflict).
import { MongoClient, ObjectId, type MongoClientOptions } from 'mongodb';
import { Fail } from '#kernel/fail.ts';
import { classifySystemError } from '#shared/lib/syserr.ts';
import {
  assertMongoCollection,
  assertMongoField,
  buildMongoFilter,
  buildMongoOptimisticMatch,
  buildMongoSort,
  sanitizeMongoDoc,
} from '../query.ts';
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
  MAX_CELL_EXPORT_BYTES,
  MAX_CELL_FULL_BYTES,
  MAX_PAGE,
  MAX_PAGE_SIZE,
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
} from '../types.ts';

export interface MongoCursorLike {
  sort(spec: Record<string, 1 | -1>): MongoCursorLike;
  skip(n: number): MongoCursorLike;
  limit(n: number): MongoCursorLike;
  toArray(): Promise<Record<string, unknown>[]>;
}

export interface MongoCollectionLike {
  find(filter: Record<string, unknown>): MongoCursorLike;
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  insertOne(doc: Record<string, unknown>): Promise<{ insertedId: unknown }>;
  updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<{ matchedCount: number; modifiedCount: number }>;
  deleteOne(filter: Record<string, unknown>): Promise<{ deletedCount: number }>;
  deleteMany(filter: Record<string, unknown>): Promise<{ deletedCount: number }>;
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
    return new MongoDriver(client as unknown as MongoClientLike, {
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
      const doc = await col.findOne({ _id: { $eq: coerceMongoValue('_id', input.key._id) } });
      if (!doc) throw new Fail('not_found', 404, 'document not found');
      const cap = Math.min(Math.max(1, input.maxBytes ?? MAX_CELL_FULL_BYTES), MAX_CELL_EXPORT_BYTES);
      return materializeFullCell(Object.hasOwn(doc, field) ? doc[field] : undefined, cap);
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
      const found = await col.findOne({ _id: { $eq: res.insertedId } });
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
      let match = buildMongoOptimisticMatch(input.key, input.original, coerceMongoValue);
      const setDoc = sanitizeMongoDoc(coerceMongoValue('', input.changes) as Record<string, unknown>, { allowId: false });
      if (Object.keys(setDoc).length === 0) {
        throw new Fail('bad_request', 400, 'at least one field change is required');
      }
      const truncatedRefs = extractTruncatedRefs(input.original);
      if (truncatedRefs.length > 0) {
        const cur = await col.findOne({ _id: { $eq: coerceMongoValue('_id', input.key._id) } });
        if (!cur) throw new ConflictFail(null);
        if (!verifyTruncatedColumns(cur, truncatedRefs)) throw new ConflictFail(normalizeRow(cur));
        const extra = truncatedRefs.map(([k]) => (Object.hasOwn(cur, k) ? { [k]: { $eq: cur[k] } } : { [k]: { $exists: false } }));
        match = { $and: [match, ...extra] };
      }
      const res = await col.updateOne(match, { $set: setDoc });
      if (res.matchedCount === 0) {
        const cur = await col.findOne({ _id: { $eq: coerceMongoValue('_id', input.key._id) } });
        throw new ConflictFail(cur ? normalizeRow(cur) : null);
      }
      const after = await col.findOne({ _id: { $eq: coerceMongoValue('_id', input.key._id) } });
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
      let match = buildMongoOptimisticMatch(input.key, input.original, coerceMongoValue);
      const truncatedRefs = extractTruncatedRefs(input.original);
      if (truncatedRefs.length > 0) {
        const cur = await col.findOne({ _id: { $eq: coerceMongoValue('_id', input.key._id) } });
        if (!cur) throw new ConflictFail(null);
        if (!verifyTruncatedColumns(cur, truncatedRefs)) throw new ConflictFail(normalizeRow(cur));
        const extra = truncatedRefs.map(([k]) => (Object.hasOwn(cur, k) ? { [k]: { $eq: cur[k] } } : { [k]: { $exists: false } }));
        match = { $and: [match, ...extra] };
      }
      const res = await col.deleteOne(match);
      if (res.deletedCount === 0) {
        const cur = await col.findOne({ _id: { $eq: coerceMongoValue('_id', input.key._id) } });
        throw new ConflictFail(cur ? normalizeRow(cur) : null);
      }
      return { deleted: res.deletedCount };
    } catch (e) {
      throw mapMongoError(e);
    }
  }

  /** MongoDB has no transaction outside a replica set: every document is
   * checked against its snapshot first (none goes when one changed or went:
   * 409 conflict), then all go in one deleteMany whose filter is those same
   * checks, so a document changed between the two stays and the count says
   * how many went. */
  async deleteRows(input: DeleteRowsInput): Promise<DeleteRowResult> {
    this.#assertOpen();
    this.#assertWritable();
    try {
      const colName = await this.#assertCollectionExists(input.table);
      const col = this.#db.collection(colName);
      const matches: Record<string, unknown>[] = [];
      for (const r of input.rows) {
        let match = buildMongoOptimisticMatch(r.key, r.original, coerceMongoValue);
        const truncatedRefs = extractTruncatedRefs(r.original);
        if (truncatedRefs.length > 0) {
          const cur = await col.findOne({ _id: { $eq: coerceMongoValue('_id', r.key._id) } });
          if (!cur) throw new ConflictFail(null);
          if (!verifyTruncatedColumns(cur, truncatedRefs)) throw new ConflictFail(normalizeRow(cur));
          const extra = truncatedRefs.map(([k]) => (Object.hasOwn(cur, k) ? { [k]: { $eq: cur[k] } } : { [k]: { $exists: false } }));
          match = { $and: [match, ...extra] };
        }
        matches.push(match);
      }
      const filter = matches.length === 1 ? matches[0]! : { $or: matches };
      if ((await col.countDocuments(filter)) < matches.length) {
        for (const [i, match] of matches.entries()) {
          if (await col.findOne(match)) continue;
          const cur = await col.findOne({ _id: { $eq: coerceMongoValue('_id', input.rows[i]!.key._id) } });
          throw new ConflictFail(cur ? normalizeRow(cur) : null);
        }
      }
      const res = await col.deleteMany(filter);
      return { deleted: res.deletedCount };
    } catch (e) {
      throw mapMongoError(e);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.#client.close();
  }
}
