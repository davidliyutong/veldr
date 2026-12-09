// The Worker's binding of SqlDatabase to Cloudflare D1. Kept apart from
// adapter.ts, whose interfaces the core modules (and the Mobile PWA's
// contract tests, which import them) use without the Workers' global types.
import type { SqlBatchStatement, SqlDatabase, SqlParam, SqlRunResult } from './adapter';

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
