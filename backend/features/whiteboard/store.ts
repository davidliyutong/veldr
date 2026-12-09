// Hub-side SQLite persistence for Whiteboards in the shared hub database
// (hub-<host>[-<id>].db beside settings.json, feature "whiteboard"):
//
//   1. whiteboards — id, title, JSON scene payload (≤ 16 MiB), byte length,
//      monotonic integer version for optimistic concurrency, timestamps.
//   2. whiteboard_workspaces — many-to-many binding between a whiteboard and
//      (machine, workspace) pairs so one board can belong to multiple workspaces.
//
// updated_at is the last change of anything stored for a board (its scene,
// title or bindings): the list's order. Only a scene save moves version, so a
// rename or a binding never makes an open pane's next save a conflict.
import { randomBytes } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { Fail } from '#kernel/fail.ts';
import { hubDBBeside, NewerError, openShared, type DB } from '#shared/store/index.ts';
import {
  DEFAULT_WHITEBOARD_DATA,
  normalizeWorkspaces,
  sanitizeTitle,
  WHITEBOARD_MAX_BOARDS,
  WHITEBOARD_MAX_PAYLOAD_BYTES,
  type BindWorkspacesResult,
  type CreateBoardInput,
  type CreateBoardResult,
  type DeleteBoardResult,
  type RenameBoardResult,
  type SaveBoardInput,
  type SaveBoardResult,
  type WhiteboardData,
  type WhiteboardListFilter,
  type WhiteboardPersistence,
  type WhiteboardRecord,
  type WhiteboardSummary,
  type WorkspaceRef,
} from './types.ts';

const FEATURE = 'whiteboard';

const MIGRATIONS = [
  `CREATE TABLE whiteboards (
		id TEXT PRIMARY KEY,
		title TEXT NOT NULL,
		data TEXT NOT NULL,
		bytes INTEGER NOT NULL,
		version INTEGER NOT NULL DEFAULT 1,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	);
	CREATE INDEX idx_whiteboards_updated ON whiteboards(updated_at DESC);
	CREATE TABLE whiteboard_workspaces (
		board_id TEXT NOT NULL,
		machine TEXT NOT NULL,
		workspace TEXT NOT NULL,
		bound_at INTEGER NOT NULL,
		PRIMARY KEY (board_id, machine, workspace),
		FOREIGN KEY (board_id) REFERENCES whiteboards(id) ON DELETE CASCADE
	);
	CREATE INDEX idx_whiteboard_workspaces_scope ON whiteboard_workspaces(machine, workspace);`,
];

/** The shared hub database beside settingsFile, or "" when settings are in memory. */
export function whiteboardHubDBFile(settingsFile: string): string {
  return hubDBBeside(settingsFile, 'settings');
}

function serializeData(data: WhiteboardData): { json: string; bytes: number } {
  const json = JSON.stringify(data);
  return { json, bytes: Buffer.byteLength(json, 'utf8') };
}

function parseData(raw: string): WhiteboardData {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as { elements?: unknown }).elements)) {
      return parsed as WhiteboardData;
    }
  } catch {
    // Fall back to empty scene if corrupted.
  }
  return { ...DEFAULT_WHITEBOARD_DATA };
}

function newBoardId(): string {
  return randomBytes(12).toString('hex');
}

interface BoardMetaRow {
  id: string;
  title: string;
  version: number;
  bytes: number;
  created_at: number;
  updated_at: number;
}

interface BoardFullRow extends BoardMetaRow {
  data: string;
}

interface WorkspaceRow {
  board_id: string;
  machine: string;
  workspace: string;
}

export interface WhiteboardStoreOptions {
  maxPayloadBytes?: number;
  maxBoards?: number;
}

/** Synchronous SQLite store, used inside the hub state worker thread (and directly in tests). */
export class WhiteboardStore {
  readonly #file: string;
  readonly #log: (line: string) => void;
  readonly #maxPayloadBytes: number;
  readonly #maxBoards: number;
  #newerTold = false;

  constructor(file: string, log: (line: string) => void, opts: WhiteboardStoreOptions = {}) {
    this.#file = file;
    this.#log = log;
    this.#maxPayloadBytes = opts.maxPayloadBytes ?? WHITEBOARD_MAX_PAYLOAD_BYTES;
    this.#maxBoards = opts.maxBoards ?? WHITEBOARD_MAX_BOARDS;
  }

  #use<T>(fn: (db: DB, writable: boolean) => T): T {
    let db: DB | undefined;
    try {
      db = openShared(this.#file);
      let writable = true;
      try {
        db.migrate(FEATURE, MIGRATIONS);
      } catch (e) {
        if (!(e instanceof NewerError) || e.version < MIGRATIONS.length) throw e;
        writable = false;
        if (!this.#newerTold) {
          this.#newerTold = true;
          this.#log(`whiteboard: database schema version ${e.version} is newer than this build; reading only`);
        }
      }
      return fn(db, writable);
    } catch (e) {
      if (e instanceof Fail) throw e;
      this.#log(`whiteboard store: ${(e as Error).message}`);
      throw new Fail('io', 500, 'whiteboard store operation failed');
    } finally {
      db?.close();
    }
  }

  #workspacesByBoard(db: DB, ids: readonly string[]): Map<string, WorkspaceRef[]> {
    const map = new Map<string, WorkspaceRef[]>();
    if (ids.length === 0) return map;
    const placeholders = ids.map(() => '?').join(', ');
    const rows = db.all<WorkspaceRow>(
      `SELECT board_id, machine, workspace FROM whiteboard_workspaces
       WHERE board_id IN (${placeholders})
       ORDER BY bound_at ASC, machine ASC, workspace ASC`,
      ...(ids as SQLInputValue[]),
    );
    for (const row of rows) {
      const list = map.get(row.board_id);
      const ref: WorkspaceRef = { machine: row.machine, workspace: row.workspace };
      if (list) list.push(ref);
      else map.set(row.board_id, [ref]);
    }
    return map;
  }

  list(filter: WhiteboardListFilter = {}): WhiteboardSummary[] {
    return this.#use((db) => {
      let rows: BoardMetaRow[];
      if (filter.machine && filter.workspace) {
        rows = db.all<BoardMetaRow>(
          `SELECT w.id, w.title, w.version, w.bytes, w.created_at, w.updated_at
           FROM whiteboards w
           INNER JOIN whiteboard_workspaces bw ON bw.board_id = w.id
           WHERE bw.machine = ? AND bw.workspace = ?
           ORDER BY w.updated_at DESC, w.id ASC`,
          filter.machine,
          filter.workspace,
        );
      } else if (filter.machine) {
        rows = db.all<BoardMetaRow>(
          `SELECT DISTINCT w.id, w.title, w.version, w.bytes, w.created_at, w.updated_at
           FROM whiteboards w
           INNER JOIN whiteboard_workspaces bw ON bw.board_id = w.id
           WHERE bw.machine = ?
           ORDER BY w.updated_at DESC, w.id ASC`,
          filter.machine,
        );
      } else {
        rows = db.all<BoardMetaRow>(
          `SELECT id, title, version, bytes, created_at, updated_at
           FROM whiteboards
           ORDER BY updated_at DESC, id ASC`,
        );
      }
      const wsMap = this.#workspacesByBoard(
        db,
        rows.map((r) => r.id),
      );
      return rows.map((r) => ({
        id: r.id,
        title: r.title,
        version: Number(r.version),
        bytes: Number(r.bytes),
        createdAt: Number(r.created_at),
        updatedAt: Number(r.updated_at),
        workspaces: wsMap.get(r.id) ?? [],
      }));
    });
  }

  get(id: string): WhiteboardRecord | undefined {
    return this.#use((db) => {
      const row = db.get<BoardFullRow>('SELECT id, title, data, bytes, version, created_at, updated_at FROM whiteboards WHERE id = ?', id);
      if (!row) return undefined;
      const wsMap = this.#workspacesByBoard(db, [row.id]);
      return {
        id: row.id,
        title: row.title,
        data: parseData(row.data),
        version: Number(row.version),
        bytes: Number(row.bytes),
        createdAt: Number(row.created_at),
        updatedAt: Number(row.updated_at),
        workspaces: wsMap.get(row.id) ?? [],
      };
    });
  }

  create(input: CreateBoardInput): CreateBoardResult {
    const data = input.data ?? { ...DEFAULT_WHITEBOARD_DATA };
    const { json, bytes } = serializeData(data);
    if (bytes > this.#maxPayloadBytes) {
      return { ok: false, reason: 'payload_too_large', bytes, maxBytes: this.#maxPayloadBytes };
    }
    const title = sanitizeTitle(input.title ?? '');
    const workspaces = normalizeWorkspaces(input.workspaces);
    const now = input.nowMs ?? Date.now();
    return this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' };
      return db.update(() => {
        const count = db.get<{ n: number }>('SELECT COUNT(*) AS n FROM whiteboards')?.n ?? 0;
        if (Number(count) >= this.#maxBoards) {
          return { ok: false, reason: 'limit_exceeded', maxBoards: this.#maxBoards } satisfies CreateBoardResult;
        }
        const id = newBoardId();
        db.run(
          `INSERT INTO whiteboards (id, title, data, bytes, version, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, ?, ?)`,
          id,
          title,
          json,
          bytes,
          now,
          now,
        );
        for (const ws of workspaces) {
          db.run(
            `INSERT INTO whiteboard_workspaces (board_id, machine, workspace, bound_at)
             VALUES (?, ?, ?, ?)`,
            id,
            ws.machine,
            ws.workspace,
            now,
          );
        }
        return {
          ok: true,
          board: {
            id,
            title,
            data,
            version: 1,
            bytes,
            createdAt: now,
            updatedAt: now,
            workspaces,
          },
        } satisfies CreateBoardResult;
      });
    });
  }

  save(id: string, input: SaveBoardInput): SaveBoardResult {
    let serialized: { json: string; bytes: number } | undefined;
    if (input.data !== undefined) {
      serialized = serializeData(input.data);
      if (serialized.bytes > this.#maxPayloadBytes) {
        return { ok: false, reason: 'payload_too_large', bytes: serialized.bytes, maxBytes: this.#maxPayloadBytes };
      }
    }
    const now = input.nowMs ?? Date.now();
    return this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' };
      return db.update(() => {
        const row = db.get<BoardMetaRow>('SELECT id, title, version, bytes, created_at, updated_at FROM whiteboards WHERE id = ?', id);
        if (!row) return { ok: false, reason: 'not_found' } satisfies SaveBoardResult;
        const currentVersion = Number(row.version);
        if (currentVersion !== input.version) {
          return {
            ok: false,
            reason: 'version_conflict',
            currentVersion,
            updatedAt: Number(row.updated_at),
          } satisfies SaveBoardResult;
        }
        const nextVersion = currentVersion + 1;
        const nextTitle = input.title !== undefined ? sanitizeTitle(input.title) : row.title;
        const nextBytes = serialized ? serialized.bytes : Number(row.bytes);
        if (serialized) {
          db.run(
            `UPDATE whiteboards SET title = ?, data = ?, bytes = ?, version = ?, updated_at = ?
             WHERE id = ? AND version = ?`,
            nextTitle,
            serialized.json,
            nextBytes,
            nextVersion,
            now,
            id,
            currentVersion,
          );
        } else {
          db.run(
            `UPDATE whiteboards SET title = ?, version = ?, updated_at = ?
             WHERE id = ? AND version = ?`,
            nextTitle,
            nextVersion,
            now,
            id,
            currentVersion,
          );
        }
        const workspaces = this.#workspacesByBoard(db, [id]).get(id) ?? [];
        return {
          ok: true,
          board: {
            id,
            title: nextTitle,
            version: nextVersion,
            bytes: nextBytes,
            createdAt: Number(row.created_at),
            updatedAt: now,
            workspaces,
          },
        } satisfies SaveBoardResult;
      });
    });
  }

  setWorkspaces(id: string, workspaces: readonly WorkspaceRef[], nowMs = Date.now()): BindWorkspacesResult {
    const normalized = normalizeWorkspaces(workspaces);
    return this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' };
      return db.update(() => {
        const row = db.get<{ id: string; version: number }>('SELECT id, version FROM whiteboards WHERE id = ?', id);
        if (!row) return { ok: false, reason: 'not_found' } satisfies BindWorkspacesResult;
        db.run('DELETE FROM whiteboard_workspaces WHERE board_id = ?', id);
        for (const ws of normalized) {
          db.run(
            `INSERT INTO whiteboard_workspaces (board_id, machine, workspace, bound_at)
             VALUES (?, ?, ?, ?)`,
            id,
            ws.machine,
            ws.workspace,
            nowMs,
          );
        }
        db.run('UPDATE whiteboards SET updated_at = ? WHERE id = ?', nowMs, id);
        return {
          ok: true,
          id,
          version: Number(row.version),
          workspaces: normalized,
          updatedAt: nowMs,
        } satisfies BindWorkspacesResult;
      });
    });
  }

  rename(id: string, rawTitle: string, nowMs = Date.now()): RenameBoardResult {
    const title = sanitizeTitle(rawTitle);
    return this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' };
      return db.update(() => {
        const row = db.get<BoardMetaRow>('SELECT id, title, version, bytes, created_at, updated_at FROM whiteboards WHERE id = ?', id);
        if (!row) return { ok: false, reason: 'not_found' } satisfies RenameBoardResult;
        const changed = row.title !== title;
        if (changed) db.run('UPDATE whiteboards SET title = ?, updated_at = ? WHERE id = ?', title, nowMs, id);
        return {
          ok: true,
          changed,
          board: {
            id,
            title,
            version: Number(row.version),
            bytes: Number(row.bytes),
            createdAt: Number(row.created_at),
            updatedAt: changed ? nowMs : Number(row.updated_at),
            workspaces: this.#workspacesByBoard(db, [id]).get(id) ?? [],
          },
        } satisfies RenameBoardResult;
      });
    });
  }

  delete(id: string): DeleteBoardResult {
    return this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' };
      return db.update(() => {
        db.run('DELETE FROM whiteboard_workspaces WHERE board_id = ?', id);
        const res = db.run('DELETE FROM whiteboards WHERE id = ?', id);
        if (Number(res.changes) === 0) return { ok: false, reason: 'not_found' } satisfies DeleteBoardResult;
        return { ok: true, id } satisfies DeleteBoardResult;
      });
    });
  }

  forgetMachine(machine: string): number {
    return this.#use((db, writable) => {
      if (!writable) return 0;
      const res = db.run('DELETE FROM whiteboard_workspaces WHERE machine = ?', machine);
      return Number(res.changes);
    });
  }
}

interface MemoryRow {
  id: string;
  title: string;
  dataJson: string;
  bytes: number;
  version: number;
  createdAt: number;
  updatedAt: number;
  workspaces: WorkspaceRef[];
}

/** In-memory whiteboard store for hubs without a settings file and unit tests. */
export class MemoryWhiteboardStore implements WhiteboardPersistence {
  readonly #rows = new Map<string, MemoryRow>();
  readonly #maxPayloadBytes: number;
  readonly #maxBoards: number;
  readonly #readOnly: boolean;

  constructor(opts: WhiteboardStoreOptions & { readOnly?: boolean } = {}) {
    this.#maxPayloadBytes = opts.maxPayloadBytes ?? WHITEBOARD_MAX_PAYLOAD_BYTES;
    this.#maxBoards = opts.maxBoards ?? WHITEBOARD_MAX_BOARDS;
    this.#readOnly = opts.readOnly ?? false;
  }

  #summary(r: MemoryRow): WhiteboardSummary {
    return {
      id: r.id,
      title: r.title,
      version: r.version,
      bytes: r.bytes,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
      workspaces: r.workspaces.map((w) => ({ ...w })),
    };
  }

  async list(filter: WhiteboardListFilter = {}): Promise<WhiteboardSummary[]> {
    const out: MemoryRow[] = [];
    for (const r of this.#rows.values()) {
      if (filter.machine && filter.workspace) {
        if (!r.workspaces.some((w) => w.machine === filter.machine && w.workspace === filter.workspace)) continue;
      } else if (filter.machine) {
        if (!r.workspaces.some((w) => w.machine === filter.machine)) continue;
      }
      out.push(r);
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    return out.map((r) => this.#summary(r));
  }

  async get(id: string): Promise<WhiteboardRecord | undefined> {
    const r = this.#rows.get(id);
    if (!r) return undefined;
    return { ...this.#summary(r), data: parseData(r.dataJson) };
  }

  async create(input: CreateBoardInput): Promise<CreateBoardResult> {
    if (this.#readOnly) return { ok: false, reason: 'read_only' };
    const data = input.data ?? { ...DEFAULT_WHITEBOARD_DATA };
    const { json, bytes } = serializeData(data);
    if (bytes > this.#maxPayloadBytes) {
      return { ok: false, reason: 'payload_too_large', bytes, maxBytes: this.#maxPayloadBytes };
    }
    if (this.#rows.size >= this.#maxBoards) {
      return { ok: false, reason: 'limit_exceeded', maxBoards: this.#maxBoards };
    }
    const now = input.nowMs ?? Date.now();
    const id = newBoardId();
    const row: MemoryRow = {
      id,
      title: sanitizeTitle(input.title ?? ''),
      dataJson: json,
      bytes,
      version: 1,
      createdAt: now,
      updatedAt: now,
      workspaces: normalizeWorkspaces(input.workspaces),
    };
    this.#rows.set(id, row);
    return { ok: true, board: { ...this.#summary(row), data: parseData(row.dataJson) } };
  }

  async save(id: string, input: SaveBoardInput): Promise<SaveBoardResult> {
    if (this.#readOnly) return { ok: false, reason: 'read_only' };
    let serialized: { json: string; bytes: number } | undefined;
    if (input.data !== undefined) {
      serialized = serializeData(input.data);
      if (serialized.bytes > this.#maxPayloadBytes) {
        return { ok: false, reason: 'payload_too_large', bytes: serialized.bytes, maxBytes: this.#maxPayloadBytes };
      }
    }
    const row = this.#rows.get(id);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.version !== input.version) {
      return { ok: false, reason: 'version_conflict', currentVersion: row.version, updatedAt: row.updatedAt };
    }
    const now = input.nowMs ?? Date.now();
    row.version += 1;
    if (input.title !== undefined) row.title = sanitizeTitle(input.title);
    if (serialized) {
      row.dataJson = serialized.json;
      row.bytes = serialized.bytes;
    }
    row.updatedAt = now;
    return { ok: true, board: this.#summary(row) };
  }

  async setWorkspaces(id: string, workspaces: readonly WorkspaceRef[], nowMs = Date.now()): Promise<BindWorkspacesResult> {
    if (this.#readOnly) return { ok: false, reason: 'read_only' };
    const row = this.#rows.get(id);
    if (!row) return { ok: false, reason: 'not_found' };
    row.workspaces = normalizeWorkspaces(workspaces);
    row.updatedAt = nowMs;
    return { ok: true, id, version: row.version, workspaces: row.workspaces.map((w) => ({ ...w })), updatedAt: nowMs };
  }

  async rename(id: string, rawTitle: string, nowMs = Date.now()): Promise<RenameBoardResult> {
    if (this.#readOnly) return { ok: false, reason: 'read_only' };
    const row = this.#rows.get(id);
    if (!row) return { ok: false, reason: 'not_found' };
    const title = sanitizeTitle(rawTitle);
    const changed = row.title !== title;
    if (changed) {
      row.title = title;
      row.updatedAt = nowMs;
    }
    return { ok: true, changed, board: this.#summary(row) };
  }

  async delete(id: string): Promise<DeleteBoardResult> {
    if (this.#readOnly) return { ok: false, reason: 'read_only' };
    if (!this.#rows.delete(id)) return { ok: false, reason: 'not_found' };
    return { ok: true, id };
  }

  async forgetMachine(machine: string): Promise<number> {
    if (this.#readOnly) return 0;
    let removed = 0;
    for (const row of this.#rows.values()) {
      const before = row.workspaces.length;
      row.workspaces = row.workspaces.filter((w) => w.machine !== machine);
      removed += before - row.workspaces.length;
    }
    return removed;
  }
}
