// Zustand cache of whiteboard summaries (metadata only; scene JSON lives in
// hub SQLite and is loaded on demand by WhiteboardPane) plus helpers to open
// whiteboards as layout tabs storing `boardId` only.
import { create } from 'zustand';
import { actions } from '../../actions';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { whiteboardApi, whiteboardErrorText, type WhiteboardChangeEvent, type WhiteboardSummary, type WorkspaceRef } from './api';
import { whiteboardViewFields } from './view';

export interface WhiteboardsState {
  boards: Record<string, WhiteboardSummary>;
  order: string[];
  loaded: boolean;
  /** Deleted board ids noticed during this session (for pane title strike-through). */
  deleted: Record<string, true>;
  /** Last /ws change event per boardId so open panes react cleanly. */
  lastChange: Record<string, WhiteboardChangeEvent>;
}

export const useWhiteboards = create<WhiteboardsState>(() => ({
  boards: {},
  order: [],
  loaded: false,
  deleted: {},
  lastChange: {},
}));

let inflightList: Promise<WhiteboardSummary[]> | undefined;

export function noteBoardSummary(summary: WhiteboardSummary): void {
  useWhiteboards.setState((s) => {
    const boards = { ...s.boards, [summary.id]: summary };
    const order = Object.values(boards)
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .map((b) => b.id);
    const deleted = { ...s.deleted };
    delete deleted[summary.id];
    return { boards, order, deleted };
  });
}

export function noteBoardDeleted(boardId: string): void {
  useWhiteboards.setState((s) => {
    const boards = { ...s.boards };
    delete boards[boardId];
    const order = s.order.filter((id) => id !== boardId);
    return { boards, order, deleted: { ...s.deleted, [boardId]: true } };
  });
}

export function loadWhiteboards(): Promise<WhiteboardSummary[]> {
  inflightList ??= whiteboardApi
    .list()
    .then((list) => {
      const boards: Record<string, WhiteboardSummary> = {};
      for (const b of list) boards[b.id] = b;
      const order = list.map((b) => b.id);
      useWhiteboards.setState((s) => ({
        boards,
        order,
        loaded: true,
        deleted: Object.fromEntries(Object.entries(s.deleted).filter(([id]) => !(id in boards))),
      }));
      return list;
    })
    .finally(() => {
      inflightList = undefined;
    });
  return inflightList;
}

export function boardTitleOf(boardId: string): string {
  if (!boardId) return t('whiteboard.title');
  const b = useWhiteboards.getState().boards[boardId];
  return b?.title || t('whiteboard.untitled');
}

export function isBoundToWorkspace(workspaces: readonly WorkspaceRef[], machine: string, workspace: string): boolean {
  return workspaces.some((w) => w.machine === machine && w.workspace === workspace);
}

/** Handles /ws plugin broadcasts from backend/features/whiteboard. */
export function applyWhiteboardMessage(data: unknown): void {
  if (!data || typeof data !== 'object') return;
  const ev = data as Partial<WhiteboardChangeEvent>;
  if (ev.t !== 'changed' || typeof ev.boardId !== 'string' || !ev.boardId) return;
  const change: WhiteboardChangeEvent = {
    t: 'changed',
    kind: ev.kind ?? 'updated',
    boardId: ev.boardId,
    ...(typeof ev.version === 'number' ? { version: ev.version } : {}),
  };
  useWhiteboards.setState((s) => ({
    lastChange: { ...s.lastChange, [change.boardId]: change },
  }));
  if (change.kind === 'deleted') {
    noteBoardDeleted(change.boardId);
    return;
  }
  void loadWhiteboards().catch(() => {});
}

/** Creates a new whiteboard bound to (machine, workspace) and opens it in a new
 * tab whose layout leaf stores `boardId` ONLY. */
export async function openNewWhiteboard(machine: string, workspace?: string): Promise<string | undefined> {
  if (useStore.getState().viewOnly) {
    // Viewers cannot create new boards; open an existing one or an empty picker tab.
    const existing = await loadWhiteboards().catch(() => []);
    const bound = workspace ? existing.find((b) => isBoundToWorkspace(b.workspaces, machine, workspace)) : existing[0];
    const targetId = bound?.id ?? existing[0]?.id ?? '';
    return actions.openView(machine, whiteboardViewFields(targetId), { tab: true });
  }
  try {
    const workspaces: WorkspaceRef[] = workspace ? [{ machine, workspace }] : [];
    const created = await whiteboardApi.create({ workspaces });
    noteBoardSummary({
      id: created.id,
      title: created.title,
      version: created.version,
      bytes: created.bytes,
      createdAt: created.createdAt,
      updatedAt: created.updatedAt,
      workspaces: created.workspaces,
    });
    return actions.openView(machine, whiteboardViewFields(created.id), { tab: true });
  } catch (e) {
    useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
    return undefined;
  }
}

/** Opens an existing whiteboard by boardId in a tab (reusing a tab in the same
 * workspace if already showing that boardId). Layout stores `boardId` only. */
export function openExistingWhiteboard(machine: string, boardId: string): Promise<string> {
  return actions.openView(machine, whiteboardViewFields(boardId), {
    tab: true,
    reuse: (v) => v.boardId === boardId,
  });
}
