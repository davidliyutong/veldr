import { Database } from 'bun:sqlite';
import type { SqlBatchStatement, SqlDatabase, SqlParam, SqlRunResult } from './adapter';

/**
 * Local SQLite adapter backed by bun:sqlite for the local debug signaling
 * server and offline unit/integration tests.
 */
export class BunSqliteAdapter implements SqlDatabase {
  readonly raw: Database;

  constructor(filename = ':memory:') {
    this.raw = new Database(filename, { create: true });
    this.raw.exec('PRAGMA foreign_keys = ON;');
    if (filename !== ':memory:') {
      this.raw.exec('PRAGMA journal_mode = WAL;');
    }
  }

  async first<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | null> {
    const stmt = this.raw.query(sql);
    const row = stmt.get(...params);
    return (row as T | null) ?? null;
  }

  async all<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const stmt = this.raw.query(sql);
    return stmt.all(...params) as T[];
  }

  async run(sql: string, params: SqlParam[] = []): Promise<SqlRunResult> {
    const stmt = this.raw.query(sql);
    const res = stmt.run(...params);
    return { changes: Number(res.changes ?? 0) };
  }

  async exec(sql: string): Promise<void> {
    this.raw.exec(sql);
  }

  async batch(statements: SqlBatchStatement[]): Promise<SqlRunResult[]> {
    if (statements.length === 0) return [];
    const tx = this.raw.transaction((stmts: SqlBatchStatement[]) => {
      const out: SqlRunResult[] = [];
      for (const s of stmts) {
        const res = this.raw.query(s.sql).run(...(s.params ?? []));
        out.push({ changes: Number(res.changes ?? 0) });
      }
      return out;
    });
    return tx(statements);
  }

  close(): void {
    this.raw.close();
  }
}

/**
 * Minimal D1Database shim backed by a local SqlDatabase (BunSqliteAdapter) so
 * Worker components (`HubSignalingDO`, `handleWorkerFetch`, etc.) run through
 * the same D1SqlAdapter path in the local dev server and offline tests.
 */
export function createD1Shim(sqlite: SqlDatabase): D1Database {
  const makePrepared = (sql: string, bound: unknown[] = []) => {
    const stmt = {
      bind(...params: unknown[]) {
        return makePrepared(sql, params);
      },
      async first<T = unknown>(col?: string): Promise<T | null> {
        const row = await sqlite.first<Record<string, unknown>>(sql, bound as SqlParam[]);
        if (!row) return null;
        return (col ? row[col] : row) as T;
      },
      async all<T = Record<string, unknown>>() {
        const results = await sqlite.all<T>(sql, bound as SqlParam[]);
        return { results, success: true, meta: { changes: 0 } };
      },
      async run() {
        const res = await sqlite.run(sql, bound as SqlParam[]);
        return { success: true, meta: { changes: res.changes } };
      },
      _sql: sql,
      _params: bound,
    };
    return stmt;
  };

  return {
    prepare(sql: string) {
      return makePrepared(sql) as unknown as D1PreparedStatement;
    },
    async exec(sql: string) {
      await sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
    async batch(stmts: Array<{ _sql: string; _params: unknown[] }>) {
      const results = await sqlite.batch(stmts.map((s) => ({ sql: s._sql, params: s._params as SqlParam[] })));
      return results.map((r) => ({ results: [], success: true, meta: { changes: r.changes } }));
    },
  } as unknown as D1Database;
}
