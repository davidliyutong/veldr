// Persisted handover read-only state for chats handed over via POST /switch
// (handover: true): table chat_handovers of the hub's SQLite database beside
// settings.json (#shared/store/hubdb.ts). Ensures handed-over source chats
// stay read-only (and reject a second handover with already_superseded) across
// hub restarts even when Collaboration MCP is disabled.
//
// Reads are served from an in-memory cache hydrated once on open so per-command
// isReadOnly checks incur zero SQLite I/O; writes persist synchronously.
// Tables of a newer schema version are read, not written.
import { NewerError, openShared, type DB } from '#shared/store/index.ts';

const FEATURE = 'chat_handovers';
const MIGRATIONS = [
  `CREATE TABLE chat_handovers (
		machine TEXT NOT NULL,
		from_chat TEXT NOT NULL,
		to_chat TEXT NOT NULL,
		at INTEGER NOT NULL,
		PRIMARY KEY (machine, from_chat)
	);`,
];

export interface HandoverStore {
  /** Returns the successor chat id if (machine, chatId) was handed over. */
  supersededBy(machine: string, chatId: string): string | undefined;
  /** Records that (machine, fromId) was handed over to toId. */
  markHandedOver(machine: string, fromId: string, toId: string, nowMs?: number): void;
  /** Removes a single chat's handover entry (e.g. when the chat is deleted). */
  removeChat(machine: string, chatId: string): void;
  /** Removes all handover entries belonging to a forgotten machine. */
  removeMachine(machine: string): void;
}

const keyOf = (machine: string, chatId: string): string => `${machine}\0${chatId}`;

/** In-memory handover store for hubs without a settings file and unit tests. */
export class MemoryHandoverStore implements HandoverStore {
  readonly #rows = new Map<string, string>();

  supersededBy(machine: string, chatId: string): string | undefined {
    return this.#rows.get(keyOf(machine, chatId));
  }

  markHandedOver(machine: string, fromId: string, toId: string): void {
    this.#rows.set(keyOf(machine, fromId), toId);
  }

  removeChat(machine: string, chatId: string): void {
    this.#rows.delete(keyOf(machine, chatId));
  }

  removeMachine(machine: string): void {
    for (const k of this.#rows.keys()) if (k.startsWith(machine + '\0')) this.#rows.delete(k);
  }
}

/** SQLite-backed handover store with write-through in-memory read cache. */
export class SavedHandoverStore implements HandoverStore {
  readonly #file: string;
  readonly #log: (line: string) => void;
  readonly #cache = new Map<string, string>();
  #loaded = false;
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
          this.#log('chat: the handover records are of a newer version: read, not written');
        }
      }
      return fn(db, writable);
    } finally {
      db.close();
    }
  }

  #ensureLoaded(): void {
    if (this.#loaded) return;
    try {
      this.#use((db) => {
        const rows = db.all<{ machine: unknown; from_chat: unknown; to_chat: unknown }>(
          'SELECT machine, from_chat, to_chat FROM chat_handovers',
        );
        for (const r of rows) {
          if (typeof r.machine === 'string' && typeof r.from_chat === 'string' && typeof r.to_chat === 'string') {
            this.#cache.set(keyOf(r.machine, r.from_chat), r.to_chat);
          }
        }
      });
      this.#loaded = true;
    } catch (e) {
      this.#log(`chat: failed to load handover records: ${(e as Error).message}`);
    }
  }

  supersededBy(machine: string, chatId: string): string | undefined {
    this.#ensureLoaded();
    return this.#cache.get(keyOf(machine, chatId));
  }

  markHandedOver(machine: string, fromId: string, toId: string, nowMs = Date.now()): void {
    this.#ensureLoaded();
    this.#use((db, writable) => {
      if (!writable) throw new Error('chat handover store is read-only');
      db.run('INSERT INTO chat_handovers (machine, from_chat, to_chat, at) VALUES (?, ?, ?, ?)', machine, fromId, toId, nowMs);
    });
    this.#cache.set(keyOf(machine, fromId), toId);
  }

  removeChat(machine: string, chatId: string): void {
    this.#ensureLoaded();
    this.#cache.delete(keyOf(machine, chatId));
    try {
      this.#use((db, writable) => {
        if (writable) db.run('DELETE FROM chat_handovers WHERE machine = ? AND from_chat = ?', machine, chatId);
      });
    } catch (e) {
      this.#log(`chat: failed to remove handover record for ${chatId}: ${(e as Error).message}`);
    }
  }

  removeMachine(machine: string): void {
    this.#ensureLoaded();
    const prefix = `${machine}\0`;
    for (const k of [...this.#cache.keys()]) if (k.startsWith(prefix)) this.#cache.delete(k);
    try {
      this.#use((db, writable) => {
        if (writable) db.run('DELETE FROM chat_handovers WHERE machine = ?', machine);
      });
    } catch (e) {
      this.#log(`chat: failed to remove handover records for ${machine}: ${(e as Error).message}`);
    }
  }
}
