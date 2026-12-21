// @state saved-forwards | Hub, machine and remote port | manual forward changed, disabled or stopped | restore matching enabled targets on activation | remove on stop, conversion to automatic or machine removal | Hub manual forward records
// @state-input shared-database | A future browser schema blocks changes to manual registrations
import { hubDBBeside, sharedFeature } from '../../../backend/plugin-api/store.ts';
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
  // Disabled by the user: kept, not made until enabled.
  `ALTER TABLE browser_forwards ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;`,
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
  disabled: unknown;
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
  readonly #use?: ReturnType<typeof sharedFeature>;

  constructor(file: string, log: (line: string) => void) {
    if (file)
      this.#use = sharedFeature(file, FEATURE, MIGRATIONS, () =>
        log('browser: the kept forwards are of a newer version: read, not written'),
      );
  }

  /** The kept forwards, at most MAX_FORWARDS; rows that are no forward
   * (a port out of range, a local port the hub never asks for) are left
   * out. */
  list(): SavedForward[] {
    if (!this.#use) return [];
    return this.#use((db) => {
      const out: SavedForward[] = [];
      for (const r of db.all<Row>(
        'SELECT machine, port, local, label, target, created, host_keys, disabled FROM browser_forwards ORDER BY machine, port',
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
          ...(r.disabled === 1 ? { disabled: true as const } : {}),
        });
        if (out.length >= MAX_FORWARDS) break;
      }
      return out;
    });
  }

  put(f: SavedForward): void {
    this.#use?.((db, writable) => {
      if (!writable) return;
      db.run(
        `INSERT INTO browser_forwards (machine, port, local, label, target, created, host_keys, disabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (machine, port) DO UPDATE SET local = excluded.local, label = excluded.label, target = excluded.target,
				 created = excluded.created, host_keys = excluded.host_keys, disabled = excluded.disabled`,
        f.m,
        f.port,
        f.local,
        f.label ?? null,
        f.target,
        f.created,
        f.hostKeys?.length ? JSON.stringify(f.hostKeys) : null,
        f.disabled ? 1 : 0,
      );
    });
  }

  remove(m: string, port: number): void {
    this.#use?.((db, writable) => {
      if (writable) db.run('DELETE FROM browser_forwards WHERE machine = ? AND port = ?', m, port);
    });
  }

  removeMachine(m: string): void {
    this.#use?.((db, writable) => {
      if (!writable) throw Error('saved forwards are read-only');
      db.run('DELETE FROM browser_forwards WHERE machine = ?', m);
    });
  }
}
