// @state chat-journal | Instance, machine host and chat | append, rewind or deletion | recover committed events by sequence | trim to chat limits and remove deleted or expired chats | Chat host journal
// @state chat-trust | Chat host and directory identity | revocation or directory replacement | recheck device and inode before use | revoke explicitly or evict the oldest grants | Trusted directory decisions
// SQLite runs in a worker thread: node:sqlite's calls are synchronous, and
// a write that waits (a data directory on a network mount that stopped
// answering, a checkpoint's sync on a slow disk) would otherwise stop the
// host's one thread: every chat, every agent's output and every
// connection. The same worker opens and migrates the database under
// the shared store's file guards, then runs one request at a time in the
// order they were made, each change a transaction of its own. Clients see
// a chat's events once the journal stores them.
import type { Worker } from 'node:worker_threads';
import { machineWorker } from '../../../../backend/machine/state-worker.ts';
import type { FileId } from '../../../../backend/shared/host/regular.ts';
import { formatRFC3339, parseRFC3339 } from '../../../../backend/shared/lib/times.ts';
import { NewerError, hostFile } from '../../../../backend/shared/store/index.ts';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import type { Param, Reply, Request, SQLRow, Step } from './journal-worker.ts';

/** The name of the host's database in the instance's data directory, which
 * the file of each host has with the host's name (chat-<host>.db). */
export const DB_NAME = 'chat.db';

/** The most directories the trusted list keeps: one more drops the one
 * trusted the longest ago. */
export const MAX_TRUSTED = 1000;

/** How many events one transaction deletes: a large log goes in steps, and
 * the chats that write meanwhile wait for one step at most. */
const DELETE_BATCH = 2000;

/** The schema of the database: its migrations, in order (a released one
 * never changes).
 *
 * chats holds every member of a Chat but its status (computed), with the
 * JSON of its configuration options, slash commands, usage and
 * capabilities, and what the host keeps beside: the sequence number of the
 * last turn's end, the options the agent is started with again, the item a
 * later history of the session starts after, and the bytes of its events.
 * events holds the stored events, each as the line a client gets (json),
 * with its type, item and time. Times are milliseconds since the epoch, 0
 * for none. A chat is fresh while its agent's session never had a turn;
 * renamed when the user named it; untrusted_told when its log tells that
 * its agent started without the project's own settings; collab when its
 * agent gets the collaboration MCP server. trusted lists the
 * directories the user trusted, with when, and the device and inode the
 * directory had then. */
export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE settings (
		key   TEXT PRIMARY KEY,
		value TEXT NOT NULL
	);
	CREATE TABLE chats (
		id            TEXT PRIMARY KEY,
		kind          TEXT NOT NULL,
		title         TEXT NOT NULL DEFAULT '',
		cwd           TEXT NOT NULL,
		session_id    TEXT NOT NULL DEFAULT '',
		state         TEXT NOT NULL,
		error         TEXT NOT NULL DEFAULT '',
		created       INTEGER NOT NULL,
		updated       INTEGER NOT NULL,
		seq           INTEGER NOT NULL DEFAULT 0,
		seen          INTEGER NOT NULL DEFAULT 0,
		closed        INTEGER NOT NULL DEFAULT 0,
		handed_off    INTEGER NOT NULL DEFAULT 0,
		agent_version TEXT NOT NULL DEFAULT '',
		config        TEXT NOT NULL DEFAULT '',
		commands      TEXT NOT NULL DEFAULT '',
		usage         TEXT NOT NULL DEFAULT '',
		capabilities  TEXT NOT NULL DEFAULT '',
		turn_end      INTEGER NOT NULL DEFAULT 0,
		options       TEXT NOT NULL DEFAULT '',
		history_after TEXT NOT NULL DEFAULT '',
		bytes         INTEGER NOT NULL DEFAULT 0
	);
	CREATE TABLE events (
		id   INTEGER PRIMARY KEY,
		chat TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
		seq  INTEGER NOT NULL,
		t    TEXT NOT NULL,
		item TEXT NOT NULL DEFAULT '',
		at   INTEGER NOT NULL,
		json BLOB NOT NULL
	);
	CREATE UNIQUE INDEX events_chat_seq ON events (chat, seq);`,
  `ALTER TABLE chats ADD COLUMN fresh INTEGER NOT NULL DEFAULT 0;
	CREATE TABLE trusted (
		path TEXT PRIMARY KEY,
		at   INTEGER NOT NULL
	);`,
  // The directories trusted before their device and inode were kept are
  // trusted no longer.
  `ALTER TABLE chats ADD COLUMN renamed INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE chats ADD COLUMN untrusted_told INTEGER NOT NULL DEFAULT 0;
	DELETE FROM trusted;
	ALTER TABLE trusted ADD COLUMN dev INTEGER NOT NULL DEFAULT 0;
	ALTER TABLE trusted ADD COLUMN ino INTEGER NOT NULL DEFAULT 0;`,
  // archived: when the chat was archived (Op.Archive), 0 while it is not.
  `ALTER TABLE chats ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;`,
  // collab: the chat's agent gets the collaboration MCP server
  // (Request.collab).
  `ALTER TABLE chats ADD COLUMN collab INTEGER NOT NULL DEFAULT 0;`,
  // side_of: the chat this one is a side chat of (Chat.sideOf), '' for
  // any other chat.
  `ALTER TABLE chats ADD COLUMN side_of TEXT NOT NULL DEFAULT '';`,
  // workspace_id: workspace identity persisted with the chat (never the
  // managed-config toggle, which is hub-authoritative on each start/wake).
  // preamble_injected: whether the ACP first-turn managed preamble was sent.
  `ALTER TABLE chats ADD COLUMN workspace_id TEXT NOT NULL DEFAULT '';
	ALTER TABLE chats ADD COLUMN preamble_injected INTEGER NOT NULL DEFAULT 0;`,
  // Covering index for type-filtered queries (eventsOf, clientIDs).
  `CREATE INDEX IF NOT EXISTS events_chat_t_seq ON events (chat, t, seq);`,
];

/** What the journal keeps of a chat. */
export interface Row {
  chat: chat.Chat;
  turnEnd: number;
  options: chat.Options;
  historyAfter: string;
  bytes: number;
  /** The session was made for the chat and never had a turn. */
  fresh: boolean;
  /** The user named the chat; its agent's title does not replace the name. */
  renamed: boolean;
  /** The log tells that the agent started without the project's own
   * settings, since its last start in a trusted folder. */
  untrustedTold: boolean;
  /** The chat's agent gets the collaboration MCP server (Request.collab). */
  collab?: boolean;
  /** Whether the ACP first-turn managed-config preamble has already been
   * injected on the wire (prevents duplicate injection across sleep/wake). */
  preambleInjected?: boolean;
}

/** An event as the journal keeps it. */
export interface Stored {
  seq: number;
  t: string;
  item: string;
  /** ms since the epoch. */
  at: number;
  /** The line a client gets, without its newline. */
  line: string;
}

/** What an append changes of the chat's row with the event: the row's
 * members as of this event. */
export interface AppendRow {
  updated: number;
  turnEnd: number;
  historyAfter: string;
  fresh: boolean;
}

/** A directory of the trusted list, with the device and inode it had when
 * it was trusted. */
export interface TrustedDir {
  path: string;
  /** ms since the epoch. */
  at: number;
  id: FileId;
}

/** A refused write. gap: the append was refused because the chat's log
 * would have a hole (an earlier append of it did not go through). */
export class JournalError extends Error {
  readonly gap: boolean;

  constructor(message: string, gap = false) {
    super(message);
    this.gap = gap;
    this.name = 'JournalError';
  }
}

/** A time as the wire has it (RFC 3339); "" for 0, none. */
export const timeOf = (t: number): string => (t ? formatRFC3339(new Date(t)) : '');
/** The ms since the epoch of a time of the wire; 0 for none, a time that
 * does not parse or one before the epoch. */
export function msOf(s: string | undefined): number {
  if (!s) return 0;
  const t = parseRFC3339(s)?.getTime() ?? 0;
  return t > 0 ? t : 0;
}
const ms = msOf;
const rfc = (v: Param): string | undefined => (Number(v) ? timeOf(Number(v)) : undefined);
const text = (v: Param): string =>
  v === null ? '' : typeof v === 'string' ? v : v instanceof Uint8Array ? Buffer.from(v).toString('utf8') : String(v);
const num = (v: Param): number => Number(v ?? 0);

/** v's JSON, "" for nothing. */
function jsonText(v: unknown): string {
  if (v === undefined || v === null) return '';
  const s = JSON.stringify(v);
  return s === undefined || s === 'null' ? '' : s;
}

function parse<T>(s: string, def: T): T {
  if (!s) return def;
  try {
    return JSON.parse(s) as T;
  } catch {
    return def;
  }
}

/** Where a journal is and how it is opened. */
export interface JournalOptions {
  /** The instance's data directory. */
  base: string;
  /** How long a statement waits for another connection's lock. */
  busyTimeout?: number;
}

/** The host's database, its SQL run by a worker thread. Every method sends
 * one request; they run in the order they were made. */
export class Journal {
  readonly path: string;
  private readonly w: Worker;
  private next = 1;
  private readonly waiting = new Map<number, (r: Reply) => void>();
  private failed: string | null = null;
  /** The bytes of the events whose appends wait. */
  private queued = 0;
  private reclaimAfter = 0;
  /** The next appends the worker refuses as a write that failed (tests). */
  failAppends = 0;

  private constructor(path: string) {
    this.path = path;
    this.w = machineWorker({ kind: 'journal' });
    this.w.on('message', (r: Reply) => {
      const f = this.waiting.get(r.id);
      this.waiting.delete(r.id);
      f?.(r);
    });
    this.w.on('error', (e) => this.fail(`the journal's worker failed: ${(e as Error).message}`));
    this.w.on('exit', () => this.fail('the journal worker stopped'));
    this.w.unref();
  }

  /** Opens and migrates the journal on its worker thread. The other
   * hosts' unused journals are pruned on that thread too. */
  static async open(o: JournalOptions): Promise<{ journal: Journal; pruned: string[]; pruneError?: Error }> {
    const path = hostFile(o.base, DB_NAME);
    const journal = new Journal(path);
    try {
      const r = await journal.request({
        op: 'open',
        base: o.base,
        path,
        name: DB_NAME,
        migrations: MIGRATIONS,
        busyTimeout: o.busyTimeout,
      });
      return { journal, pruned: r.pruned ?? [], ...(r.pruneMessage ? { pruneError: new Error(r.pruneMessage) } : {}) };
    } catch (e) {
      journal.terminate();
      throw e;
    }
  }

  private fail(why: string): void {
    this.failed ??= why;
    for (const [, f] of this.waiting) f({ id: 0, ok: false, message: why });
    this.waiting.clear();
  }

  private request(m: Request): Promise<Reply & { ok: true }> {
    if (this.failed) return Promise.reject(new JournalError(this.failed));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, (r) => {
        if (r.ok) resolve(r);
        else if (r.newer !== undefined) reject(new NewerError(`${r.newer}, the code knows ${MIGRATIONS.length}`, r.newer));
        else reject(new JournalError(r.message, r.gap === true));
      });
      try {
        this.w.postMessage({ ...m, id });
      } catch (e) {
        this.waiting.delete(id);
        reject(e);
      }
    });
  }

  private async all(sql: string, ...params: Param[]): Promise<SQLRow[]> {
    return (await this.request({ op: 'all', sql, params })).rows ?? [];
  }

  private async tx(...steps: Step[]): Promise<number[]> {
    return (await this.request({ op: 'tx', steps })).changes ?? [];
  }

  /** The bytes of the events whose appends wait for the worker. */
  get backlog(): number {
    return this.queued;
  }

  /** Stores a new chat. */
  async insertChat(r: Row): Promise<void> {
    await this.tx(
      {
        sql: 'INSERT INTO chats (id, kind, cwd, state, created, updated) VALUES (?, ?, ?, ?, ?, ?)',
        params: [r.chat.id, r.chat.kind, r.chat.cwd, r.chat.state, ms(r.chat.created), ms(r.chat.updated)],
      },
      this.saveStep(r),
    );
  }

  /** The statement that stores every member of a chat but those its
   * appends keep (seq, updated, turn_end, history_after, bytes). */
  private saveStep(r: Row): Step {
    const c = r.chat;
    // The agent's standard error is never stored.
    const err = c.error ? jsonText(chat.withoutStderr(c.error)) : '';
    return {
      sql: `UPDATE chats SET kind = ?, title = ?, cwd = ?, session_id = ?, state = ?, error = ?, created = ?, seen = ?,
		closed = ?, handed_off = ?, agent_version = ?, config = ?, commands = ?, usage = ?, capabilities = ?, options = ?,
		fresh = ?, renamed = ?, untrusted_told = ?, archived = ?, collab = ?, side_of = ?, workspace_id = ?, preamble_injected = ? WHERE id = ?`,
      params: [
        c.kind,
        c.title,
        c.cwd,
        c.sessionId,
        c.state,
        err,
        ms(c.created),
        c.seen,
        ms(c.closed),
        c.handedOff ? 1 : 0,
        c.agentVersion ?? '',
        jsonText(c.config),
        jsonText(c.commands),
        jsonText(c.usage),
        jsonText(c.capabilities),
        jsonText(r.options),
        r.fresh ? 1 : 0,
        r.renamed ? 1 : 0,
        r.untrustedTold ? 1 : 0,
        ms(c.archived),
        r.collab ? 1 : 0,
        c.sideOf ?? '',
        c.workspaceId ?? '',
        r.preambleInjected ? 1 : 0,
        c.id,
      ],
    };
  }

  /** Stores the members of a chat that are not its appends'. */
  saveChat(r: Row): Promise<void> {
    return this.tx(this.saveStep(r)).then(() => {});
  }

  /** Stores an event of a chat with what it changes of the chat's row:
   * only after the chat's event before it (prev, the row's seq), so that a
   * log never has a hole (JournalError with gap otherwise). */
  appendEvent(chatId: string, prev: number, e: Stored, row: AppendRow): Promise<void> {
    return this.appendEvents(chatId, prev, [e], row);
  }

  /** Stores a contiguous batch of events of a chat with what the batch
   * changes of the chat's row, in one transaction: only after the chat's
   * event before the first one (firstPrev, the row's seq), so that a log
   * never has a hole (JournalError with gap otherwise). */
  async appendEvents(chatId: string, firstPrev: number, events: readonly Stored[], finalRow: AppendRow): Promise<void> {
    if (events.length === 0) return;
    const buffers = events.map((e) => Buffer.from(e.line, 'utf8'));
    let totalBytes = 0;
    for (const b of buffers) totalBytes += b.length;
    const last = events[events.length - 1]!;
    this.queued += totalBytes;
    let prev = firstPrev;
    if (this.failAppends > 0) {
      this.failAppends--;
      // A statement the worker refuses: the transaction fails there.
      prev = -1;
    }
    const steps: Step[] = [
      {
        sql: 'UPDATE chats SET seq = ?, updated = ?, turn_end = ?, history_after = ?, bytes = bytes + ?, fresh = ? WHERE id = ? AND seq = ?',
        params: [last.seq, finalRow.updated, finalRow.turnEnd, finalRow.historyAfter, totalBytes, finalRow.fresh ? 1 : 0, chatId, prev],
        expect: 1,
      },
    ];
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      steps.push({
        sql: 'INSERT INTO events (chat, seq, t, item, at, json) VALUES (?, ?, ?, ?, ?, ?)',
        params: [chatId, e.seq, e.t, e.item, e.at, buffers[i]!],
      });
    }
    try {
      await this.tx(...steps);
    } finally {
      this.queued -= totalBytes;
    }
  }

  /** Reads every chat. */
  async loadChats(): Promise<(Row & { first: number })[]> {
    const rows = await this.all(`SELECT id, kind, title, cwd, session_id, state, error, created, updated, seq, seen,
		closed, handed_off, agent_version, config, commands, usage, capabilities, turn_end, options, history_after, bytes,
		fresh, renamed, untrusted_told, archived, collab, side_of, workspace_id, preamble_injected,
		(SELECT MIN(seq) FROM events WHERE chat = chats.id) AS first FROM chats`);
    return rows.map((r) => {
      const c: chat.Chat = {
        id: text(r.id!),
        kind: text(r.kind!),
        title: text(r.title!),
        cwd: text(r.cwd!),
        sessionId: text(r.session_id!),
        state: text(r.state!),
        status: chat.Status.Idle,
        created: rfc(r.created!) ?? '',
        updated: rfc(r.updated!) ?? '',
        seq: num(r.seq!),
        seen: num(r.seen!),
        capabilities: parse(text(r.capabilities!), emptyCapabilities()),
      };
      const closed = rfc(r.closed!);
      if (closed) c.closed = closed;
      const archived = rfc(r.archived!);
      if (archived) c.archived = archived;
      if (num(r.handed_off!)) c.handedOff = true;
      if (text(r.side_of!)) c.sideOf = text(r.side_of!);
      if (text(r.workspace_id!)) c.workspaceId = text(r.workspace_id!);
      if (text(r.agent_version!)) c.agentVersion = text(r.agent_version!);
      const err = parse<chat.ChatError | null>(text(r.error!), null);
      if (err) c.error = { code: String(err.code ?? ''), message: String(err.message ?? '') };
      const config = parse<chat.ConfigOption[] | null>(text(r.config!), null);
      if (config) c.config = config;
      const commands = parse<chat.SlashCommand[] | null>(text(r.commands!), null);
      if (commands) c.commands = commands;
      const usage = parse<chat.Usage | null>(text(r.usage!), null);
      if (usage) c.usage = usage;
      return {
        chat: c,
        first: num(r.first ?? 0),
        turnEnd: num(r.turn_end!),
        options: parse<chat.Options>(text(r.options!), {}),
        historyAfter: text(r.history_after!),
        bytes: num(r.bytes!),
        fresh: num(r.fresh!) !== 0,
        renamed: num(r.renamed!) !== 0,
        untrustedTold: num(r.untrusted_told!) !== 0,
        ...(num(r.collab!) !== 0 ? { collab: true } : {}),
        ...(num(r.preamble_injected!) !== 0 ? { preambleInjected: true } : {}),
      };
    });
  }

  /** The lowest sequence number of a chat's stored events; 0 when it has
   * none. */
  async first(chatId: string): Promise<number> {
    const [r] = await this.all('SELECT MIN(seq) AS first FROM events WHERE chat = ?', chatId);
    return num(r?.first ?? 0);
  }

  /** The lines of a chat's stored events with a sequence number in (after,
   * upTo], each with its newline, the oldest first: as many as fit max bytes,
   * one at least. last is the sequence number of the last one read. */
  async events(chatId: string, after: number, upTo: number, max: number): Promise<{ lines: string[]; last: number }> {
    if (after >= upTo) return { lines: [], last: after };
    const rows = await this.all(
      'SELECT seq, json FROM events WHERE chat = ? AND seq > ? AND seq <= ? ORDER BY seq LIMIT 512',
      chatId,
      after,
      upTo,
    );
    const lines: string[] = [];
    let size = 0;
    let last = after;
    for (const r of rows) {
      const l = text(r.json!) + '\n';
      const n = Buffer.byteLength(l);
      if (lines.length > 0 && size + n > max) break;
      lines.push(l);
      size += n;
      last = num(r.seq!);
    }
    return { lines, last };
  }

  /** Computes the [fromSeq, toSeq] bounds of the last `limit` stored events
   * (with seq <= upTo) fitting within maxBytes (at least 1 event). Returns null
   * when no stored events exist up to upTo. */
  async tailWindow(chatId: string, upTo: number, limit: number, maxBytes: number): Promise<{ fromSeq: number; toSeq: number } | null> {
    if (upTo <= 0 || limit <= 0) return null;
    const rows = await this.all(
      'SELECT seq, length(json) AS n FROM events WHERE chat = ? AND seq <= ? ORDER BY seq DESC LIMIT ?',
      chatId,
      upTo,
      limit,
    );
    if (rows.length === 0) return null;
    const toSeq = num(rows[0]!.seq!);
    let fromSeq = toSeq;
    let size = 0;
    for (let i = 0; i < rows.length; i++) {
      const n = num(rows[i]!.n!) + 1;
      if (i > 0 && size + n > maxBytes) break;
      size += n;
      fromSeq = num(rows[i]!.seq!);
    }
    return { fromSeq, toSeq };
  }

  /** Computes a bidirectional local window centered on `around` (half before,
   * half after) within `limit` events and `maxBytes` bytes. If `around` is near
   * the end, tops up backward so the window stays full; `hasLater` is true iff
   * stored events exist after `toSeq` (up to `upTo`). */
  async aroundWindow(
    chatId: string,
    around: number,
    upTo: number,
    limit: number,
    maxBytes: number,
  ): Promise<{ fromSeq: number; toSeq: number; hasLater: boolean } | null> {
    if (upTo <= 0 || limit <= 0) return null;
    const anchor = Math.min(Math.max(1, around), upTo);
    const half = Math.max(1, Math.floor(limit / 2));
    const halfBytes = Math.max(64 << 10, Math.floor(maxBytes / 2));

    // Events at or after anchor (up to half + 1 to detect whether more follow).
    const fwdRows = await this.all(
      'SELECT seq, length(json) AS n FROM events WHERE chat = ? AND seq >= ? AND seq <= ? ORDER BY seq ASC LIMIT ?',
      chatId,
      anchor,
      upTo,
      half + 1,
    );
    let fwdCount = 0;
    let fwdBytes = 0;
    let toSeq = 0;
    let fwdFirst = 0;
    let fwdTruncated = false;
    for (let i = 0; i < fwdRows.length; i++) {
      if (fwdCount >= half) {
        fwdTruncated = true;
        break;
      }
      const n = num(fwdRows[i]!.n!) + 1;
      if (fwdCount > 0 && fwdBytes + n > halfBytes) {
        fwdTruncated = true;
        break;
      }
      const s = num(fwdRows[i]!.seq!);
      if (fwdCount === 0) fwdFirst = s;
      toSeq = s;
      fwdBytes += n;
      fwdCount++;
    }

    // Fill the remaining budget with events strictly before anchor (or <= upTo if none >= anchor).
    const backLimit = Math.max(1, limit - fwdCount);
    const backBudget = Math.max(64 << 10, maxBytes - fwdBytes);
    const backRows =
      fwdCount > 0
        ? await this.all(
            'SELECT seq, length(json) AS n FROM events WHERE chat = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
            chatId,
            fwdFirst,
            backLimit,
          )
        : await this.all(
            'SELECT seq, length(json) AS n FROM events WHERE chat = ? AND seq <= ? ORDER BY seq DESC LIMIT ?',
            chatId,
            upTo,
            limit,
          );
    let backCount = 0;
    let backBytes = 0;
    let fromSeq = fwdFirst;
    for (let i = 0; i < backRows.length; i++) {
      const n = num(backRows[i]!.n!) + 1;
      if ((backCount > 0 || fwdCount > 0) && backBytes + n > backBudget) break;
      const s = num(backRows[i]!.seq!);
      if (fwdCount === 0 && backCount === 0) toSeq = s;
      fromSeq = s;
      backBytes += n;
      backCount++;
    }
    if (fwdCount === 0 && backCount === 0) return null;
    // Check if there are stored events strictly after toSeq.
    let hasLater = fwdTruncated;
    if (!hasLater && toSeq < upTo) {
      const [more] = await this.all(
        'SELECT seq FROM events WHERE chat = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT 1',
        chatId,
        toSeq,
        upTo,
      );
      hasLater = !!more;
    }
    return { fromSeq, toSeq, hasLater };
  }

  /** Reads one page of stored events strictly before `before`, returned in
   * ascending seq order, bounded by `limit` and `maxBytes` (at least 1 event). */
  async eventsBefore(
    chatId: string,
    before: number,
    limit: number,
    maxBytes: number,
  ): Promise<{ events: chat.Event[]; hasEarlier: boolean }> {
    if (before <= 1 || limit <= 0) return { events: [], hasEarlier: false };
    const rows = await this.all(
      'SELECT seq, json FROM events WHERE chat = ? AND seq < ? ORDER BY seq DESC LIMIT ?',
      chatId,
      before,
      limit + 1,
    );
    const picked: chat.Event[] = [];
    let size = 0;
    let hasEarlier = false;
    for (let i = 0; i < rows.length; i++) {
      if (picked.length >= limit) {
        hasEarlier = true;
        break;
      }
      const raw = text(rows[i]!.json!);
      const n = Buffer.byteLength(raw) + 1;
      if (picked.length > 0 && size + n > maxBytes) {
        hasEarlier = true;
        break;
      }
      const ev = parse<chat.Event | null>(raw, null);
      if (ev) {
        picked.push(ev);
        size += n;
      }
    }
    picked.reverse();
    return { events: picked, hasEarlier };
  }

  /** Reads one page of stored events strictly after `after` (up to `upTo`), in
   * ascending seq order, bounded by `limit` and `maxBytes` (at least 1 event). */
  async eventsAfter(
    chatId: string,
    after: number,
    upTo: number,
    limit: number,
    maxBytes: number,
  ): Promise<{ events: chat.Event[]; hasLater: boolean }> {
    if (after >= upTo || limit <= 0) return { events: [], hasLater: false };
    const rows = await this.all(
      'SELECT seq, json FROM events WHERE chat = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?',
      chatId,
      after,
      upTo,
      limit + 1,
    );
    const picked: chat.Event[] = [];
    let size = 0;
    let hasLater = false;
    for (let i = 0; i < rows.length; i++) {
      if (picked.length >= limit) {
        hasLater = true;
        break;
      }
      const raw = text(rows[i]!.json!);
      const n = Buffer.byteLength(raw) + 1;
      if (picked.length > 0 && size + n > maxBytes) {
        hasLater = true;
        break;
      }
      const ev = parse<chat.Event | null>(raw, null);
      if (ev) {
        picked.push(ev);
        size += n;
      }
    }
    return { events: picked, hasLater };
  }

  /** The stored events of a chat of the given seqs, the oldest first (at
   * most 512). */
  async eventsAt(chatId: string, seqs: readonly number[]): Promise<chat.Event[]> {
    const want = seqs.filter((n) => Number.isSafeInteger(n)).slice(0, 512);
    if (want.length === 0) return [];
    const rows = await this.all(
      `SELECT json FROM events WHERE chat = ? AND seq IN (${want.map(() => '?').join(',')}) ORDER BY seq`,
      chatId,
      ...want,
    );
    const out: chat.Event[] = [];
    for (const r of rows) {
      const ev = parse<chat.Event | null>(text(r.json!), null);
      if (ev) out.push(ev);
    }
    return out;
  }

  /** The stored events of a chat of the given types, the oldest first. */
  async eventsOf(chatId: string, ...types: string[]): Promise<chat.Event[]> {
    const out: chat.Event[] = [];
    for (const t of types) {
      for (const r of await this.all('SELECT json FROM events WHERE chat = ? AND t = ? ORDER BY seq', chatId, t)) {
        const ev = parse<chat.Event | null>(text(r.json!), null);
        if (ev) out.push(ev);
      }
    }
    return out;
  }

  /** The page's ids (Event.clientId) of the last n prompts of a chat its
   * log keeps (user and queued events), the oldest first. */
  async clientIDs(chatId: string, n: number): Promise<string[]> {
    const rows = await this.all(
      'SELECT json FROM events WHERE chat = ? AND t IN (?, ?) ORDER BY seq DESC LIMIT ?',
      chatId,
      chat.EventType.User,
      chat.EventType.Queued,
      2 * n,
    );
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const r of rows) {
      if (ids.length >= n) break;
      const id = parse<{ clientId?: unknown }>(text(r.json!), {}).clientId;
      if (typeof id === 'string' && id !== '' && !seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
    return ids.reverse();
  }

  /** Deletes at most DELETE_BATCH of a chat's oldest events, as many as
   * needed for over bytes: the bytes deleted, and done when nothing was left
   * to delete. */
  async trimStep(chatId: string, over: number): Promise<{ deleted: number; done: boolean }> {
    const rows = await this.all('SELECT seq, length(json) AS n FROM events WHERE chat = ? ORDER BY seq LIMIT ?', chatId, DELETE_BATCH);
    let upTo = 0;
    let n = 0;
    for (const r of rows) {
      if (n >= over) break;
      upTo = num(r.seq!);
      n += num(r.n!);
    }
    if (rows.length === 0 || upTo === 0) return { deleted: 0, done: true };
    await this.tx(
      { sql: 'DELETE FROM events WHERE chat = ? AND seq <= ?', params: [chatId, upTo] },
      { sql: 'UPDATE chats SET bytes = MAX(bytes - ?, 0) WHERE id = ?', params: [n, chatId] },
    );
    return { deleted: n, done: false };
  }

  /** The stored events of a chat, oldest first, optionally bounded by seq <= upToSeq. */
  async allEvents(chatId: string, upToSeq?: number): Promise<Stored[]> {
    const rows =
      upToSeq !== undefined
        ? await this.all('SELECT seq, t, item, at, json FROM events WHERE chat = ? AND seq <= ? ORDER BY seq', chatId, upToSeq)
        : await this.all('SELECT seq, t, item, at, json FROM events WHERE chat = ? ORDER BY seq', chatId);
    return rows.map((r) => ({
      seq: num(r.seq!),
      t: text(r.t!),
      item: text(r.item!),
      at: num(r.at!),
      line: text(r.json!),
    }));
  }

  /** Copies stored events from srcChatId (up to upToSeq, or all) into
   * dstChatId, re-numbered contiguously from 1, and updates dstChatId's
   * sequence/bytes/turn_end/history_after columns atomically. */
  async copyEventsUpTo(
    srcChatId: string,
    dstChatId: string,
    upToSeq?: number,
  ): Promise<{ seq: number; bytes: number; turnEnd: number; historyAfter: string; lastAt: number }> {
    const src = await this.allEvents(srcChatId, upToSeq);
    if (src.length === 0) return { seq: 0, bytes: 0, turnEnd: 0, historyAfter: '', lastAt: 0 };
    const steps: Step[] = [];
    let seq = 0;
    let totalBytes = 0;
    let turnEnd = 0;
    let historyAfter = '';
    let lastAt = 0;
    for (const row of src) {
      seq++;
      const parsed = parse<chat.Event | null>(row.line, null);
      let lineStr = row.line;
      if (parsed) {
        parsed.seq = seq;
        const s = JSON.stringify(parsed);
        if (s) lineStr = s;
        if (parsed.t === chat.EventType.Turn && (parsed.state === chat.TurnState.End || parsed.state === chat.TurnState.Error)) {
          turnEnd = seq;
        }
        if (parsed.item && !parsed.parent) historyAfter = parsed.item;
      } else if (row.item) {
        historyAfter = row.item;
      }
      const b = Buffer.from(lineStr, 'utf8');
      totalBytes += b.length;
      if (row.at > lastAt) lastAt = row.at;
      steps.push({
        sql: 'INSERT INTO events (chat, seq, t, item, at, json) VALUES (?, ?, ?, ?, ?, ?)',
        params: [dstChatId, seq, row.t, row.item, row.at, b],
      });
    }
    steps.push({
      sql: 'UPDATE chats SET seq = ?, bytes = ?, turn_end = ?, history_after = ?, updated = MAX(updated, ?), fresh = 0 WHERE id = ?',
      params: [seq, totalBytes, turnEnd, historyAfter, lastAt, dstChatId],
    });
    await this.tx(...steps);
    return { seq, bytes: totalBytes, turnEnd, historyAfter, lastAt };
  }

  /** Removes every stored event of chatId with seq > beforeSeq and
   * recomputes its row metadata atomically (used by CommandOp.Rewind). */
  async truncateAfter(
    chatId: string,
    beforeSeq: number,
    opts?: { fresh?: boolean },
  ): Promise<{ seq: number; bytes: number; turnEnd: number; historyAfter: string; first: number; updated: number }> {
    const kept = await this.allEvents(chatId, beforeSeq);
    let seq = 0;
    let bytes = 0;
    let turnEnd = 0;
    let historyAfter = '';
    let first = 0;
    let updated = 0;
    for (const row of kept) {
      if (first === 0) first = row.seq;
      seq = row.seq;
      bytes += Buffer.byteLength(row.line, 'utf8');
      if (row.at > updated) updated = row.at;
      const ev = parse<chat.Event | null>(row.line, null);
      if (ev) {
        if (ev.t === chat.EventType.Turn && (ev.state === chat.TurnState.End || ev.state === chat.TurnState.Error)) turnEnd = row.seq;
        if (ev.item && !ev.parent) historyAfter = ev.item;
      } else if (row.item) {
        historyAfter = row.item;
      }
    }
    const ts = updated || Date.now();
    const freshVal = opts?.fresh !== undefined ? (opts.fresh ? 1 : 0) : seq === 0 ? 1 : 0;
    await this.tx(
      { sql: 'DELETE FROM events WHERE chat = ? AND seq > ?', params: [chatId, beforeSeq] },
      {
        sql: 'UPDATE chats SET seq = ?, bytes = ?, turn_end = ?, history_after = ?, seen = MIN(seen, ?), updated = ?, fresh = ? WHERE id = ?',
        params: [seq, bytes, turnEnd, historyAfter, seq, ts, freshVal, chatId],
      },
    );
    return { seq, bytes, turnEnd, historyAfter, first, updated: ts };
  }

  /** Forgets a chat and its events, the events a batch at a time. */
  async deleteChat(chatId: string): Promise<void> {
    for (;;) {
      const [n] = await this.tx({
        sql: 'DELETE FROM events WHERE id IN (SELECT id FROM events WHERE chat = ? ORDER BY seq LIMIT ?)',
        params: [chatId, DELETE_BATCH],
      });
      if ((n ?? 0) < DELETE_BATCH) break;
    }
    await this.tx(
      { sql: 'DELETE FROM chats WHERE id = ?', params: [chatId] },
      { sql: 'DELETE FROM settings WHERE key = ?', params: [`seed:${chatId}`] },
    );
  }

  /** Returns a bounded number of free pages after deletions. */
  async reclaim(): Promise<void> {
    const now = performance.now();
    if (now < this.reclaimAfter) return;
    const [r] = await this.all('PRAGMA freelist_count');
    if (num(r?.freelist_count ?? 0) < 256) return;
    this.reclaimAfter = now + 60_000;
    await this.all('PRAGMA incremental_vacuum(4096)');
  }

  /** The settings the hub gave last; undefined when none. */
  async settings(): Promise<chat.HostSettings | undefined> {
    const [r] = await this.all('SELECT value FROM settings WHERE key = ?', 'host');
    return r ? parse<chat.HostSettings | undefined>(text(r.value!), undefined) : undefined;
  }

  /** Keeps the settings the hub gave. */
  async putSettings(s: chat.HostSettings): Promise<void> {
    await this.tx({
      sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      params: ['host', jsonText(s)],
    });
  }

  /** Reads a JSON value from the settings table by key; undefined when absent. */
  async getSetting<T>(key: string): Promise<T | undefined> {
    const [r] = await this.all('SELECT value FROM settings WHERE key = ?', key);
    return r ? parse<T | undefined>(text(r.value!), undefined) : undefined;
  }

  /** Persists a JSON value in the settings table under key. */
  async putSetting(key: string, value: unknown): Promise<void> {
    await this.tx({
      sql: 'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value',
      params: [key, jsonText(value)],
    });
  }

  /** Removes a key from the settings table. */
  async deleteSetting(key: string): Promise<void> {
    await this.tx({ sql: 'DELETE FROM settings WHERE key = ?', params: [key] });
  }

  /** Adds a directory to the trusted list, with the device and inode it
   * has; beyond MAX_TRUSTED the one trusted the longest ago goes. */
  async trust(path: string, at: number, id: FileId): Promise<void> {
    await this.tx(
      {
        sql: `INSERT INTO trusted (path, at, dev, ino) VALUES (?, ?, ?, ?)
		ON CONFLICT (path) DO UPDATE SET at = excluded.at, dev = excluded.dev, ino = excluded.ino`,
        params: [path, at, BigInt.asIntN(64, id.dev), BigInt.asIntN(64, id.ino)],
      },
      { sql: 'DELETE FROM trusted WHERE path NOT IN (SELECT path FROM trusted ORDER BY at DESC, path LIMIT ?)', params: [MAX_TRUSTED] },
    );
  }

  private static trusted(r: SQLRow): TrustedDir {
    const big = (v: Param) => BigInt.asUintN(64, typeof v === 'bigint' ? v : BigInt(Number(v ?? 0)));
    return { path: text(r.path!), at: num(r.at ?? 0), id: { dev: big(r.dev!), ino: big(r.ino!) } };
  }

  /** Every trusted directory, the most recently trusted first. */
  async listTrusted(): Promise<TrustedDir[]> {
    return (await this.all('SELECT path, at, dev, ino FROM trusted ORDER BY at DESC, path')).map(Journal.trusted);
  }

  /** The directories of the trusted list among dir, an absolute clean path,
   * and the directories above it, dir first. */
  async trustedAbove(dir: string): Promise<TrustedDir[]> {
    const paths: string[] = [];
    for (let p = dir; ; p = p.lastIndexOf('/') <= 0 ? '/' : p.slice(0, p.lastIndexOf('/'))) {
      paths.push(p);
      if (p === '/') break;
    }
    const rows = await this.all(
      `SELECT path, at, dev, ino FROM trusted WHERE path IN (${paths.map(() => '?').join(', ')}) ORDER BY length(path) DESC`,
      ...paths,
    );
    return rows.map(Journal.trusted);
  }

  /** Removes directories from the trusted list. */
  async untrust(paths: string[]): Promise<void> {
    if (paths.length === 0) return;
    await this.tx({ sql: `DELETE FROM trusted WHERE path IN (${paths.map(() => '?').join(', ')})`, params: paths });
  }

  /** Holds the worker for as long as a statement of n rows takes, as a
   * write that waits would (tests). */
  async holdForTests(n: number): Promise<void> {
    await this.all('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) SELECT count(*) AS n FROM c', n);
  }

  /** Waits for every request made so far; then closes the database and
   * ends the worker. */
  async close(): Promise<void> {
    try {
      await this.request({ op: 'close' });
    } catch {
      // ended all the same
    }
    void this.w.terminate().catch(() => {});
    this.fail('the journal is closed');
  }

  /** Ends the worker at once (a host that did not stop in time). */
  terminate(): void {
    void this.w.terminate().catch(() => {});
    this.fail('the journal is closed');
  }
}

/** The capabilities of a chat that has no agent's yet. */
export const emptyCapabilities = (): chat.Capabilities => ({
  images: false,
  compact: false,
  queue: false,
  plan: false,
  questions: false,
  effort: false,
  model: false,
  cancelQueued: false,
});

export { NewerError };
