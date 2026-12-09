// Re-exports pure SQLite header/extension sniffing from web/src/lib/sqliteSniff
// so internal callers and tests keep working seamlessly.
export { hasSqliteExtension, hasSqliteHeader, sniffSqliteFile, SQLITE_EXTENSIONS, SQLITE_HEADER } from '../../lib/sqliteSniff';
