// The earlier sessions each user hid from the list of an agent's sessions:
// table chat_hidden_sessions of the hub's database (beside the settings
// file, #shared/store/hubdb.ts), one row for a user's hidden session of a
// machine's agent. Only the hub's list leaves them out: the agents' own
// files are never touched, and a session in a chat stays listed by its
// chat. Rows go when the user shows the session again or the machine is
// removed; past HIDDEN_PER_USER a user's oldest go, and those sessions are
// listed again. A hub without a settings file keeps them in memory. Tables
// of a newer version are read, not written.
import { NewerError, openShared, type DB } from '#shared/store/index.ts';

const FEATURE = 'chat';
const MIGRATIONS = [
  `CREATE TABLE chat_hidden_sessions (
		user TEXT NOT NULL,
		machine TEXT NOT NULL,
		kind TEXT NOT NULL,
		session TEXT NOT NULL,
		at INTEGER NOT NULL,
		PRIMARY KEY (user, machine, kind, session)
	);`,
];

/** How many sessions one user keeps hidden, at most. */
export const HIDDEN_PER_USER = 500;
/** How many rows every user's together keep, at most. */
export const HIDDEN_MAX_ROWS = 5000;

export interface HiddenKey {
  /** The user of the paired device, "" for the desktop app's own windows. */
  user: string;
  machine: string;
  kind: string;
}

export interface HiddenSessions {
  /** The sessions user hid of machine's agent kind. */
  list(k: HiddenKey): Set<string>;
  /** Hides or shows one of them again. */
  set(k: HiddenKey, session: string, hidden: boolean, nowMs?: number): void;
  removeMachine(machine: string): void;
}

const keyOf = (k: HiddenKey) => `${k.user}\u0000${k.machine}\u0000${k.kind}`;

/** The store in memory: a hub without a settings file, and the tests. */
export class MemoryHiddenSessions implements HiddenSessions {
  readonly #rows = new Map<string, { k: HiddenKey; session: string; at: number }>();

  list(k: HiddenKey): Set<string> {
    const pre = keyOf(k) + '\u0000';
    return new Set([...this.#rows.entries()].filter(([id]) => id.startsWith(pre)).map(([, r]) => r.session));
  }

  set(k: HiddenKey, session: string, hidden: boolean, nowMs = Date.now()): void {
    const id = `${keyOf(k)}\u0000${session}`;
    if (!hidden) return void this.#rows.delete(id);
    this.#rows.set(id, { k: { ...k }, session, at: nowMs });
    const newest = [...this.#rows.entries()].sort((a, b) => b[1].at - a[1].at);
    let mine = 0;
    for (const [i, [rid, r]] of newest.entries())
      if ((r.k.user === k.user && ++mine > HIDDEN_PER_USER) || i >= HIDDEN_MAX_ROWS) this.#rows.delete(rid);
  }

  removeMachine(machine: string): void {
    for (const [id, r] of this.#rows) if (r.k.machine === machine) this.#rows.delete(id);
  }
}

/** The store in the hub's database file. */
export class SavedHiddenSessions implements HiddenSessions {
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
          this.#log('chat: the hidden sessions are of a newer version: read, not written');
        }
      }
      return fn(db, writable);
    } finally {
      db.close();
    }
  }

  list(k: HiddenKey): Set<string> {
    return this.#use(
      (db) =>
        new Set(
          db
            .all<{ session: unknown }>(
              'SELECT session FROM chat_hidden_sessions WHERE user = ? AND machine = ? AND kind = ? ORDER BY at DESC LIMIT ?',
              k.user,
              k.machine,
              k.kind,
              HIDDEN_PER_USER,
            )
            .flatMap((r) => (typeof r.session === 'string' ? [r.session] : [])),
        ),
    );
  }

  set(k: HiddenKey, session: string, hidden: boolean, nowMs = Date.now()): void {
    this.#use((db, writable) => {
      if (!writable) return;
      db.update(() => {
        if (!hidden) {
          db.run(
            'DELETE FROM chat_hidden_sessions WHERE user = ? AND machine = ? AND kind = ? AND session = ?',
            k.user,
            k.machine,
            k.kind,
            session,
          );
          return;
        }
        db.run(
          `INSERT INTO chat_hidden_sessions (user, machine, kind, session, at) VALUES (?, ?, ?, ?, ?)
					 ON CONFLICT (user, machine, kind, session) DO UPDATE SET at = excluded.at`,
          k.user,
          k.machine,
          k.kind,
          session,
          nowMs,
        );
        db.run(
          `DELETE FROM chat_hidden_sessions WHERE user = ? AND rowid NOT IN
					 (SELECT rowid FROM chat_hidden_sessions WHERE user = ? ORDER BY at DESC, rowid DESC LIMIT ?)`,
          k.user,
          k.user,
          HIDDEN_PER_USER,
        );
        db.run(
          'DELETE FROM chat_hidden_sessions WHERE rowid NOT IN (SELECT rowid FROM chat_hidden_sessions ORDER BY at DESC, rowid DESC LIMIT ?)',
          HIDDEN_MAX_ROWS,
        );
      });
    });
  }

  removeMachine(machine: string): void {
    this.#use((db, writable) => {
      if (writable) db.run('DELETE FROM chat_hidden_sessions WHERE machine = ?', machine);
    });
  }
}
