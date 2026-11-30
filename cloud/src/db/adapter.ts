export type SqlParam = string | number | null | Uint8Array;

export interface SqlRunResult {
  changes: number;
}

export interface SqlBatchStatement {
  sql: string;
  params?: SqlParam[];
}

/**
 * Minimal database interface shared identically between Cloudflare D1
 * (in the production Worker) and local SQLite (bun:sqlite for debug server & tests).
 */
export interface SqlDatabase {
  first<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T | null>;
  all<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  run(sql: string, params?: SqlParam[]): Promise<SqlRunResult>;
  exec(sql: string): Promise<void>;
  batch(statements: SqlBatchStatement[]): Promise<SqlRunResult[]>;
}

/**
 * Wraps a Cloudflare D1Database binding into SqlDatabase.
 */
export class D1SqlAdapter implements SqlDatabase {
  private readonly db: D1Database;

  constructor(db: D1Database) {
    this.db = db;
  }

  async first<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | null> {
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const row = await stmt.first<T>();
    return row ?? null;
  }

  async all<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const res = await stmt.all<T>();
    return res.results ?? [];
  }

  async run(sql: string, params: SqlParam[] = []): Promise<SqlRunResult> {
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const res = await stmt.run();
    return { changes: res.meta?.changes ?? 0 };
  }

  async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }

  async batch(statements: SqlBatchStatement[]): Promise<SqlRunResult[]> {
    if (statements.length === 0) return [];
    const prepared = statements.map((s) =>
      s.params && s.params.length > 0 ? this.db.prepare(s.sql).bind(...s.params) : this.db.prepare(s.sql),
    );
    const results = await this.db.batch(prepared);
    return results.map((r) => ({ changes: r.meta?.changes ?? 0 }));
  }
}
