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
