// @state board-documents | Hub and board id | scene, title or workspace changes | read the scene and bindings in one snapshot | remove boards explicitly and only unlink forgotten machines | Saved whiteboard documents
// A rename advances the summary revision, but only a scene write moves the
// version. Scenes are written only by a board's live session (live.ts),
// whose version check here is an assertion. The workspace set has its own
// concurrency check.
import { createHash, randomBytes } from 'node:crypto';
import { trackMachines, unbindMachine } from './machines.ts';
import type { SQLInputValue } from 'node:sqlite';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { exists, hubDBBeside, withShared, sharedFeature, type DB } from '../../../backend/plugin-api/store.ts';
import {
  DEFAULT_WHITEBOARD_DATA,
  normalizeWorkspaces,
  sanitizeTitle,
  whiteboardDataSchema,
  WHITEBOARD_MAX_BOARDS,
  WHITEBOARD_MAX_PAYLOAD_BYTES,
  type BindWorkspacesInput,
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
  `ALTER TABLE whiteboards ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE whiteboards ADD COLUMN bindings_version INTEGER NOT NULL DEFAULT 1;`,
];

// The source stays locked until the destination is durable. After an
// interrupted handoff a row can exist in both databases. Only an exact
// match may be treated as a completed copy.
function moveBoards(settingsFile: string, file: string) {
  const source = hubDBBeside(settingsFile, 'settings');
  if (!source || !exists(source)) return;
  withShared(source, (old) => {
    const hasBoards = () => !!old.get('SELECT 1 FROM store_features WHERE feature=?', FEATURE);
    if (!hasBoards()) return;
    old.durable(() => {
      if (!hasBoards()) return;
      old.migrate(FEATURE, MIGRATIONS);
      withShared(file, (db) =>
        db.durable(() => {
          db.migrate(FEATURE, MIGRATIONS);
          for (const [table, columns] of [
            ['whiteboards', 'id,title,data,bytes,version,created_at,updated_at,revision,bindings_version'],
            ['whiteboard_workspaces', 'board_id,machine,workspace,bound_at'],
          ] as const) {
            const keys = columns.split(',');
            const insert = db.prepare('INSERT INTO ' + table + ' (' + columns + ') VALUES (' + keys.map(() => '?').join(',') + ')');
            const copied = db.prepare('SELECT 1 FROM ' + table + ' WHERE ' + keys.map((key) => key + '=?').join(' AND '));
            for (const row of old.prepare('SELECT ' + columns + ' FROM ' + table).iterate()) {
              const values = keys.map((key) => row[key]!);
              if (!copied.get(...values)) insert.run(...values);
            }
          }
        }),
      );
      old.exec('DROP TABLE whiteboard_workspaces; DROP TABLE whiteboards;');
      old.run('DELETE FROM store_features WHERE feature=?', FEATURE);
    });
  });
}

export function prepareBoardStorage(settingsFile: string, file: string) {
  moveBoards(settingsFile, file);
  withShared(file, (db) =>
    db.durable(() => {
      db.migrate(FEATURE, MIGRATIONS);
      trackMachines(db);
    }),
  );
}

function sha256Utf8(raw: string): Buffer {
  return createHash('sha256').update(raw, 'utf8').digest();
}

function serializeData(data: WhiteboardData): { json: string; bytes: number } {
  const json = JSON.stringify(data);
  return { json, bytes: Buffer.byteLength(json, 'utf8') };
}

function parseData(raw: string, bytes: number): WhiteboardData {
  try {
    if (typeof raw === 'string' && Buffer.byteLength(raw) === Number(bytes)) {
      const scene = whiteboardDataSchema.safeParse(JSON.parse(raw));
      if (scene.success) return scene.data;
    }
  } catch {
    // JSON parsing errors can contain private scene text.
  }
  throw new Fail('io', 500, 'invalid stored whiteboard scene');
}

function newBoardId(): string {
  return randomBytes(12).toString('hex');
}

interface BoardMetaRow {
  revision: number;
  bindings_version: number;
  id: string;
  title: string;
  version: number;
  bytes: number;
  created_at: number;
  updated_at: number;
}

function metadata(db: Pick<DB, 'get'>, id: string) {
  return db.get<BoardMetaRow>(
    'SELECT id, title, version, revision, bindings_version, bytes, created_at, updated_at FROM whiteboards WHERE id = ?',
    id,
  );
}

function summary(row: BoardMetaRow, workspaces: WorkspaceRef[]): WhiteboardSummary {
  return {
    id: row.id,
    title: row.title,
    version: Number(row.version),
    revision: Number(row.revision),
    bindingsVersion: Number(row.bindings_version),
    bytes: Number(row.bytes),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    workspaces,
  };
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
  readonly #tables: ReturnType<typeof sharedFeature>;
  readonly #log: (line: string) => void;
  readonly #maxPayloadBytes: number;
  readonly #maxBoards: number;
  // Bounded by WHITEBOARD_MAX_BOARDS; caches the last verified on-disk scene
  // digest per board so repeat saves prove byte-for-byte integrity without
  // re-parsing a multi-megabyte JSON scene.
  readonly #verified = new Map<string, { version: number; bytes: number; sha256: Buffer }>();

  constructor(file: string, log: (line: string) => void, opts: WhiteboardStoreOptions = {}) {
    this.#tables = sharedFeature(file, FEATURE, MIGRATIONS, (e) =>
      log(`whiteboard: database schema version ${e.version} is newer than this build; reading only`),
    );
    this.#log = log;
    this.#maxPayloadBytes = opts.maxPayloadBytes ?? WHITEBOARD_MAX_PAYLOAD_BYTES;
    this.#maxBoards = opts.maxBoards ?? WHITEBOARD_MAX_BOARDS;
  }

  #use<T>(fn: (db: DB, writable: boolean) => T): T {
    try {
      return this.#tables(fn);
    } catch (e) {
      if (e instanceof Fail) throw e;
      this.#log(`whiteboard store: ${(e as Error).message}`);
      throw new Fail('io', 500, 'whiteboard store operation failed');
    }
  }

  #workspacesByBoard(db: Pick<DB, 'all'>, ids: readonly string[]): Map<string, WorkspaceRef[]> {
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
    return this.#use((connection) =>
      connection.snapshot((db) => {
        let rows: BoardMetaRow[];
        if (filter.machine && filter.workspace) {
          rows = db.all<BoardMetaRow>(
            `SELECT w.id, w.title, w.version, w.revision, w.bindings_version, w.bytes, w.created_at, w.updated_at
           FROM whiteboards w
           INNER JOIN whiteboard_workspaces bw ON bw.board_id = w.id
           WHERE bw.machine = ? AND bw.workspace = ?
           ORDER BY w.updated_at DESC, w.id ASC`,
            filter.machine,
            filter.workspace,
          );
        } else if (filter.machine) {
          rows = db.all<BoardMetaRow>(
            `SELECT DISTINCT w.id, w.title, w.version, w.revision, w.bindings_version, w.bytes, w.created_at, w.updated_at
           FROM whiteboards w
           INNER JOIN whiteboard_workspaces bw ON bw.board_id = w.id
           WHERE bw.machine = ?
           ORDER BY w.updated_at DESC, w.id ASC`,
            filter.machine,
          );
        } else {
          rows = db.all<BoardMetaRow>(
            `SELECT id, title, version, revision, bindings_version, bytes, created_at, updated_at
           FROM whiteboards
           ORDER BY updated_at DESC, id ASC`,
          );
        }
        const wsMap = this.#workspacesByBoard(
          db,
          rows.map((r) => r.id),
        );
        return rows.map((r) => summary(r, wsMap.get(r.id) ?? []));
      }),
    );
  }

  get(id: string): WhiteboardRecord | undefined {
    let verified: { version: number; bytes: number; sha256: Buffer } | undefined;
    try {
      const record = this.#use((connection) =>
        connection.snapshot((db) => {
          const row = db.get<BoardFullRow>('SELECT * FROM whiteboards WHERE id = ?', id);
          if (!row) return undefined;
          const data = parseData(row.data, row.bytes);
          verified = { version: Number(row.version), bytes: Number(row.bytes), sha256: sha256Utf8(row.data) };
          return { ...summary(row, this.#workspacesByBoard(db, [id]).get(id) ?? []), data };
        }),
      );
      if (record && verified) this.#verified.set(id, verified);
      else this.#verified.delete(id);
      return record;
    } catch (e) {
      this.#verified.delete(id);
      throw e;
    }
  }

  summary(id: string): WhiteboardSummary | undefined {
    return this.#use((connection) =>
      connection.snapshot((db) => {
        const row = metadata(db, id);
        return row ? summary(row, this.#workspacesByBoard(db, [id]).get(id) ?? []) : undefined;
      }),
    );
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
    const res = this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' } satisfies CreateBoardResult;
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
            revision: 1,
            bindingsVersion: 1,
            bytes,
            createdAt: now,
            updatedAt: now,
            workspaces,
          },
        } satisfies CreateBoardResult;
      });
    });
    if (res.ok) {
      this.#verified.set(res.board.id, { version: res.board.version, bytes, sha256: sha256Utf8(json) });
    }
    return res;
  }

  save(id: string, input: SaveBoardInput): SaveBoardResult {
    const serialized = serializeData(input.data);
    if (serialized.bytes > this.#maxPayloadBytes) {
      return { ok: false, reason: 'payload_too_large', bytes: serialized.bytes, maxBytes: this.#maxPayloadBytes };
    }
    const now = input.nowMs ?? Date.now();
    const res = this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' } satisfies SaveBoardResult;
      return db.update(() => {
        const row = db.get<BoardFullRow>('SELECT * FROM whiteboards WHERE id = ?', id);
        if (!row) {
          this.#verified.delete(id);
          return { ok: false, reason: 'not_found' } satisfies SaveBoardResult;
        }
        const currentVersion = Number(row.version);
        if (currentVersion !== input.version) {
          return {
            ok: false,
            reason: 'version_conflict',
            currentVersion,
            updatedAt: Number(row.updated_at),
          } satisfies SaveBoardResult;
        }
        // A scene that became unreadable is kept until it is repaired: the
        // session that writes over it could not have read it.
        const known = this.#verified.get(id);
        const rowBytes = Number(row.bytes);
        if (
          known === undefined ||
          known.version !== currentVersion ||
          known.bytes !== rowBytes ||
          typeof row.data !== 'string' ||
          !sha256Utf8(row.data).equals(known.sha256)
        ) {
          this.#verified.delete(id);
          parseData(row.data, row.bytes);
        }
        db.run(
          `UPDATE whiteboards SET revision = revision + 1, data = ?, bytes = ?, version = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
          serialized.json,
          serialized.bytes,
          currentVersion + 1,
          now,
          id,
          currentVersion,
        );
        return {
          ok: true,
          board: summary(metadata(db, id)!, this.#workspacesByBoard(db, [id]).get(id) ?? []),
        } satisfies SaveBoardResult;
      });
    });
    if (res.ok) {
      this.#verified.set(id, { version: res.board.version, bytes: serialized.bytes, sha256: sha256Utf8(serialized.json) });
    }
    return res;
  }

  setWorkspaces(id: string, { workspaces, expectedBindingsVersion, nowMs = Date.now() }: BindWorkspacesInput): BindWorkspacesResult {
    const normalized = normalizeWorkspaces(workspaces);
    return this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' };
      return db.update(() => {
        const row = metadata(db, id);
        if (!row) return { ok: false, reason: 'not_found' } satisfies BindWorkspacesResult;
        if (expectedBindingsVersion !== Number(row.bindings_version))
          return { ok: false, reason: 'bindings_conflict' } satisfies BindWorkspacesResult;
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
        db.run(
          'UPDATE whiteboards SET revision = revision + 1, bindings_version = bindings_version + 1, updated_at = ? WHERE id = ?',
          nowMs,
          id,
        );
        return {
          ok: true,
          ...summary(metadata(db, id)!, normalized),
        } satisfies BindWorkspacesResult;
      });
    });
  }

  rename(id: string, rawTitle: string, nowMs = Date.now()): RenameBoardResult {
    const title = sanitizeTitle(rawTitle);
    return this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' };
      return db.update(() => {
        const row = metadata(db, id);
        if (!row) return { ok: false, reason: 'not_found' } satisfies RenameBoardResult;
        const changed = row.title !== title;
        if (changed) db.run('UPDATE whiteboards SET revision = revision + 1, title = ?, updated_at = ? WHERE id = ?', title, nowMs, id);
        return {
          ok: true,
          changed,
          board: summary(changed ? metadata(db, id)! : row, this.#workspacesByBoard(db, [id]).get(id) ?? []),
        } satisfies RenameBoardResult;
      });
    });
  }

  delete(id: string): DeleteBoardResult {
    const res = this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' } satisfies DeleteBoardResult;
      return db.update(() => {
        db.run('DELETE FROM whiteboard_workspaces WHERE board_id = ?', id);
        const deleted = db.run('DELETE FROM whiteboards WHERE id = ?', id);
        if (Number(deleted.changes) === 0) return { ok: false, reason: 'not_found' } satisfies DeleteBoardResult;
        return { ok: true, id } satisfies DeleteBoardResult;
      });
    });
    if (res.ok || res.reason === 'not_found') this.#verified.delete(id);
    return res;
  }

  forgetMachine(machine: string): number {
    return this.#use((db, writable) => {
      if (!writable) throw new Fail('read_only', 403);
      return unbindMachine(db, machine);
    });
  }
}

interface MemoryRow {
  revision: number;
  bindingsVersion: number;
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
      revision: r.revision,
      bindingsVersion: r.bindingsVersion,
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
    return { ...this.#summary(r), data: parseData(r.dataJson, r.bytes) };
  }

  async summary(id: string): Promise<WhiteboardSummary | undefined> {
    const r = this.#rows.get(id);
    return r ? this.#summary(r) : undefined;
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
      revision: 1,
      bindingsVersion: 1,
      createdAt: now,
      updatedAt: now,
      workspaces: normalizeWorkspaces(input.workspaces),
    };
    this.#rows.set(id, row);
    return { ok: true, board: { ...this.#summary(row), data: parseData(row.dataJson, row.bytes) } };
  }

  async save(id: string, input: SaveBoardInput): Promise<SaveBoardResult> {
    if (this.#readOnly) return { ok: false, reason: 'read_only' };
    const serialized = serializeData(input.data);
    if (serialized.bytes > this.#maxPayloadBytes) {
      return { ok: false, reason: 'payload_too_large', bytes: serialized.bytes, maxBytes: this.#maxPayloadBytes };
    }
    const row = this.#rows.get(id);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.version !== input.version) {
      return { ok: false, reason: 'version_conflict', currentVersion: row.version, updatedAt: row.updatedAt };
    }
    row.version += 1;
    row.revision++;
    row.dataJson = serialized.json;
    row.bytes = serialized.bytes;
    row.updatedAt = input.nowMs ?? Date.now();
    return { ok: true, board: this.#summary(row) };
  }

  async setWorkspaces(
    id: string,
    { workspaces, expectedBindingsVersion, nowMs = Date.now() }: BindWorkspacesInput,
  ): Promise<BindWorkspacesResult> {
    if (this.#readOnly) return { ok: false, reason: 'read_only' };
    const row = this.#rows.get(id);
    if (!row) return { ok: false, reason: 'not_found' };
    if (expectedBindingsVersion !== row.bindingsVersion) return { ok: false, reason: 'bindings_conflict' };
    row.revision++;
    row.bindingsVersion++;
    row.workspaces = normalizeWorkspaces(workspaces);
    row.updatedAt = nowMs;
    return { ok: true, ...this.#summary(row) };
  }

  async rename(id: string, rawTitle: string, nowMs = Date.now()): Promise<RenameBoardResult> {
    if (this.#readOnly) return { ok: false, reason: 'read_only' };
    const row = this.#rows.get(id);
    if (!row) return { ok: false, reason: 'not_found' };
    const title = sanitizeTitle(rawTitle);
    const changed = row.title !== title;
    if (changed) {
      row.revision++;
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
      if (before !== row.workspaces.length) {
        row.revision++;
        row.bindingsVersion++;
      }
      removed += before - row.workspaces.length;
    }
    return removed;
  }
}
