// @state usage-history | Hub, account, window and alert period | poll, reset or expiry | merge observations from one snapshot | prune only unchanged rows read by this owner | Account observations and alert receipts
// @state usage-reports | Hub, machine, scan options and price revision | new scan, price change or machine removal | rescan or show retained activity without stale prices | evict older reports or forget removed machines | Machine cost reports
// @state-input usage-files | Machine log scans supply report totals
// @state-input price-sessions | A mismatched pricing revision invalidates estimates
import { z } from '../../../backend/shared/vendor/zod.ts';
import { hubDBBeside, openSharedFeature, type DB } from '../../../backend/plugin-api/store.ts';
import { History, removeLocations, type Kept } from './history.ts';
import { account } from '../protocol.ts';

const FEATURE = 'usage';

const MIGRATIONS = [
  `CREATE TABLE usage_windows (
		account TEXT NOT NULL,
		win TEXT NOT NULL,
		points TEXT NOT NULL,
		PRIMARY KEY (account, win)
	);
	CREATE TABLE usage_accounts (
		key TEXT PRIMARY KEY,
		view TEXT NOT NULL
	);
	CREATE TABLE usage_alerts (
		key TEXT PRIMARY KEY,
		record TEXT NOT NULL
	);`,
  `CREATE TABLE usage_machine_costs (
		mc_key TEXT PRIMARY KEY,
		machine TEXT NOT NULL,
		entry BLOB NOT NULL
	);`,
  `CREATE INDEX idx_usage_machine_costs_machine ON usage_machine_costs (machine);`,
];

/** The hub's database beside settingsFile (settings.json →
 * hub-<host>.db; #shared/store/hubdb.ts); "" for a hub without a
 * settings file, which keeps no state. */
export function hubDBFile(settingsFile: string): string {
  return hubDBBeside(settingsFile, 'settings');
}

/** An account as kept (its windows without ids and paces). */
const keptView = account.extend({
  key: z.string(),
  machines: z.array(z.string()).nullish(),
  fetchedAt: z.number().nullish(),
  seenAt: z.number().nullish(),
  issues: z.array(z.object({ machine: z.string(), status: z.string(), code: z.string().nullish() })).nullish(),
});

const points = z.array(z.tuple([z.number(), z.number()])).min(1);
const alertRecord = z.object({ end: z.number() });

const json = (v: unknown) => Buffer.from(JSON.stringify(v));
function parse<T extends z.ZodType>(t: T, v: unknown): z.output<T> | undefined {
  try {
    const r = t.safeParse(JSON.parse(typeof v === 'string' ? v : Buffer.from(v as Uint8Array).toString('utf8')));
    return r.success ? r.data : undefined;
  } catch {
    return undefined;
  }
}

/** What a history read back holds. */
export interface Stored {
  history: HistoryRecords;
  accounts: Kept[];
}

export type HistoryRecords = Pick<History, 'windows' | 'alerts'>;

type StoreMethods = Pick<Store, 'readHistory' | 'writeHistory' | 'readMachineCosts' | 'saveMachineCost' | 'deleteMachineCosts'>;
export type UsageStore = { file: string } & {
  [K in keyof StoreMethods]: (...args: Parameters<StoreMethods[K]>) => ReturnType<StoreMethods[K]> | Promise<ReturnType<StoreMethods[K]>>;
};

/** An account as it is kept (usage_accounts) and the base of its view:
 * its windows, its key, where and when it was seen. */
export const keptJSON = (a: Kept) => {
  const { windows, ...rest } = a.account;
  return {
    ...rest,
    windows: windows ?? [],
    key: a.key,
    machines: a.machines,
    fetchedAt: a.fetchedAt || undefined,
    seenAt: a.seenAt,
    issues: a.issues?.length ? a.issues : undefined,
  };
};

const rawBytes = (data: string | Uint8Array) =>
  typeof data === 'string' ? Buffer.from(data) : Buffer.from(data.buffer, data.byteOffset, data.byteLength);

const historyRows = () => ({
  windows: new Map<string, Buffer>(),
  accounts: new Map<string, Buffer>(),
  alerts: new Map<string, Buffer>(),
});

const tables = {
  windows: ['usage_windows', ['account', 'win'], 'points'],
  accounts: ['usage_accounts', ['key'], 'view'],
  alerts: ['usage_alerts', ['key'], 'record'],
} as const;

const windowKey = (account: string, win: string) => JSON.stringify([account, win]);

// Only the exact rows decoded on this visit (or last committed by it)
// can be replaced or pruned. A different writer, an unreadable row or
// a fresh worker without a baseline must never look like a deletion.
function syncRows(db: DB, name: keyof typeof tables, before: Map<string, Buffer>, next: Map<string, Buffer>) {
  const [table, keys, value] = tables[name];
  const byId = keys.map((k) => k + ' = ?').join(' AND ');
  const match = byId + ` AND CAST(${value} AS BLOB) = ?`;
  let confirmed = true;
  const args = (id: string): string[] => (name === 'windows' ? JSON.parse(id) : [id]);
  for (const [id, old] of before) {
    if (next.has(id)) continue;
    const row = db.run(`DELETE FROM ${table} WHERE ${match}`, ...args(id), old);
    if (!row.changes && db.get(`SELECT 1 FROM ${table} WHERE ${byId}`, ...args(id))) {
      // Keep the original precondition if another writer changed this row.
      next.set(id, old);
      confirmed = false;
    }
  }
  for (const [id, data] of next) {
    const old = before.get(id);
    if (old?.equals(data)) continue;
    const row = old
      ? db.run(`UPDATE ${table} SET ${value} = ? WHERE ${match}`, data, ...args(id), old)
      : db.run(
          `INSERT INTO ${table} (${keys.join(',')}, ${value}) VALUES (${keys.map(() => '?').join(',')}, ?) ON CONFLICT DO NOTHING`,
          ...args(id),
          data,
        );
    if (!row.changes) {
      if (old) next.set(id, old);
      else next.delete(id);
      confirmed = false;
    }
  }
  return confirmed;
}

export class Store {
  readonly file: string;
  private readonly log: (line: string) => void;
  private newerTold = false;
  private saved?: ReturnType<typeof historyRows>;
  private closed = false;

  constructor(file: string, log: (line: string) => void) {
    this.file = file;
    this.log = log;
  }

  /** Runs fn on the database with the feature's tables, and whether they
   * may be written; undefined when it cannot be opened (logged) or for a
   * hub without a database. */
  use<T>(fn: (db: DB, writable: boolean) => T): T | undefined {
    if (!this.file || this.closed) return undefined;
    let db: DB | undefined;
    try {
      const feature = openSharedFeature(this.file, FEATURE, MIGRATIONS);
      db = feature.db;
      return fn(db, feature.writable);
    } catch (e) {
      this.log(`usage: ${(e as Error).message}`);
      return undefined;
    } finally {
      db?.close();
    }
  }

  /** The history and accounts kept; undefined when they cannot be read. */
  readHistory(): { stored: Stored; writable: boolean } | undefined {
    return this.use((connection, writable) => {
      const rows = historyRows();
      let skipped = 0;
      const stored = connection.snapshot((db) => {
        const history = new History();
        for (const r of db.all<{ account: string; win: string; points: Uint8Array | string }>(
          'SELECT account, win, points FROM usage_windows',
        )) {
          const pts = parse(points, r.points);
          if (!pts) {
            skipped++;
            continue;
          }
          rows.windows.set(windowKey(r.account, r.win), rawBytes(r.points));
          let ws = history.windows.get(r.account);
          if (!ws) history.windows.set(r.account, (ws = new Map()));
          ws.set(r.win, pts);
        }
        const accounts: Kept[] = [];
        for (const r of db.all<{ key: string; view: Uint8Array | string }>('SELECT key, view FROM usage_accounts ORDER BY key')) {
          const v = parse(keptView, r.view);
          if (!v || !v.key || v.key !== r.key) {
            skipped++;
            continue;
          }
          rows.accounts.set(r.key, rawBytes(r.view));
          const { key, machines, fetchedAt, seenAt, issues, ...acc } = v;
          accounts.push({
            key,
            account: acc,
            machines: machines ?? [],
            fetchedAt: fetchedAt ?? 0,
            seenAt: seenAt ?? 0,
            issues: issues?.map((i) => ({ machine: i.machine, status: i.status, code: i.code || undefined })),
            notBefore: 0,
          });
        }
        for (const r of db.all<{ key: string; record: Uint8Array | string }>('SELECT key, record FROM usage_alerts')) {
          const rec = parse(alertRecord, r.record);
          if (!rec) {
            skipped++;
            continue;
          }
          rows.alerts.set(r.key, rawBytes(r.record));
          history.alerts.set(r.key, rec);
        }
        return { history, accounts };
      });
      this.saved = rows;
      if (skipped) this.log(`usage: retained ${skipped} unreadable history rows`);
      return { stored, writable };
    });
  }

  /** Only a confirmed commit can retire pending removals. An unavailable
   * database or worker and a conflicting row leave the request unconfirmed. */
  writeHistory(history: HistoryRecords, accounts: Iterable<Kept>): 'saved' | 'reload' | undefined {
    const next = historyRows();
    for (const [k, ws] of history.windows) for (const [id, pts] of ws) next.windows.set(windowKey(k, id), json(pts));
    for (const a of accounts) if (a.key) next.accounts.set(a.key, json(keptJSON(a)));
    for (const [k, rec] of history.alerts) next.alerts.set(k, json(rec));
    return this.use((db, writable) => {
      if (!writable) {
        if (!this.newerTold) this.log("usage: the hub's database is of a newer version: the history is not kept");
        this.newerTold = true;
        return;
      }
      const saved = this.saved;
      if (!saved) {
        // A replacement worker has lost its snapshot. Only an empty store
        // can be populated without first merging the saved rows.
        if (db.get('SELECT 1 FROM usage_windows UNION ALL SELECT 1 FROM usage_accounts UNION ALL SELECT 1 FROM usage_alerts LIMIT 1'))
          return 'reload';
      }
      const before = saved ?? historyRows();
      let confirmed = true;
      db.update(() => {
        for (const table of ['windows', 'accounts', 'alerts'] as const) {
          if (!syncRows(db, table, before[table], next[table])) confirmed = false;
        }
      });
      this.saved = next;
      return confirmed ? 'saved' : undefined;
    });
  }

  /** Each kept cost report's entry by its key (machine|cost key), as JSON;
   * undefined when they cannot be read. */
  readMachineCosts(): { entries: Map<string, unknown>; writable: boolean } | undefined {
    return this.use((db, writable) => {
      const entries = new Map<string, unknown>();
      for (const r of db.all<{ mc_key: string; entry: unknown }>('SELECT mc_key, entry FROM usage_machine_costs')) {
        const e = parse(z.unknown(), r.entry);
        if (e !== undefined) entries.set(r.mc_key, e);
      }
      return { entries, writable };
    });
  }

  /** Writes a machine's cost report entry and removes the evicted ones. */
  saveMachineCost(key: string, machine: string, entry: unknown, evicted: readonly string[]): void {
    this.use((db, writable) => {
      if (!writable) return;
      db.update(() => {
        db.run(
          `INSERT INTO usage_machine_costs (mc_key, machine, entry) VALUES (?, ?, ?)
			ON CONFLICT (mc_key) DO UPDATE SET machine = excluded.machine, entry = excluded.entry WHERE entry != excluded.entry`,
          key,
          machine,
          json(entry),
        );
        for (const k of evicted) db.run('DELETE FROM usage_machine_costs WHERE mc_key = ?', k);
      });
    });
  }

  /** Machine identity is only part of an account. Keep observations and alert receipts. */
  forgetMachine(machine: string): void {
    const feature = openSharedFeature(this.file, FEATURE, MIGRATIONS);
    try {
      if (!feature.writable) throw feature.newer;
      feature.db.update((db) => {
        db.run('DELETE FROM usage_machine_costs WHERE machine = ?', machine);
        for (const row of db.all<{ key: string; view: Uint8Array | string }>('SELECT key, view FROM usage_accounts')) {
          const raw = JSON.parse(rawBytes(row.view).toString('utf8'));
          if (!keptView.safeParse(raw).success || raw.key !== row.key) throw Error('unreadable usage account');
          if (!raw.machines || !removeLocations(raw, (id) => id === machine)) continue;
          if (raw.machines.length) db.run('UPDATE usage_accounts SET view = ? WHERE key = ?', json(raw), row.key);
          else db.run('DELETE FROM usage_accounts WHERE key = ?', row.key);
        }
      });
    } finally {
      feature.db.close();
    }
  }

  /** Removes a machine's cost reports. */
  deleteMachineCosts(machine: string): void {
    this.use((db, writable) => {
      if (writable) db.run('DELETE FROM usage_machine_costs WHERE machine = ?', machine);
    });
  }

  close(): void {
    this.closed = true;
    this.saved = undefined;
  }
}
