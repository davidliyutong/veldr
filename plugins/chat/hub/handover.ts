// @state chat-handovers | Hub, machine and source chat | transfer or uncertain commit | verify the durable successor before compensation | remove on source deletion or machine removal | Standalone chat handover records
// The write-through map avoids a database read per command. Its durable
// source remains authoritative even when collaboration is disabled.
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { sharedFeature } from '../../../backend/shared/store/index.ts';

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
  /** Reconcile an uncertain write against durable storage. */
  confirmedBy?(machine: string, chatId: string): string | undefined;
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
    const key = keyOf(machine, fromId);
    if (this.#rows.has(key)) throw new Fail('already_superseded', 409, 'chat already handed over');
    this.#rows.set(key, toId);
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
  readonly #use: ReturnType<typeof sharedFeature>;
  readonly #log: (line: string) => void;
  readonly #cache = new Map<string, string>();
  #loaded = false;

  constructor(file: string, log: (line: string) => void) {
    this.#log = log;
    this.#use = sharedFeature(file, FEATURE, MIGRATIONS, () => log('chat: the handover records are of a newer version: read, not written'));
  }

  #ensureLoaded(): void {
    if (this.#loaded) return;
    try {
      this.#use((db) => {
        const rows = db.all<{ machine: unknown; from_chat: unknown; to_chat: unknown }>(
          'SELECT machine, from_chat, to_chat FROM chat_handovers',
        );
        this.#cache.clear();
        for (const r of rows) {
          if (typeof r.machine === 'string' && typeof r.from_chat === 'string' && typeof r.to_chat === 'string') {
            this.#cache.set(keyOf(r.machine, r.from_chat), r.to_chat);
          }
        }
      });
      this.#loaded = true;
    } catch (e) {
      this.#log(`chat: failed to load handover records: ${(e as Error).message}`);
      throw e;
    }
  }

  supersededBy(machine: string, chatId: string): string | undefined {
    this.#ensureLoaded();
    return this.#cache.get(keyOf(machine, chatId));
  }

  confirmedBy(machine: string, chatId: string): string | undefined {
    const row = this.#use((db) =>
      db.get<{ to_chat: string }>('SELECT to_chat FROM chat_handovers WHERE machine = ? AND from_chat = ?', machine, chatId),
    );
    if (row) this.#cache.set(keyOf(machine, chatId), row.to_chat);
    else this.#cache.delete(keyOf(machine, chatId));
    return row?.to_chat;
  }

  markHandedOver(machine: string, fromId: string, toId: string, nowMs = Date.now()): void {
    this.#ensureLoaded();
    this.#use((db, writable) => {
      if (!writable) throw new Error('chat handover store is read-only');
      db.run('INSERT INTO chat_handovers (machine, from_chat, to_chat, at) VALUES (?, ?, ?, ?)', machine, fromId, toId, nowMs);
      // Autocommit succeeded. Even a failure closing the handle cannot
      // make the new owner eligible for compensation.
      this.#cache.set(keyOf(machine, fromId), toId);
    });
  }

  removeChat(machine: string, chatId: string): void {
    this.#ensureLoaded();
    try {
      this.#use((db, writable) => {
        if (!writable) return;
        db.run('DELETE FROM chat_handovers WHERE machine = ? AND from_chat = ?', machine, chatId);
        this.#cache.delete(keyOf(machine, chatId));
      });
    } catch (e) {
      this.#log(`chat: failed to remove handover record for ${chatId}: ${(e as Error).message}`);
    }
  }

  removeMachine(machine: string): void {
    this.#ensureLoaded();
    const prefix = `${machine}\0`;
    try {
      this.#use((db, writable) => {
        if (!writable) return;
        db.run('DELETE FROM chat_handovers WHERE machine = ?', machine);
        for (const k of this.#cache.keys()) if (k.startsWith(prefix)) this.#cache.delete(k);
      });
    } catch (e) {
      this.#log(`chat: failed to remove handover records for ${machine}: ${(e as Error).message}`);
    }
  }
}

export interface TransferResult {
  redirectedMessages: number;
  reparentedChildren: string[];
  activeWorkers: readonly unknown[];
}

/** In-flight ownership belongs to one hub, durable succession belongs to
 * the source's store. Normal switch and fork do not acquire this guard. */
export class Handovers {
  private readonly active = new Set<string>();
  private readonly uncertain = new Set<string>();
  private readonly store: HandoverStore;
  constructor(store: HandoverStore) {
    this.store = store;
  }

  confirmedBy(machine: string, chat: string) {
    const key = keyOf(machine, chat);
    try {
      const result = this.store.confirmedBy ? this.store.confirmedBy(machine, chat) : this.store.supersededBy(machine, chat);
      this.uncertain.delete(key);
      return result;
    } catch {
      this.uncertain.add(key);
      throw new Fail('handover_unconfirmed', 503, 'chat handover could not be confirmed');
    }
  }

  supersededBy(machine: string, chat: string) {
    return this.uncertain.has(keyOf(machine, chat)) ? this.confirmedBy(machine, chat) : this.store.supersededBy(machine, chat);
  }

  removeChat(machine: string, chat: string) {
    this.store.removeChat(machine, chat);
    this.uncertain.delete(keyOf(machine, chat));
  }

  removeMachine(machine: string) {
    this.store.removeMachine(machine);
    for (const key of this.uncertain) if (key.startsWith(machine + '\0')) this.uncertain.delete(key);
  }

  begin(machine: string, source: string, check: () => void) {
    const key = keyOf(machine, source);
    check();
    if (this.active.has(key)) throw new Fail('busy', 409, 'chat handover in progress');
    this.active.add(key);
    return () => this.active.delete(key);
  }
}

/** Revalidate after each asynchronous step. A thrown commit may have
 * already transferred ownership. Failure to read its link leaves the
 * successor intact because deletion cannot be undone. */
export async function commitHandover(o: {
  source: string;
  successor: string;
  check: () => void;
  register?: () => void;
  close: () => Promise<void>;
  commit: () => TransferResult | undefined;
  confirmedBy: () => string | undefined;
  unregister?: () => void;
  discard: () => Promise<void>;
  log: (line: string) => void;
}) {
  let result: TransferResult | undefined;
  let attempted = false;
  let registrationStarted = false;
  try {
    o.check();
    if (o.register) {
      registrationStarted = true;
      o.register();
    }
    await o.close();
    o.check();
    attempted = true;
    result = o.commit();
  } catch (e) {
    let owner: string | undefined;
    if (attempted) {
      try {
        owner = o.confirmedBy();
      } catch {
        o.log(`chat ${o.source}: unable to verify handover to ${o.successor}`);
        throw new Fail('handover_unconfirmed', 503, 'chat handover could not be confirmed');
      }
    }
    if (owner === o.successor) {
      o.log(`chat ${o.source}: post-handover notification failed`);
    } else {
      if (registrationStarted) {
        try {
          o.unregister?.();
        } catch {
          o.log(`chat ${o.successor}: failed to end uncommitted collaboration`);
        }
      }
      try {
        await o.discard();
      } catch {
        o.log(`chat ${o.successor}: failed to delete uncommitted successor`);
      }
      throw e;
    }
  }
  return {
    fromSessionId: o.source,
    toSessionId: o.successor,
    redirectedMessages: result?.redirectedMessages ?? 0,
    reparentedChildren: result?.reparentedChildren ?? [],
    activeWorkers: result?.activeWorkers ?? [],
  };
}
