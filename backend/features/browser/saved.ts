// The manual port forwards as they are kept (forwards.ts ForwardStore):
// table browser_forwards of the hub's database (hub-<host>.db beside the
// settings file, named for this host and private to the user:
// #shared/store/hubdb.ts), one row for a machine's port. A row is written
// when a manual forward is made or changed and removed when it is stopped,
// becomes an auto forward or its machine is removed, so the table holds at
// most the forwards' bound (MAX_FORWARDS). Tables of a newer version are
// read, not written. A hub without a settings file keeps nothing.
import { hubDBBeside, NewerError, openShared, type DB } from '#shared/store/index.ts';
import { MAX_FORWARDS, sanitizeLabel, type ForwardStore, type SavedForward } from './forwards.ts';

const FEATURE = 'browser';

const MIGRATIONS = [
  `CREATE TABLE browser_forwards (
		machine TEXT NOT NULL,
		port INTEGER NOT NULL,
		local INTEGER NOT NULL,
		label TEXT,
		target TEXT NOT NULL,
		created TEXT NOT NULL,
		PRIMARY KEY (machine, port)
	);`,
  // The machine's host keys when it was kept (a JSON list of fingerprints).
  `ALTER TABLE browser_forwards ADD COLUMN host_keys TEXT;`,
];

/** The hub's database beside settingsFile; "" for "". */
export function forwardsDBFile(settingsFile: string): string {
  return hubDBBeside(settingsFile, 'settings');
}

interface Row {
  machine: unknown;
  port: unknown;
  local: unknown;
  label: unknown;
  target: unknown;
  created: unknown;
  host_keys: unknown;
}

/** A fingerprint as ssh-keygen gives it. */
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

/** The host keys a row keeps: its fingerprints, at most 8; none for
 * anything else. */
function keysOf(v: unknown): string[] | undefined {
  if (typeof v !== 'string') return undefined;
  try {
    const list: unknown = JSON.parse(v);
    const keys = Array.isArray(list) ? list.filter((k): k is string => typeof k === 'string' && FINGERPRINT.test(k)).slice(0, 8) : [];
    return keys.length ? keys : undefined;
  } catch {
    return undefined;
  }
}

const portIn = (v: unknown, min: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= 65535;

export class SavedForwards implements ForwardStore {
  readonly #file: string;
  readonly #log: (line: string) => void;
  #newerTold = false;

  constructor(file: string, log: (line: string) => void) {
    this.#file = file;
    this.#log = log;
  }

  #use<T>(fn: (db: DB, writable: boolean) => T): T {
    const db = openShared(this.#file);
    try {
      let writable = true;
      try {
        db.migrate(FEATURE, MIGRATIONS);
      } catch (e) {
        if (!(e instanceof NewerError) || e.version < MIGRATIONS.length) throw e;
        writable = false;
        if (!this.#newerTold) {
          this.#newerTold = true;
          this.#log('browser: the kept forwards are of a newer version: read, not written');
        }
      }
      return fn(db, writable);
    } finally {
      db.close();
    }
  }

  /** The kept forwards, at most MAX_FORWARDS; rows that are no forward
   * (a port out of range, a local port the hub never asks for) are left
   * out. */
  list(): SavedForward[] {
    if (!this.#file) return [];
    return this.#use((db) => {
      const out: SavedForward[] = [];
      for (const r of db.all<Row>(
        'SELECT machine, port, local, label, target, created, host_keys FROM browser_forwards ORDER BY machine, port',
      )) {
        if (typeof r.machine !== 'string' || !r.machine || !portIn(r.port, 1) || !portIn(r.local, 1024)) continue;
        if (typeof r.target !== 'string' || typeof r.created !== 'string') continue;
        const label = sanitizeLabel(typeof r.label === 'string' ? r.label : undefined);
        const hostKeys = keysOf(r.host_keys);
        out.push({
          m: r.machine,
          port: r.port,
          local: r.local,
          ...(label ? { label } : {}),
          created: r.created,
          target: r.target,
          ...(hostKeys ? { hostKeys } : {}),
        });
        if (out.length >= MAX_FORWARDS) break;
      }
      return out;
    });
  }

  put(f: SavedForward): void {
    if (!this.#file) return;
    this.#use((db, writable) => {
      if (!writable) return;
      db.run(
        `INSERT INTO browser_forwards (machine, port, local, label, target, created, host_keys) VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (machine, port) DO UPDATE SET local = excluded.local, label = excluded.label, target = excluded.target,
				 created = excluded.created, host_keys = excluded.host_keys`,
        f.m,
        f.port,
        f.local,
        f.label ?? null,
        f.target,
        f.created,
        f.hostKeys?.length ? JSON.stringify(f.hostKeys) : null,
      );
    });
  }

  remove(m: string, port: number): void {
    if (!this.#file) return;
    this.#use((db, writable) => {
      if (writable) db.run('DELETE FROM browser_forwards WHERE machine = ? AND port = ?', m, port);
    });
  }

  removeMachine(m: string): void {
    if (!this.#file) return;
    this.#use((db, writable) => {
      if (writable) db.run('DELETE FROM browser_forwards WHERE machine = ?', m);
    });
  }
}
