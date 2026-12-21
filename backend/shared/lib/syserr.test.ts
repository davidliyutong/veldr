import { describe, expect, test } from 'bun:test';
import { DatabaseSync } from 'node:sqlite';
import { Fail } from './fail.ts';
import { createRedactor } from './redact.ts';
import { classifySystemError, failFromSystemError } from './syserr.ts';

describe('SystemErrorClassifier', () => {
  test('classifies real node:sqlite ERR_SQLITE_ERROR errors and extended errcode via cause chain', () => {
    // Trigger a genuine node:sqlite SQLITE_FULL (errcode 13) using max_page_count.
    const db = new DatabaseSync(':memory:');
    let realErr: unknown;
    try {
      db.exec('PRAGMA page_size = 1024; PRAGMA max_page_count = 2; CREATE TABLE t(x BLOB);');
      db.prepare('INSERT INTO t VALUES (?)').run(Buffer.alloc(16 * 1024, 0x41));
    } catch (e) {
      realErr = e;
    } finally {
      db.close();
    }
    expect(realErr).toBeDefined();
    expect((realErr as { code?: string; errcode?: number }).code).toBe('ERR_SQLITE_ERROR');
    expect(((realErr as { errcode?: number }).errcode ?? 0) & 0xff).toBe(13);

    const direct = classifySystemError(realErr);
    expect(direct).toMatchObject({ code: 'no_space', httpStatus: 507 });

    // Wrapped as store.ts does (`new Error("store: <file>: ...", { cause: e })`).
    const wrapped = new Error(`store: termcore.db: ${(realErr as Error).message}`, { cause: realErr });
    expect(classifySystemError(wrapped)).toMatchObject({ code: 'no_space', httpStatus: 507 });

    // Extended SQLITE_FULL (13 | (1 << 8) = 269) and SQLITE_IOERR_WRITE (10 | (3 << 8) = 778).
    const extFull = Object.assign(new Error('disk full'), { code: 'ERR_SQLITE_ERROR', errcode: 13 | (1 << 8) });
    expect(classifySystemError(new Error('outer', { cause: extFull }))).toMatchObject({ code: 'no_space', httpStatus: 507, errno: 269 });

    const ioWrite = Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR', errcode: 10 | (3 << 8) });
    expect(classifySystemError(ioWrite)).toMatchObject({ code: 'no_space', httpStatus: 507, errno: 778 });
  });

  test('classifies POSIX system errors, SQLite codes, PG 53100, and MySQL 1114', () => {
    const cases: Array<[unknown, string, number]> = [
      [Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }), 'no_space', 507],
      [Object.assign(new Error('EDQUOT: disk quota exceeded'), { code: 'EDQUOT' }), 'no_space', 507],
      [Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' }), 'read_only_fs', 403],
      [Object.assign(new Error('readonly db'), { code: 'ERR_SQLITE_ERROR', errcode: 8 }), 'read_only_fs', 403],
      [Object.assign(new Error('EACCES'), { code: 'EACCES' }), 'denied', 403],
      [Object.assign(new Error('EPERM'), { code: 'EPERM' }), 'denied', 403],
      [Object.assign(new Error('cant open'), { code: 'ERR_SQLITE_ERROR', errcode: 14 }), 'denied', 403],
      [Object.assign(new Error('corrupt'), { code: 'ERR_SQLITE_ERROR', errcode: 11 }), 'corrupt_store', 500],
      [Object.assign(new Error('not a db'), { code: 'ERR_SQLITE_ERROR', errcode: 26 }), 'corrupt_store', 500],
      [Object.assign(new Error('busy'), { code: 'ERR_SQLITE_ERROR', errcode: 5 }), 'busy', 503],
      [Object.assign(new Error('locked'), { code: 'ERR_SQLITE_ERROR', errcode: 6 }), 'busy', 503],
      [Object.assign(new Error('too many open files'), { code: 'EMFILE' }), 'limit_exhausted', 503],
      [Object.assign(new Error('table overflow'), { code: 'ENFILE' }), 'limit_exhausted', 503],
      [Object.assign(new Error('resource temp unavailable'), { code: 'EAGAIN' }), 'limit_exhausted', 503],
      [Object.assign(new Error('socket path too long'), { code: 'ENAMETOOLONG' }), 'path_too_long', 409],
      [Object.assign(new Error('missing file'), { code: 'ENOENT' }), 'not_found', 404],
      [Object.assign(new Error('permission denied'), { code: 'denied' }), 'denied', 403],
      [Object.assign(new Error('resource busy'), { code: 'busy' }), 'busy', 503],
      [Object.assign(new Error('not found'), { code: 'not_found' }), 'not_found', 404],
      [Object.assign(new Error('could not extend file'), { code: '53100' }), 'no_space', 507],
      [Object.assign(new Error('The table is full'), { errno: 1114 }), 'no_space', 507],
      [Object.assign(new Error('bun sqlite full'), { name: 'SQLiteError', errno: 13 }), 'no_space', 507],
    ];
    for (const [err, code, httpStatus] of cases) {
      expect(classifySystemError(err)).toMatchObject({ code, httpStatus });
    }
  });

  test('guards against cyclic Error.cause chains', () => {
    const a: Error & { cause?: unknown } = new Error('cycle a');
    const b: Error & { cause?: unknown } = new Error('cycle b', { cause: a });
    a.cause = b;
    expect(classifySystemError(a)).toBeUndefined();
  });

  test('failFromSystemError preserves Fail, classifies system errors, and redacts details', () => {
    const existing = new Fail('custom_code', 418, 'teapot');
    expect(failFromSystemError(existing, 'fallback')).toBe(existing);

    const r = createRedactor();
    r.register('topSecretValue8899');
    const enospc = Object.assign(new Error('write failed topSecretValue8899 ENOSPC'), { code: 'ENOSPC' });
    const f = failFromSystemError(enospc, 'start_failed', 502, r);
    expect(f.code).toBe('no_space');
    expect(f.status).toBe(507);
    expect(f.detail).toBe('write failed [key] ENOSPC');

    const unknown = failFromSystemError(new Error('mystery sk-1234567890abcdef'), 'start_failed', 502, r);
    expect(unknown.code).toBe('start_failed');
    expect(unknown.status).toBe(502);
    expect(unknown.detail).toBe('mystery [key]');
  });
});
