// Whiteboard domain types, bounds, schemas, and conflict error (PLAN.md §11.3).
// Node-only: runs in both Bun and Electron's Node hub hosts.
import { z } from '../../../backend/shared/vendor/zod.ts';
import { Fail } from '../../../backend/kernel/fail.ts';

import { WHITEBOARD_MAX_TITLE_CHARS, type WorkspaceRef, type WhiteboardSummary } from '../shared/contract.ts';
export { WHITEBOARD_MAX_TITLE_CHARS, sanitizeTitle, type WorkspaceRef, type WhiteboardSummary } from '../shared/contract.ts';

/** Hard per-save payload cap (16 MiB). */
export { WHITEBOARD_MAX_PAYLOAD_BYTES } from '../shared/contract.ts';
/** Defensive cap on total whiteboards per hub database. */
export const WHITEBOARD_MAX_BOARDS = 500;
/** Maximum workspace bindings per whiteboard. */
export const WHITEBOARD_MAX_WORKSPACES_PER_BOARD = 64;
/** Body limit for small metadata requests (e.g. workspace binding updates). */
export const WHITEBOARD_MAX_META_BODY_BYTES = 64 * 1024;

const BOARD_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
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

export interface SaveBoardInput {
  version: number;
  title?: string;
  data?: WhiteboardData;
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
  create(input: CreateBoardInput): Promise<CreateBoardResult>;
  save(id: string, input: SaveBoardInput): Promise<SaveBoardResult>;
  setWorkspaces(id: string, input: BindWorkspacesInput): Promise<BindWorkspacesResult>;
  /** Sets the title only: the version and the scene stay as they are. */
  rename(id: string, title: string, nowMs?: number): Promise<RenameBoardResult>;
  delete(id: string): Promise<DeleteBoardResult>;
  forgetMachine(machine: string): Promise<number>;
  close?(): Promise<void>;
}

/** Raised when a save arrives with a stale optimistic concurrency version.
 * Carries the current server version in the 409 response body. */
export class VersionConflictFail extends Fail {
  readonly currentVersion: number;
  readonly updatedAt: number;

  constructor(currentVersion: number, updatedAt: number) {
    super('version_conflict', 409, `whiteboard version conflict (current version: ${currentVersion})`);
    this.currentVersion = currentVersion;
    this.updatedAt = updatedAt;
  }

  override body(): { error: string; message: string; version: number; updatedAt: number } {
    return { ...super.body(), version: this.currentVersion, updatedAt: this.updatedAt };
  }
}

export function isValidBoardId(id: string): boolean {
  return BOARD_ID_RE.test(id);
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

export const saveBoardBodySchema = z
  .object({
    version: z.number().int().min(1),
    title: z
      .string()
      .max(WHITEBOARD_MAX_TITLE_CHARS * 2)
      .optional(),
    data: whiteboardDataSchema.optional(),
  })
  .refine((v) => v.title !== undefined || v.data !== undefined, {
    message: 'at least one of title or data must be provided',
  });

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
