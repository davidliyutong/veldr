// HTTP client for the whiteboard backend feature (/api/p/whiteboard/*).
import { t } from '../../i18n';
import { answer, type AnswerBody, ApiError, ClientCode, codeText, errorText, failureCode, jsonInit, makeErrorText } from '../../lib/api';
import type { WhiteboardData } from './scene';

export interface WorkspaceRef {
  machine: string;
  workspace: string;
}

export interface WhiteboardSummary {
  id: string;
  title: string;
  version: number;
  bytes: number;
  createdAt: number;
  updatedAt: number;
  workspaces: WorkspaceRef[];
}

export interface WhiteboardRecord extends WhiteboardSummary {
  data: WhiteboardData;
}

/** What the hub broadcasts of a board (backend/features/whiteboard/hub.ts). */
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

/** The hub's longest title (WHITEBOARD_MAX_TITLE_CHARS of backend/features/whiteboard/types.ts). */
export const WHITEBOARD_MAX_TITLE_CHARS = 120;

/** A title as the hub keeps it (its sanitizeTitle): without control
 * characters, trimmed, cut to the limit. */
export function normalizeTitle(raw: string): string {
  return raw
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, WHITEBOARD_MAX_TITLE_CHARS);
}

/** Codes of the whiteboard routes' failures the pane answers in its own way
 * (backend/features/whiteboard). */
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

const isAbortError = (e: unknown, signal?: AbortSignal | null): boolean =>
  !!signal?.aborted || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError');

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  let r: Response;
  try {
    r = await fetch(url, init);
  } catch (e) {
    if (isAbortError(e, init?.signal)) throw e;
    throw new WhiteboardError(ClientCode.Network, e instanceof Error ? e.message : String(e));
  }
  return answer<T>(r, makeFailure);
}

const BASE = '/api/p/whiteboard/boards';

export const whiteboardApi = {
  list(filter?: { machine?: string; workspace?: string }, signal?: AbortSignal): Promise<WhiteboardSummary[]> {
    const params = new URLSearchParams();
    if (filter?.machine) params.set('machine', filter.machine);
    if (filter?.workspace) params.set('workspace', filter.workspace);
    const qs = params.toString();
    const url = qs ? `${BASE}?${qs}` : BASE;
    return send<{ boards: WhiteboardSummary[] }>(url, signal ? { cache: 'no-store', signal } : { cache: 'no-store' }).then(
      (r) => r.boards ?? [],
    );
  },

  get(boardId: string, signal?: AbortSignal): Promise<WhiteboardRecord> {
    return send<WhiteboardRecord>(`${BASE}/${encodeURIComponent(boardId)}`, signal ? { cache: 'no-store', signal } : { cache: 'no-store' });
  },

  create(body: { title?: string; data?: WhiteboardData; workspaces?: WorkspaceRef[] } = {}): Promise<WhiteboardRecord> {
    return send<WhiteboardRecord>(BASE, jsonInit('POST', body));
  },

  save(boardId: string, body: { version: number; data: WhiteboardData }, signal?: AbortSignal): Promise<WhiteboardSummary> {
    return send<WhiteboardSummary>(`${BASE}/${encodeURIComponent(boardId)}`, {
      ...jsonInit('PUT', body),
      ...(signal ? { signal } : {}),
    });
  },

  /** Sets the title only: the board's version and scene stay as they are. */
  rename(boardId: string, title: string): Promise<WhiteboardSummary> {
    return send<WhiteboardSummary>(`${BASE}/${encodeURIComponent(boardId)}/title`, jsonInit('PUT', { title }));
  },

  setWorkspaces(
    boardId: string,
    workspaces: WorkspaceRef[],
  ): Promise<{ id: string; version: number; workspaces: WorkspaceRef[]; updatedAt: number }> {
    return send<{ id: string; version: number; workspaces: WorkspaceRef[]; updatedAt: number }>(
      `${BASE}/${encodeURIComponent(boardId)}/workspaces`,
      jsonInit('PUT', { workspaces }),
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
