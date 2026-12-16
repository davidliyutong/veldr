// Re-exports pure SQLite header/extension sniffing from renderer/src/lib/sqliteSniff
// so internal callers and tests keep working seamlessly.
export { hasSqliteExtension, hasSqliteHeader, sniffSqliteFile, SQLITE_EXTENSIONS, SQLITE_HEADER } from '@host/sqliteSniff';
