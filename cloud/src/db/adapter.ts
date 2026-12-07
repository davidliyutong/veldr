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
 * (in the production Worker, ./d1.ts) and local SQLite (bun:sqlite for debug
 * server & tests).
 */
export interface SqlDatabase {
  first<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T | null>;
  all<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  run(sql: string, params?: SqlParam[]): Promise<SqlRunResult>;
  exec(sql: string): Promise<void>;
  batch(statements: SqlBatchStatement[]): Promise<SqlRunResult[]>;
}
