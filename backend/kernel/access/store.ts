// The grants (index.ts) in the hub's database (hub-<host>[-<id>].db beside
// the settings file, #shared/store/hubdb.ts), table access_grants. Its
// first migration gives every user admin. The hub reads them once when it
// starts, before it serves, on its own thread: a handful of rows.
import { NewerError, openShared } from '#shared/store/index.ts';
import { isLevel, type Grant } from './index.ts';

const MIGRATIONS: readonly string[] = [
  `CREATE TABLE access_grants (
		subject TEXT NOT NULL,
		tag TEXT NOT NULL,
		level TEXT NOT NULL,
		PRIMARY KEY (subject, tag)
	);
	INSERT INTO access_grants (subject, tag, level) VALUES ('*', '*', 'admin');`,
];

/** The grants in the database at path, created with the first migration
 * when missing; a database whose grants a newer program migrated further
 * is read and not written. Throws when the database cannot be read. */
export function loadGrants(path: string): Grant[] {
  const db = openShared(path);
  try {
    try {
      db.migrate('access', MIGRATIONS);
    } catch (e) {
      if (!(e instanceof NewerError && e.version >= MIGRATIONS.length)) throw e;
    }
    return db
      .all<{ subject: string; tag: string; level: string }>('SELECT subject, tag, level FROM access_grants')
      .flatMap((r) => (isLevel(r.level) ? [{ subject: String(r.subject), tag: String(r.tag), level: r.level }] : []));
  } finally {
    db.close();
  }
}
