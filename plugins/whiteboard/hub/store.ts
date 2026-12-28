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
  boardFileSchema,
  DEFAULT_WHITEBOARD_DATA,
  isSplitBoardFile,
  normalizeWorkspaces,
  sanitizeTitle,
  whiteboardDataSchema,
  WHITEBOARD_MAX_BOARDS,
  WHITEBOARD_MAX_PAYLOAD_BYTES,
  type BindWorkspacesInput,
  type BindWorkspacesResult,
  type BoardFile,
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
  `CREATE TABLE whiteboard_files (
		board_id TEXT NOT NULL,
		file_id TEXT NOT NULL,
		data TEXT NOT NULL,
		bytes INTEGER NOT NULL,
		PRIMARY KEY (board_id, file_id),
		FOREIGN KEY (board_id) REFERENCES whiteboards(id) ON DELETE CASCADE
	);`,
];

// The source is a stable snapshot under the durable transaction. One
// legal scene can exceed a private RPC frame. Page metadata by rowid
// and read the UTF-8 bytes of that scene before decoding any split code point.
function* migrationRows(db: DB, table: string, keys: string[]) {
  const hasData = keys.includes('data');
  const metadata = keys.filter((key) => key !== 'data');
  if (hasData) metadata.push('length(CAST(data AS BLOB)) AS data_size');
  const columns = 'rowid AS source_id,' + metadata.join(',');
  const head = db.prepare('SELECT ' + columns + ' FROM ' + table + ' ORDER BY rowid LIMIT 64');
  const page = db.prepare('SELECT ' + columns + ' FROM ' + table + ' WHERE rowid > ? ORDER BY rowid LIMIT 64');
  const part = hasData ? db.prepare('SELECT substr(CAST(data AS BLOB), ?, ?) AS chunk FROM ' + table + ' WHERE rowid = ?') : undefined;
  let rows = head.all();
  while (rows.length) {
    for (const row of rows) {
      let data: string | undefined;
      if (part) {
        const size = Number(row.data_size);
        if (!Number.isSafeInteger(size) || size < 0 || size > WHITEBOARD_MAX_PAYLOAD_BYTES) throw Error('invalid board length');
        const buffer = Buffer.allocUnsafe(size);
        for (let offset = 0; offset < size;) {
          const length = Math.min(size - offset, 1 << 20);
          const chunk = part.get(offset + 1, length, row.source_id!)?.chunk;
          if (!(chunk instanceof Uint8Array) || chunk.length !== length) throw Error('incomplete board record');
          buffer.set(chunk, offset);
          offset += length;
        }
        data = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer);
      }
      yield keys.map((key) => (key === 'data' ? data! : row[key]!));
    }
    if (rows.length < 64) break;
    rows = page.all(rows.at(-1)!.source_id!);
  }
}

// The source stays locked until the destination is durable. After an
// interrupted handoff a row can exist in both databases. Only an exact
// match may be treated as a completed copy.
function moveBoards(settingsFile: string, file: string) {
  const source = hubDBBeside(settingsFile, 'settings');
  if (!source || !exists(source)) return;
  withShared(source, (old) => {
    const featureRow = () => old.get<{ version: number }>('SELECT version FROM store_features WHERE feature=?', FEATURE);
    if (!featureRow()) return;
    old.durable(() => {
      const current = featureRow();
      if (!current) return;
      // Legacy hub-<host>.db runs MIGRATIONS.slice(0, 2) so it never gets
      // whiteboard_files created on it; a v3 source migrates all three tables,
      // and a newer source (v4+) is refused.
      if (Number(current.version) <= 2) old.migrate(FEATURE, MIGRATIONS.slice(0, 2));
      else old.migrate(FEATURE, MIGRATIONS);
      const hasFilesTable = !!old.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='whiteboard_files'");
      const tables = [
        ['whiteboards', 'id,title,data,bytes,version,created_at,updated_at,revision,bindings_version'],
        ['whiteboard_workspaces', 'board_id,machine,workspace,bound_at'],
        ...(hasFilesTable ? ([['whiteboard_files', 'board_id,file_id,data,bytes']] as const) : []),
      ] as const;
      withShared(file, (db) =>
        db.durable(() => {
          db.migrate(FEATURE, MIGRATIONS);
          for (const [table, columns] of tables) {
            const keys = columns.split(',');
            const insert = db.prepare('INSERT INTO ' + table + ' (' + columns + ') VALUES (' + keys.map(() => '?').join(',') + ')');
            const copied = db.prepare('SELECT 1 FROM ' + table + ' WHERE ' + keys.map((key) => key + '=?').join(' AND '));
            for (const values of migrationRows(old, table, keys)) {
              if (!copied.get(...values)) insert.run(...values);
            }
          }
        }),
      );
      old.exec('DROP TABLE IF EXISTS whiteboard_files; DROP TABLE whiteboard_workspaces; DROP TABLE whiteboards;');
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

interface SerializedFile {
  readonly json: string;
  readonly bytes: number;
  readonly sha256: Buffer;
}

interface SplitBoardData {
  readonly sceneJson: string;
  readonly sceneBytes: number;
  readonly files: Map<string, SerializedFile>;
  readonly filesBytes: number;
}

function splitBoardData(data: WhiteboardData): SplitBoardData {
  const files = new Map<string, SerializedFile>();
  let filesBytes = 0;
  let sceneData: WhiteboardData = data;
  if (data.files && typeof data.files === 'object') {
    const inlineFiles: Record<string, unknown> = {};
    let movedAny = false;
    for (const [fileId, raw] of Object.entries(data.files)) {
      if (isSplitBoardFile(fileId, raw)) {
        const json = JSON.stringify(raw);
        const bytes = Buffer.byteLength(json, 'utf8');
        files.set(fileId, { json, bytes, sha256: sha256Utf8(json) });
        filesBytes += bytes;
        movedAny = true;
      } else {
        Object.defineProperty(inlineFiles, fileId, { value: raw, enumerable: true, writable: true, configurable: true });
      }
    }
    if (movedAny) sceneData = { ...data, files: inlineFiles };
  }
  const sceneJson = JSON.stringify(sceneData);
  const sceneBytes = Buffer.byteLength(sceneJson, 'utf8');
  return { sceneJson, sceneBytes, files, filesBytes };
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

function parseFileData(raw: string, bytes: number): BoardFile {
  try {
    if (typeof raw === 'string' && Buffer.byteLength(raw, 'utf8') === Number(bytes)) {
      const file = boardFileSchema.safeParse(JSON.parse(raw));
      if (file.success) return file.data;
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

interface FileRow {
  file_id: string;
  data: string;
  bytes: number;
}

const BOARD_META_COLS = `w.id, w.title, w.version, w.revision, w.bindings_version,
  w.bytes + COALESCE((SELECT SUM(bytes) FROM whiteboard_files WHERE board_id = w.id), 0) AS bytes,
  w.created_at, w.updated_at`;

function metadata(db: Pick<DB, 'get'>, id: string) {
  return db.get<BoardMetaRow>(`SELECT ${BOARD_META_COLS} FROM whiteboards w WHERE w.id = ?`, id);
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
  // and per-file digests so repeat saves prove byte-for-byte integrity without
  // re-parsing JSON scenes or multi-megabyte image blobs.
  readonly #verified = new Map<string, { version: number; bytes: number; sha256: Buffer }>();
  readonly #verifiedFiles = new Map<string, Map<string, { bytes: number; sha256: Buffer }>>();

  constructor(file: string, log: (line: string) => void, opts: WhiteboardStoreOptions = {}) {
    this.#tables = sharedFeature(file, FEATURE, MIGRATIONS, (e) =>
      log(`whiteboard: database schema version ${e.version} is newer than this build; reading only`),
    );
    this.#log = log;
    this.#maxPayloadBytes = opts.maxPayloadBytes ?? WHITEBOARD_MAX_PAYLOAD_BYTES;
    this.#maxBoards = opts.maxBoards ?? WHITEBOARD_MAX_BOARDS;
  }

  #evictCache(id: string): void {
    this.#verified.delete(id);
    this.#verifiedFiles.delete(id);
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
            `SELECT ${BOARD_META_COLS}
           FROM whiteboards w
           INNER JOIN whiteboard_workspaces bw ON bw.board_id = w.id
           WHERE bw.machine = ? AND bw.workspace = ?
           ORDER BY w.updated_at DESC, w.id ASC`,
            filter.machine,
            filter.workspace,
          );
        } else if (filter.machine) {
          rows = db.all<BoardMetaRow>(
            `SELECT DISTINCT ${BOARD_META_COLS}
           FROM whiteboards w
           INNER JOIN whiteboard_workspaces bw ON bw.board_id = w.id
           WHERE bw.machine = ?
           ORDER BY w.updated_at DESC, w.id ASC`,
            filter.machine,
          );
        } else {
          rows = db.all<BoardMetaRow>(
            `SELECT ${BOARD_META_COLS}
           FROM whiteboards w
           ORDER BY w.updated_at DESC, w.id ASC`,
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
    let verifiedFiles: Map<string, { bytes: number; sha256: Buffer }> | undefined;
    try {
      const record = this.#use((connection) =>
        connection.snapshot((db) => {
          const row = db.get<BoardFullRow>('SELECT * FROM whiteboards WHERE id = ?', id);
          if (!row) return undefined;
          const data = parseData(row.data, row.bytes);
          const fileRows = db.all<FileRow>('SELECT file_id, data, bytes FROM whiteboard_files WHERE board_id = ?', id);
          let filesBytes = 0;
          if (fileRows.length > 0) {
            const merged: Record<string, unknown> = {};
            if (data.files && typeof data.files === 'object') {
              for (const [k, v] of Object.entries(data.files)) {
                Object.defineProperty(merged, k, { value: v, enumerable: true, writable: true, configurable: true });
              }
            }
            verifiedFiles = new Map();
            for (const f of fileRows) {
              const parsed = parseFileData(f.data, f.bytes);
              Object.defineProperty(merged, f.file_id, { value: parsed, enumerable: true, writable: true, configurable: true });
              const fBytes = Number(f.bytes);
              filesBytes += fBytes;
              verifiedFiles.set(f.file_id, { bytes: fBytes, sha256: sha256Utf8(f.data) });
            }
            data.files = merged;
          }
          verified = { version: Number(row.version), bytes: Number(row.bytes), sha256: sha256Utf8(row.data) };
          return {
            ...summary({ ...row, bytes: Number(row.bytes) + filesBytes }, this.#workspacesByBoard(db, [id]).get(id) ?? []),
            data,
          };
        }),
      );
      if (record && verified) {
        this.#verified.set(id, verified);
        if (verifiedFiles && verifiedFiles.size > 0) this.#verifiedFiles.set(id, verifiedFiles);
        else this.#verifiedFiles.delete(id);
      } else {
        this.#evictCache(id);
      }
      return record;
    } catch (e) {
      this.#evictCache(id);
      throw e;
    }
  }

  getFile(boardId: string, fileId: string): BoardFile | undefined {
    return this.#use((connection) =>
      connection.snapshot((db) => {
        const fileRow = db.get<FileRow>(
          'SELECT file_id, data, bytes FROM whiteboard_files WHERE board_id = ? AND file_id = ?',
          boardId,
          fileId,
        );
        if (fileRow) return parseFileData(fileRow.data, fileRow.bytes);
        // If this board already stores files in whiteboard_files, no inline fallback exists.
        if (db.get('SELECT 1 FROM whiteboard_files WHERE board_id = ? LIMIT 1', boardId)) return undefined;
        // Legacy pre-v3 fallback: inline files inside whiteboards.data.
        const row = db.get<Pick<BoardFullRow, 'data' | 'bytes'>>('SELECT data, bytes FROM whiteboards WHERE id = ?', boardId);
        if (!row) return undefined;
        const data = parseData(row.data, row.bytes);
        if (!data.files || !Object.hasOwn(data.files, fileId)) return undefined;
        const parsed = boardFileSchema.safeParse(data.files[fileId]);
        if (!parsed.success) throw new Fail('io', 500, 'invalid stored whiteboard scene');
        return parsed.data;
      }),
    );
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
    const split = splitBoardData(data);
    const totalBytes = split.sceneBytes + split.filesBytes;
    if (totalBytes > this.#maxPayloadBytes) {
      return { ok: false, reason: 'payload_too_large', bytes: totalBytes, maxBytes: this.#maxPayloadBytes };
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
          split.sceneJson,
          split.sceneBytes,
          now,
          now,
        );
        for (const [fileId, f] of split.files) {
          db.run(
            `INSERT INTO whiteboard_files (board_id, file_id, data, bytes)
             VALUES (?, ?, ?, ?)`,
            id,
            fileId,
            f.json,
            f.bytes,
          );
        }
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
            bytes: totalBytes,
            createdAt: now,
            updatedAt: now,
            workspaces,
          },
        } satisfies CreateBoardResult;
      });
    });
    if (res.ok) {
      this.#verified.set(res.board.id, { version: res.board.version, bytes: split.sceneBytes, sha256: sha256Utf8(split.sceneJson) });
      if (split.files.size > 0) {
        const verifiedFiles = new Map<string, { bytes: number; sha256: Buffer }>();
        for (const [fileId, f] of split.files) verifiedFiles.set(fileId, { bytes: f.bytes, sha256: f.sha256 });
        this.#verifiedFiles.set(res.board.id, verifiedFiles);
      } else {
        this.#verifiedFiles.delete(res.board.id);
      }
    }
    return res;
  }

  save(id: string, input: SaveBoardInput): SaveBoardResult {
    const split = splitBoardData(input.data);
    if (split.sceneBytes + split.filesBytes > this.#maxPayloadBytes) {
      return {
        ok: false,
        reason: 'payload_too_large',
        bytes: split.sceneBytes + split.filesBytes,
        maxBytes: this.#maxPayloadBytes,
      };
    }
    const unchangedFiles = input.unchangedFiles ?? [];
    const now = input.nowMs ?? Date.now();
    let nextVerifiedFiles: Map<string, { bytes: number; sha256: Buffer }> | undefined;
    const res = this.#use((db, writable) => {
      if (!writable) return { ok: false, reason: 'read_only' } satisfies SaveBoardResult;
      return db.update(() => {
        const row = db.get<BoardFullRow>('SELECT * FROM whiteboards WHERE id = ?', id);
        if (!row) {
          this.#evictCache(id);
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
        // 1. Verify whiteboards.data via Tier 1 #verified fast-path (fallback full parseData).
        // A scene that became unreadable is kept until repaired.
        const known = this.#verified.get(id);
        const rowBytes = Number(row.bytes);
        let existingScene: WhiteboardData | undefined;
        if (
          known === undefined ||
          known.version !== currentVersion ||
          known.bytes !== rowBytes ||
          typeof row.data !== 'string' ||
          !sha256Utf8(row.data).equals(known.sha256)
        ) {
          this.#verified.delete(id);
          existingScene = parseData(row.data, row.bytes);
        }

        // 2. Verify EVERY existing whiteboard_files row for board_id via per-file
        // #verifiedFiles (bytes, sha256) fast-path (fallback parseFileData).
        const existingFileRows = db.all<FileRow>('SELECT file_id, data, bytes FROM whiteboard_files WHERE board_id = ?', id);
        const knownFiles = this.#verifiedFiles.get(id);
        const existingFilesById = new Map<string, { bytes: number; sha256: Buffer }>();
        for (const f of existingFileRows) {
          const fBytes = Number(f.bytes);
          const knownFile = knownFiles?.get(f.file_id);
          let sha: Buffer;
          if (
            knownFile !== undefined &&
            knownFile.bytes === fBytes &&
            typeof f.data === 'string' &&
            (sha = sha256Utf8(f.data)).equals(knownFile.sha256)
          ) {
            existingFilesById.set(f.file_id, { bytes: fBytes, sha256: sha });
          } else {
            knownFiles?.delete(f.file_id);
            parseFileData(f.data, f.bytes);
            existingFilesById.set(f.file_id, { bytes: fBytes, sha256: sha256Utf8(f.data) });
          }
        }

        // 3. Reconcile unchangedFiles + new files (migrating any legacy pre-v3 inline
        // files transparently into whiteboard_files) and verify total size cap.
        const keepFileIds = new Set<string>(split.files.keys());
        const toInsert = new Map<string, SerializedFile>();
        for (const [fid, f] of split.files) {
          if (!existingFilesById.has(fid)) toInsert.set(fid, f);
        }
        for (const fid of unchangedFiles) {
          if (keepFileIds.has(fid)) continue;
          if (existingFilesById.has(fid)) {
            keepFileIds.add(fid);
            continue;
          }
          // Pre-v3 inline fallback: migrate inline file into whiteboard_files.
          existingScene ??= parseData(row.data, row.bytes);
          const legacy = existingScene.files && Object.hasOwn(existingScene.files, fid) ? existingScene.files[fid] : undefined;
          if (!isSplitBoardFile(fid, legacy)) {
            throw new Fail('io', 500, 'missing stored whiteboard file');
          }
          const json = JSON.stringify(legacy);
          const bytes = Buffer.byteLength(json, 'utf8');
          toInsert.set(fid, { json, bytes, sha256: sha256Utf8(json) });
          keepFileIds.add(fid);
        }

        let keptFilesBytes = 0;
        const verifiedNext = new Map<string, { bytes: number; sha256: Buffer }>();
        for (const fid of keepFileIds) {
          const existing = existingFilesById.get(fid);
          if (existing) {
            keptFilesBytes += existing.bytes;
            verifiedNext.set(fid, existing);
          } else {
            const inserted = toInsert.get(fid)!;
            keptFilesBytes += inserted.bytes;
            verifiedNext.set(fid, { bytes: inserted.bytes, sha256: inserted.sha256 });
          }
        }
        const totalBytes = split.sceneBytes + keptFilesBytes;
        if (totalBytes > this.#maxPayloadBytes) {
          return { ok: false, reason: 'payload_too_large', bytes: totalBytes, maxBytes: this.#maxPayloadBytes } satisfies SaveBoardResult;
        }

        for (const [fid, f] of toInsert) {
          db.run('INSERT OR IGNORE INTO whiteboard_files (board_id, file_id, data, bytes) VALUES (?, ?, ?, ?)', id, fid, f.json, f.bytes);
        }
        for (const fid of existingFilesById.keys()) {
          if (!keepFileIds.has(fid)) {
            db.run('DELETE FROM whiteboard_files WHERE board_id = ? AND file_id = ?', id, fid);
          }
        }

        db.run(
          `UPDATE whiteboards SET revision = revision + 1, data = ?, bytes = ?, version = ?, updated_at = ?
           WHERE id = ? AND version = ?`,
          split.sceneJson,
          split.sceneBytes,
          currentVersion + 1,
          now,
          id,
          currentVersion,
        );
        nextVerifiedFiles = verifiedNext;
        return {
          ok: true,
          board: summary(metadata(db, id)!, this.#workspacesByBoard(db, [id]).get(id) ?? []),
        } satisfies SaveBoardResult;
      });
    });
    if (res.ok) {
      this.#verified.set(id, { version: res.board.version, bytes: split.sceneBytes, sha256: sha256Utf8(split.sceneJson) });
      if (nextVerifiedFiles && nextVerifiedFiles.size > 0) this.#verifiedFiles.set(id, nextVerifiedFiles);
      else this.#verifiedFiles.delete(id);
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
        db.run('DELETE FROM whiteboard_files WHERE board_id = ?', id);
        db.run('DELETE FROM whiteboard_workspaces WHERE board_id = ?', id);
        const deleted = db.run('DELETE FROM whiteboards WHERE id = ?', id);
        if (Number(deleted.changes) === 0) return { ok: false, reason: 'not_found' } satisfies DeleteBoardResult;
        return { ok: true, id } satisfies DeleteBoardResult;
      });
    });
    if (res.ok || res.reason === 'not_found') this.#evictCache(id);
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
  sceneBytes: number;
  files: Map<string, { json: string; bytes: number }>;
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

  #hydrateData(r: MemoryRow): WhiteboardData {
    const data = parseData(r.dataJson, r.sceneBytes);
    if (r.files.size > 0) {
      const merged: Record<string, unknown> = {};
      if (data.files && typeof data.files === 'object') {
        for (const [k, v] of Object.entries(data.files)) {
          Object.defineProperty(merged, k, { value: v, enumerable: true, writable: true, configurable: true });
        }
      }
      for (const [fileId, f] of r.files) {
        Object.defineProperty(merged, fileId, {
          value: parseFileData(f.json, f.bytes),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      data.files = merged;
    }
    return data;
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
    return { ...this.#summary(r), data: this.#hydrateData(r) };
  }

  async getFile(boardId: string, fileId: string): Promise<BoardFile | undefined> {
    const r = this.#rows.get(boardId);
    if (!r) return undefined;
    const f = r.files.get(fileId);
    if (f) return parseFileData(f.json, f.bytes);
    if (r.files.size > 0) return undefined;
    const data = parseData(r.dataJson, r.sceneBytes);
    if (!data.files || !Object.hasOwn(data.files, fileId)) return undefined;
    const parsed = boardFileSchema.safeParse(data.files[fileId]);
    if (!parsed.success) throw new Fail('io', 500, 'invalid stored whiteboard scene');
    return parsed.data;
  }

  async summary(id: string): Promise<WhiteboardSummary | undefined> {
    const r = this.#rows.get(id);
    return r ? this.#summary(r) : undefined;
  }

  async create(input: CreateBoardInput): Promise<CreateBoardResult> {
    if (this.#readOnly) return { ok: false, reason: 'read_only' };
    const data = input.data ?? { ...DEFAULT_WHITEBOARD_DATA };
    const split = splitBoardData(data);
    const totalBytes = split.sceneBytes + split.filesBytes;
    if (totalBytes > this.#maxPayloadBytes) {
      return { ok: false, reason: 'payload_too_large', bytes: totalBytes, maxBytes: this.#maxPayloadBytes };
    }
    if (this.#rows.size >= this.#maxBoards) {
      return { ok: false, reason: 'limit_exceeded', maxBoards: this.#maxBoards };
    }
    const now = input.nowMs ?? Date.now();
    const id = newBoardId();
    const files = new Map<string, { json: string; bytes: number }>();
    for (const [fileId, f] of split.files) files.set(fileId, { json: f.json, bytes: f.bytes });
    const row: MemoryRow = {
      id,
      title: sanitizeTitle(input.title ?? ''),
      dataJson: split.sceneJson,
      sceneBytes: split.sceneBytes,
      files,
      bytes: totalBytes,
      version: 1,
      revision: 1,
      bindingsVersion: 1,
      createdAt: now,
      updatedAt: now,
      workspaces: normalizeWorkspaces(input.workspaces),
    };
    this.#rows.set(id, row);
    return { ok: true, board: { ...this.#summary(row), data: this.#hydrateData(row) } };
  }

  async save(id: string, input: SaveBoardInput): Promise<SaveBoardResult> {
    if (this.#readOnly) return { ok: false, reason: 'read_only' };
    const split = splitBoardData(input.data);
    if (split.sceneBytes + split.filesBytes > this.#maxPayloadBytes) {
      return {
        ok: false,
        reason: 'payload_too_large',
        bytes: split.sceneBytes + split.filesBytes,
        maxBytes: this.#maxPayloadBytes,
      };
    }
    const row = this.#rows.get(id);
    if (!row) return { ok: false, reason: 'not_found' };
    if (row.version !== input.version) {
      return { ok: false, reason: 'version_conflict', currentVersion: row.version, updatedAt: row.updatedAt };
    }
    const nextFiles = new Map<string, { json: string; bytes: number }>();
    for (const [fileId, f] of split.files) {
      const existing = row.files.get(fileId);
      nextFiles.set(fileId, existing ?? { json: f.json, bytes: f.bytes });
    }
    for (const fid of input.unchangedFiles ?? []) {
      if (nextFiles.has(fid)) continue;
      const existing = row.files.get(fid);
      if (!existing) throw new Fail('io', 500, 'missing stored whiteboard file');
      nextFiles.set(fid, existing);
    }
    let filesBytes = 0;
    for (const f of nextFiles.values()) filesBytes += f.bytes;
    const totalBytes = split.sceneBytes + filesBytes;
    if (totalBytes > this.#maxPayloadBytes) {
      return { ok: false, reason: 'payload_too_large', bytes: totalBytes, maxBytes: this.#maxPayloadBytes };
    }
    row.version += 1;
    row.revision++;
    row.dataJson = split.sceneJson;
    row.sceneBytes = split.sceneBytes;
    row.files = nextFiles;
    row.bytes = totalBytes;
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
