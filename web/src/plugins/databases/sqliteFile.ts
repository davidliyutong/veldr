// Telling a SQLite database from other files: by the 16 bytes every SQLite 3
// database starts with, which the machine side checks again before it opens
// one (backend/features/databases/machine.ts resolveSqliteFile). A name's
// extension is a hint only, for menus offered before any byte is read.
import { readFileHead } from '../../lib/files';

/** The header every SQLite 3 database file starts with. */
export const SQLITE_HEADER: Uint8Array = new TextEncoder().encode('SQLite format 3\0');

/** The extensions SQLite databases are commonly named with. */
export const SQLITE_EXTENSIONS = ['db', 'sqlite', 'sqlite3'] as const;

const EXTENSION = new RegExp(`\\.(?:${SQLITE_EXTENSIONS.join('|')})$`, 'i');

/** Whether bytes start with SQLite's header. */
export function hasSqliteHeader(bytes: Uint8Array): boolean {
  return bytes.length >= SQLITE_HEADER.length && SQLITE_HEADER.every((b, i) => bytes[i] === b);
}

/** Whether a path is named as SQLite databases commonly are (a hint, not
 * proof: hasSqliteHeader is). */
export function hasSqliteExtension(path: string): boolean {
  return EXTENSION.test(path);
}

/** Whether a file of machine m starts with SQLite's header, reading no more
 * than the header; false when it cannot be read. */
export async function sniffSqliteFile(m: string, path: string, signal?: AbortSignal): Promise<boolean> {
  const head = await readFileHead(m, path, SQLITE_HEADER.length, signal);
  return !!head && hasSqliteHeader(head);
}
