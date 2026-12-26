// @state hidden-sessions | Hub user, machine, agent kind and session | hide, show or machine removal | reapply the user's filter on each listing | remove on show, machine removal or overflow | Explicit session visibility choices
// Hiding changes only the list. Native session files and chats survive.
import { sharedFeature } from '../../../backend/plugin-api/store.ts';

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
  `CREATE INDEX idx_chat_hidden_user_at ON chat_hidden_sessions (user, at DESC);
	CREATE INDEX idx_chat_hidden_at ON chat_hidden_sessions (at DESC);
	CREATE INDEX idx_chat_hidden_machine ON chat_hidden_sessions (machine);`,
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
  readonly #use: ReturnType<typeof sharedFeature>;

  constructor(file: string, log: (line: string) => void) {
    this.#use = sharedFeature(file, FEATURE, MIGRATIONS, () => log('chat: the hidden sessions are of a newer version: read, not written'));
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
      if (!writable) throw Error('chat hidden sessions are read-only');
      db.run('DELETE FROM chat_hidden_sessions WHERE machine = ?', machine);
    });
  }
}
