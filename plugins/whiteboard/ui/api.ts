// HTTP client for the whiteboard backend feature (/api/p/whiteboard/*).
import { t } from '@host/i18n';
import { answer, type AnswerBody, ApiError, request, codeText, errorText, failureCode, jsonInit, makeErrorText } from '@host/http';
import { savePayload, type WhiteboardData } from './scene';

import type { WorkspaceRef, WhiteboardSummary } from '../shared/contract.ts';
export {
  WHITEBOARD_MAX_TITLE_CHARS,
  sanitizeTitle as normalizeTitle,
  type WorkspaceRef,
  type WhiteboardSummary,
} from '../shared/contract.ts';

const validVersion = (n: number | undefined) => Number.isSafeInteger(n) && (n ?? 0) > 0;

export function validSummary(boardId: string, board: Partial<WhiteboardSummary>): board is WhiteboardSummary {
  return (
    typeof boardId === 'string' &&
    boardId.length > 0 &&
    board?.id === boardId &&
    validVersion(board.version) &&
    validVersion(board.revision) &&
    validVersion(board.bindingsVersion) &&
    typeof board.title === 'string' &&
    Array.isArray(board.workspaces) &&
    Number.isFinite(board.updatedAt) &&
    Number.isFinite(board.bytes) &&
    Number.isFinite(board.createdAt)
  );
}

export interface WhiteboardRecord extends WhiteboardSummary {
  data: WhiteboardData;
}

/** What the hub broadcasts of a board (plugins/whiteboard/hub/index.ts). */
export const WhiteboardChange = {
  Created: 'created',
  /** A scene saved: a new version. */
  Updated: 'updated',
  /** Its title (which the broadcast leaves out: the list is read again);
   * the version stays. */
  Renamed: 'renamed',
  Bindings: 'bindings',
  Deleted: 'deleted',
} as const;
export type WhiteboardChangeKind = (typeof WhiteboardChange)[keyof typeof WhiteboardChange];

export interface WhiteboardChangeEvent {
  t: 'changed';
  kind: WhiteboardChangeKind;
  boardId: string;
  version?: number;
  updatedAt?: number;
}

/** Codes of the whiteboard routes' failures the pane answers in its own way
 * (plugins/whiteboard). */
export const WhiteboardCode = {
  NotFound: 'not_found',
  /** The board changed since the version a save was based on. */
  VersionConflict: 'version_conflict',
  PayloadTooLarge: 'payload_too_large',
} as const;

export class WhiteboardError extends ApiError {
  readonly currentVersion?: number;
  readonly updatedAt?: number;

  constructor(code: string, message: string, status = 0, currentVersion?: number, updatedAt?: number) {
    super(code, message, status);
    this.name = 'WhiteboardError';
    this.currentVersion = currentVersion;
    this.updatedAt = updatedAt;
  }
}

function makeFailure(r: Response, j: AnswerBody): WhiteboardError {
  const code = failureCode(r, j);
  const currentVersion = typeof j.version === 'number' && Number.isInteger(j.version) ? j.version : undefined;
  const updatedAt = typeof j.updatedAt === 'number' && Number.isFinite(j.updatedAt) ? j.updatedAt : undefined;
  return new WhiteboardError(code, typeof j.message === 'string' ? j.message : r.statusText, r.status, currentVersion, updatedAt);
}

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  return answer<T>(await request(url, init, WhiteboardError), makeFailure);
}

function checked<T extends WhiteboardSummary>(board: T, id = board?.id): T {
  if (!validSummary(id, board)) throw new WhiteboardError('invalid_result', '');
  return board;
}

const BASE = '/api/p/whiteboard/boards';

export const whiteboardApi = {
  async list(filter?: { machine?: string; workspace?: string }, signal?: AbortSignal): Promise<WhiteboardSummary[]> {
    const params = new URLSearchParams();
    if (filter?.machine) params.set('machine', filter.machine);
    if (filter?.workspace) params.set('workspace', filter.workspace);
    const qs = params.toString();
    const url = qs ? `${BASE}?${qs}` : BASE;
    const result = await send<{ boards: WhiteboardSummary[] }>(url, { cache: 'no-store', signal });
    if (!Array.isArray(result?.boards)) throw new WhiteboardError('invalid_result', '');
    for (const board of result.boards) checked(board);
    return result.boards;
  },

  async get(boardId: string, signal?: AbortSignal): Promise<WhiteboardRecord> {
    return checked(await send<WhiteboardRecord>(`${BASE}/${encodeURIComponent(boardId)}`, { cache: 'no-store', signal }), boardId);
  },

  create(body: { title?: string; data?: WhiteboardData; workspaces?: WorkspaceRef[] } = {}): Promise<WhiteboardRecord> {
    return send<WhiteboardRecord>(BASE, jsonInit('POST', body)).then(checked);
  },

  save(boardId: string, version: number, fingerprint: string, signal?: AbortSignal): Promise<WhiteboardSummary> {
    return send<WhiteboardSummary>(`${BASE}/${encodeURIComponent(boardId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: savePayload(version, fingerprint),
      ...(signal ? { signal } : {}),
    });
  },

  /** Sets the title only: the board's version and scene stay as they are. */
  async rename(boardId: string, title: string): Promise<WhiteboardSummary> {
    return checked(await send<WhiteboardSummary>(`${BASE}/${encodeURIComponent(boardId)}/title`, jsonInit('PUT', { title })), boardId);
  },

  async setWorkspaces(board: WhiteboardSummary, workspaces: WorkspaceRef[]): Promise<WhiteboardSummary> {
    checked(board);
    return send<WhiteboardSummary>(
      BASE + '/' + encodeURIComponent(board.id) + '/workspaces',
      jsonInit('PUT', { workspaces, expectedBindingsVersion: board.bindingsVersion }),
    );
  },

  remove(boardId: string): Promise<{ ok: boolean; id: string }> {
    return send<{ ok: boolean; id: string }>(`${BASE}/${encodeURIComponent(boardId)}`, { method: 'DELETE' });
  },
};

/** A failure as the user reads it: the whiteboard's text of its code (a
 * version conflict with the version now), else what failed in the
 * request's words, by the code's common text. */
export const whiteboardErrorText = makeErrorText(WhiteboardError, 'whiteboard.error', {
  special: (e) =>
    e.code === WhiteboardCode.VersionConflict ? t('whiteboard.error.version_conflict', { version: e.currentVersion ?? '?' }) : undefined,
  fallback: (e) => t('whiteboard.error.failed', { error: e instanceof WhiteboardError ? codeText(e.code) : errorText(e) }),
});
