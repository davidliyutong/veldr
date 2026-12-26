// Whiteboard domain types, bounds and schemas.
// Node-only: runs in both Bun and Electron's Node hub hosts.
import { z } from '../../../backend/shared/vendor/zod.ts';

import { WHITEBOARD_MAX_TITLE_CHARS, type BoardFile, type WorkspaceRef, type WhiteboardSummary } from '../shared/contract.ts';
export {
  WHITEBOARD_MAX_TITLE_CHARS,
  sanitizeTitle,
  type BoardFile,
  type WorkspaceRef,
  type WhiteboardSummary,
} from '../shared/contract.ts';

/** Hard cap on a board's stored scene (16 MiB). */
export { WHITEBOARD_MAX_PAYLOAD_BYTES } from '../shared/contract.ts';
/** Defensive cap on total whiteboards per hub database. */
export const WHITEBOARD_MAX_BOARDS = 500;
/** Maximum workspace bindings per whiteboard. */
export const WHITEBOARD_MAX_WORKSPACES_PER_BOARD = 64;
/** Body limit for small metadata requests (e.g. workspace binding updates). */
export const WHITEBOARD_MAX_META_BODY_BYTES = 64 * 1024;

import { boardId } from '../protocol.ts';
/** Excalidraw names an image by its SHA-1 or a random id. */
const FILE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const WORKSPACE_REF_RE = /^[^\x00-\x1f\x7f]{1,128}$/;

export interface WhiteboardData {
  elements: unknown[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
  [key: string]: unknown;
}

export const DEFAULT_WHITEBOARD_DATA: WhiteboardData = {
  elements: [],
  appState: {},
  files: {},
};

export interface WhiteboardRecord extends WhiteboardSummary {
  data: WhiteboardData;
}

export interface WhiteboardListFilter {
  machine?: string;
  workspace?: string;
}

export interface CreateBoardInput {
  title?: string;
  data?: WhiteboardData;
  workspaces?: readonly WorkspaceRef[];
  nowMs?: number;
}

/** A scene write of a board's live session (live.ts), the only writer of
 * scenes: version is the one it read or last wrote. */
export interface SaveBoardInput {
  version: number;
  data: WhiteboardData;
  /** File IDs already stored in whiteboard_files that remain referenced by this
   * save and are omitted from data.files to avoid resending large blobs. */
  unchangedFiles?: readonly string[];
  nowMs?: number;
}

export type CreateBoardResult =
  | { ok: true; board: WhiteboardRecord }
  | { ok: false; reason: 'payload_too_large'; bytes: number; maxBytes: number }
  | { ok: false; reason: 'limit_exceeded'; maxBoards: number }
  | { ok: false; reason: 'read_only' };

export type SaveBoardResult =
  | { ok: true; board: WhiteboardSummary }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'version_conflict'; currentVersion: number; updatedAt: number }
  | { ok: false; reason: 'payload_too_large'; bytes: number; maxBytes: number }
  | { ok: false; reason: 'read_only' };

export type BindWorkspacesResult =
  | ({ ok: true } & WhiteboardSummary)
  | { ok: false; reason: 'bindings_conflict' }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'read_only' };

/** A rename: the board as it is now; `changed` is false when the title was
 * the same (nothing written). */
export type RenameBoardResult =
  { ok: true; board: WhiteboardSummary; changed: boolean } | { ok: false; reason: 'not_found' } | { ok: false; reason: 'read_only' };

export type DeleteBoardResult = { ok: true; id: string } | { ok: false; reason: 'not_found' } | { ok: false; reason: 'read_only' };

export interface WhiteboardPersistence {
  list(filter?: WhiteboardListFilter): Promise<WhiteboardSummary[]>;
  get(id: string): Promise<WhiteboardRecord | undefined>;
  /** Single stored image of a board without loading or parsing its scene. */
  getFile(boardId: string, fileId: string): Promise<BoardFile | undefined>;
  /** The board without its scene. */
  summary(id: string): Promise<WhiteboardSummary | undefined>;
  create(input: CreateBoardInput): Promise<CreateBoardResult>;
  save(id: string, input: SaveBoardInput): Promise<SaveBoardResult>;
  setWorkspaces(id: string, input: BindWorkspacesInput): Promise<BindWorkspacesResult>;
  /** Sets the title only: the version and the scene stay as they are. */
  rename(id: string, title: string, nowMs?: number): Promise<RenameBoardResult>;
  delete(id: string): Promise<DeleteBoardResult>;
  forgetMachine(machine: string): Promise<number>;
  close?(): Promise<void>;
}

export function isValidBoardId(id: string): boolean {
  return boardId.safeParse(id).success;
}

export function isValidFileId(id: string): boolean {
  return FILE_ID_RE.test(id);
}

export const workspaceRefSchema = z.object({
  machine: z.string().regex(WORKSPACE_REF_RE, 'invalid machine id'),
  workspace: z.string().regex(WORKSPACE_REF_RE, 'invalid workspace id'),
});

export const whiteboardDataSchema = z
  .object({
    elements: z.array(z.unknown()),
    appState: z.record(z.string(), z.unknown()).optional(),
    files: z.record(z.string(), z.unknown()).optional(),
  })
  .passthrough();

export const createBoardBodySchema = z.object({
  title: z
    .string()
    .max(WHITEBOARD_MAX_TITLE_CHARS * 2)
    .optional(),
  data: whiteboardDataSchema.optional(),
  workspaces: z.array(workspaceRefSchema).max(WHITEBOARD_MAX_WORKSPACES_PER_BOARD).optional(),
});

/** An image of a board (Excalidraw's BinaryFileData). */
export const boardFileSchema = z
  .object({
    id: z.string().regex(FILE_ID_RE),
    mimeType: z.string().max(128),
    dataURL: z.string().startsWith('data:'),
    created: z.number(),
  })
  .passthrough();

/** Authoritative predicate deciding whether a `data.files` entry is split into
 * `whiteboard_files` (and eligible for `LiveScene`'s `unchangedFiles` elision).
 * Entries failing this check remain inline in `whiteboards.data`. */
export function isSplitBoardFile(fileId: string, raw: unknown): raw is BoardFile {
  return isValidFileId(fileId) && boardFileSchema.safeParse(raw).success;
}

export const renameBoardBodySchema = z.object({
  title: z.string().max(WHITEBOARD_MAX_TITLE_CHARS * 2),
});

export const bindWorkspacesBodySchema = z.object({
  expectedBindingsVersion: z.number().int().positive(),
  workspaces: z.array(workspaceRefSchema).max(WHITEBOARD_MAX_WORKSPACES_PER_BOARD),
});

export type BindWorkspacesInput = z.output<typeof bindWorkspacesBodySchema> & { nowMs?: number };

/** Deduplicates and validates workspace bindings while preserving order. */
export function normalizeWorkspaces(list: readonly WorkspaceRef[] | undefined): WorkspaceRef[] {
  if (!list || list.length === 0) return [];
  const seen = new Set<string>();
  const out: WorkspaceRef[] = [];
  for (const ref of list) {
    const machine = ref.machine.trim();
    const workspace = ref.workspace.trim();
    if (!WORKSPACE_REF_RE.test(machine) || !WORKSPACE_REF_RE.test(workspace)) continue;
    const key = `${machine}\0${workspace}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ machine, workspace });
    if (out.length >= WHITEBOARD_MAX_WORKSPACES_PER_BOARD) break;
  }
  return out;
}
