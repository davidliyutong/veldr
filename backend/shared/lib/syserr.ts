// Unified SystemErrorClassifier for Node/Bun SystemErrors, node:sqlite
// (ERR_SQLITE_ERROR + errcode & 0xff), bun:sqlite SQLiteError, PostgreSQL/MySQL
// storage errors, and structured child-process exit markers. Walks Error.cause
// chains safely so wrapped errors (such as store.ts's `new Error(..., { cause })`)
// retain their root cause.
import { Fail } from './fail.ts';
import { defaultRedactor, type Redactor } from './redact.ts';

export type SystemErrorCode =
  'no_space' | 'read_only_fs' | 'denied' | 'corrupt_store' | 'busy' | 'limit_exhausted' | 'path_too_long' | 'not_found';

export interface ClassifiedSystemError {
  readonly code: SystemErrorCode;
  readonly httpStatus: 403 | 404 | 409 | 500 | 503 | 507;
  readonly errno?: string | number;
  readonly rawMessage: string;
}

const HTTP_STATUS: Readonly<Record<SystemErrorCode, ClassifiedSystemError['httpStatus']>> = {
  no_space: 507,
  read_only_fs: 403,
  denied: 403,
  corrupt_store: 500,
  busy: 503,
  limit_exhausted: 503,
  path_too_long: 409,
  not_found: 404,
};

/** SQLite extended result code for write I/O failure (SQLITE_IOERR | (3 << 8)). */
const SQLITE_IOERR_WRITE = 10 | (3 << 8); // 778

const MAX_CAUSE_DEPTH = 16;

function makeResult(code: SystemErrorCode, rawMessage: string, errno?: string | number): ClassifiedSystemError {
  return {
    code,
    httpStatus: HTTP_STATUS[code],
    ...(errno !== undefined ? { errno } : {}),
    rawMessage,
  };
}

/** Classifies a SQLite result code (extended or primary). */
export function classifySqliteErrcode(errcode: number, rawMessage: string): ClassifiedSystemError | undefined {
  if (!Number.isInteger(errcode)) return undefined;
  if (errcode === SQLITE_IOERR_WRITE) return makeResult('no_space', rawMessage, errcode);
  const primary = errcode & 0xff;
  switch (primary) {
    case 13: // SQLITE_FULL
      return makeResult('no_space', rawMessage, errcode);
    case 8: // SQLITE_READONLY
      return makeResult('read_only_fs', rawMessage, errcode);
    case 3: // SQLITE_PERM
    case 14: // SQLITE_CANTOPEN
      return makeResult('denied', rawMessage, errcode);
    case 11: // SQLITE_CORRUPT
    case 26: // SQLITE_NOTADB
      return makeResult('corrupt_store', rawMessage, errcode);
    case 5: // SQLITE_BUSY
    case 6: // SQLITE_LOCKED
      return makeResult('busy', rawMessage, errcode);
    default:
      return undefined;
  }
}

/** Classifies a POSIX symbolic errno or database driver string error code. */
export function classifyErrnoName(code: string, rawMessage: string): ClassifiedSystemError | undefined {
  switch (code) {
    case 'ENOSPC':
    case 'EDQUOT':
    case 'SQLITE_FULL':
    case 'SQLITE_IOERR_WRITE':
    case '53100': // PostgreSQL disk_full
    case 'ER_RECORD_FILE_FULL': // MySQL 1114
    case 'ER_DISK_FULL': // MySQL 1021
    case 'no_space':
      return makeResult('no_space', rawMessage, code);
    case 'EROFS':
    case 'SQLITE_READONLY':
    case 'read_only_fs':
      return makeResult('read_only_fs', rawMessage, code);
    case 'EACCES':
    case 'EPERM':
    case 'SQLITE_PERM':
    case 'SQLITE_CANTOPEN':
    case 'denied':
      return makeResult('denied', rawMessage, code);
    case 'SQLITE_CORRUPT':
    case 'SQLITE_NOTADB':
    case 'corrupt_store':
      return makeResult('corrupt_store', rawMessage, code);
    case 'EBUSY':
    case 'SQLITE_BUSY':
    case 'SQLITE_LOCKED':
    case 'busy':
      return makeResult('busy', rawMessage, code);
    case 'EMFILE':
    case 'ENFILE':
    case 'EAGAIN':
    case 'EWOULDBLOCK':
    case 'limit_exhausted':
      return makeResult('limit_exhausted', rawMessage, code);
    case 'ENAMETOOLONG':
    case 'path_too_long':
      return makeResult('path_too_long', rawMessage, code);
    case 'ENOENT':
    case 'not_found':
      return makeResult('not_found', rawMessage, code);
    default:
      return undefined;
  }
}

function classifyMessage(msg: string): ClassifiedSystemError | undefined {
  if (!msg) return undefined;
  if (
    /\b(?:ENOSPC|EDQUOT|SQLITE_FULL|SQLITE_IOERR_WRITE)\b|no space left on device|disk quota exceeded|database or disk is full/i.test(msg)
  ) {
    return makeResult('no_space', msg);
  }
  if (/\b(?:EROFS|SQLITE_READONLY)\b|read-only file system|readonly database/i.test(msg)) {
    return makeResult('read_only_fs', msg);
  }
  if (/\b(?:SQLITE_CORRUPT|SQLITE_NOTADB)\b|database disk image is malformed|file is not a database/i.test(msg)) {
    return makeResult('corrupt_store', msg);
  }
  if (/\b(?:EMFILE|ENFILE)\b|too many open files/i.test(msg)) {
    return makeResult('limit_exhausted', msg);
  }
  if (/\bENAMETOOLONG\b|file name too long/i.test(msg)) {
    return makeResult('path_too_long', msg);
  }
  if (/\b(?:EACCES|EPERM|SQLITE_PERM|SQLITE_CANTOPEN)\b|permission denied|operation not permitted/i.test(msg)) {
    return makeResult('denied', msg);
  }
  if (/\b(?:EBUSY|SQLITE_BUSY|SQLITE_LOCKED)\b|database is locked|resource busy/i.test(msg)) {
    return makeResult('busy', msg);
  }
  if (/\bENOENT\b|no such file or directory/i.test(msg)) {
    return makeResult('not_found', msg);
  }
  return undefined;
}

interface ErrorLike {
  name?: unknown;
  message?: unknown;
  code?: unknown;
  errcode?: unknown;
  errno?: unknown;
  errnum?: unknown;
  cause?: unknown;
  errors?: unknown;
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && typeof (err as ErrorLike).message === 'string') {
    return (err as ErrorLike).message as string;
  }
  return String(err ?? '');
}

function classifySingle(node: unknown, outerMessage: string): ClassifiedSystemError | undefined {
  if (!node || typeof node !== 'object') {
    return typeof node === 'string' ? classifyMessage(node) : undefined;
  }
  const e = node as ErrorLike;
  const msg = typeof e.message === 'string' && e.message ? e.message : outerMessage;

  // 1. node:sqlite (ERR_SQLITE_ERROR + numeric errcode)
  if (typeof e.errcode === 'number') {
    const hit = classifySqliteErrcode(e.errcode, msg);
    if (hit) return hit;
  }

  // 2. MySQL numeric errno (1114 = ER_RECORD_FILE_FULL, 1021 = ER_DISK_FULL)
  if (typeof e.errno === 'number' && (e.errno === 1114 || e.errno === 1021)) {
    return makeResult('no_space', msg, e.errno);
  }

  // 3. bun:sqlite SQLiteError (numeric errno holds SQLite result code)
  if (e.name === 'SQLiteError' && typeof e.errno === 'number') {
    const hit = classifySqliteErrcode(e.errno, msg);
    if (hit) return hit;
  }

  // 4. Symbolic string code (Node SystemError, PG SQLSTATE, MySQL code, veldr-holder/ready_fd code)
  if (typeof e.code === 'string' && e.code) {
    const hit = classifyErrnoName(e.code, msg);
    if (hit) return hit;
  }

  // 5. Symbolic string errno (e.g. structured child-process error JSON `{ errno: 'ENOSPC' }`)
  if (typeof e.errno === 'string' && e.errno) {
    const hit = classifyErrnoName(e.errno, msg);
    if (hit) return hit;
  }

  return undefined;
}

/** Walks err and its `cause` chain (cycle-safe) to classify system/SQLite/DB
 * storage and OS errors into a stable SystemErrorCode. */
export function classifySystemError(err: unknown): ClassifiedSystemError | undefined {
  if (err === null || err === undefined) return undefined;
  const outerMessage = messageOf(err);
  const visited = new Set<unknown>();
  const queue: unknown[] = [err];

  // Pass 1: structured codes/errcodes along cause chain (highest fidelity).
  let steps = 0;
  const seenNodes: unknown[] = [];
  while (queue.length > 0 && steps < MAX_CAUSE_DEPTH) {
    const cur = queue.shift();
    if (cur === null || cur === undefined || visited.has(cur)) continue;
    visited.add(cur);
    seenNodes.push(cur);
    steps++;

    const hit = classifySingle(cur, outerMessage);
    if (hit) return hit;

    if (typeof cur === 'object') {
      const e = cur as ErrorLike;
      if (e.cause !== undefined && !visited.has(e.cause)) queue.push(e.cause);
      if (Array.isArray(e.errors)) {
        for (const sub of e.errors) {
          if (sub !== undefined && !visited.has(sub)) queue.push(sub);
        }
      }
    }
  }

  // Pass 2: fallback message inspection (deepest cause first for root specificity).
  for (let i = seenNodes.length - 1; i >= 0; i--) {
    const msg = messageOf(seenNodes[i]);
    const hit = classifyMessage(msg);
    if (hit) return hit;
  }
  return undefined;
}

/** Converts an unknown error into a redacted Fail using SystemErrorClassifier,
 * falling back to fallbackCode / fallbackStatus when unclassified. */
export function failFromSystemError(err: unknown, fallbackCode: string, fallbackStatus = 500, redactor: Redactor = defaultRedactor): Fail {
  if (err instanceof Fail) return err;
  const classified = classifySystemError(err);
  if (classified) {
    const detail = redactor.redactLine(classified.rawMessage);
    return new Fail(classified.code, classified.httpStatus, detail || classified.code, { detail });
  }
  const raw = messageOf(err);
  const detail = redactor.redactLine(raw);
  return new Fail(fallbackCode, fallbackStatus, detail || fallbackCode, { detail });
}
