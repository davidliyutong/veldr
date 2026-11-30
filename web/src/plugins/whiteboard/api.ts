// HTTP client for the whiteboard backend feature (/api/p/whiteboard/*).
import { hasMessage, t } from '../../i18n';
import { answer, failureCode, jsonInit, PluginError, type AnswerBody } from '../../lib/pluginApi';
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

export interface WhiteboardChangeEvent {
  t: 'changed';
  kind: 'created' | 'updated' | 'bindings' | 'deleted';
  boardId: string;
  version?: number;
}

export class WhiteboardError extends PluginError {
  readonly status: number;
  readonly currentVersion?: number;
  readonly updatedAt?: number;

  constructor(code: string, message: string, status = 0, currentVersion?: number, updatedAt?: number) {
    super(code, message);
    this.name = 'WhiteboardError';
    this.status = status;
    this.currentVersion = currentVersion;
    this.updatedAt = updatedAt;
  }
}

function makeFailure(r: Response, j: AnswerBody): WhiteboardError {
  const code = failureCode(r, j);
  const currentVersion = typeof j.version === 'number' && Number.isInteger(j.version) ? j.version : undefined;
  const updatedAt = typeof j.updatedAt === 'number' && Number.isFinite(j.updatedAt) ? j.updatedAt : undefined;
  return new WhiteboardError(code, j.message ?? r.statusText, r.status, currentVersion, updatedAt);
}

const isAbortError = (e: unknown, signal?: AbortSignal | null): boolean =>
  !!signal?.aborted || (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'AbortError');

async function send<T>(url: string, init?: RequestInit): Promise<T> {
  let r: Response;
  try {
    r = await fetch(url, init);
  } catch (e) {
    if (isAbortError(e, init?.signal)) throw e;
    throw new WhiteboardError('network', e instanceof Error ? e.message : String(e));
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

  save(
    boardId: string,
    body: { version: number; title?: string; data?: WhiteboardData },
    signal?: AbortSignal,
  ): Promise<WhiteboardSummary> {
    return send<WhiteboardSummary>(`${BASE}/${encodeURIComponent(boardId)}`, {
      ...jsonInit('PUT', body),
      ...(signal ? { signal } : {}),
    });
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

export function whiteboardErrorText(e: unknown): string {
  if (e instanceof WhiteboardError) {
    const key = `whiteboard.error.${e.code}`;
    if (hasMessage(key)) {
      return t(key, {
        error: e.message || e.code,
        version: e.currentVersion ?? '?',
      });
    }
    return t('whiteboard.error.failed', { error: e.message || e.code });
  }
  return t('whiteboard.error.failed', { error: e instanceof Error ? e.message : String(e) });
}
