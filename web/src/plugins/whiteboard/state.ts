// Zustand cache of whiteboard summaries (metadata only; scene JSON lives in
// hub SQLite and is loaded on demand by WhiteboardPane), the boards this
// browser opened lately (recent.ts), and helpers to open whiteboards as
// layout tabs storing `boardId` only, rename and delete them.
import { create } from 'zustand';
import { actions } from '../../actions';
import { quotedNames } from '../../actions/context';
import { confirmDialog } from '../../dialog';
import { t } from '../../i18n';
import { onReconnect } from '../../lib/reconnect';
import { useStore } from '../../state/store';
import { runBatch } from '../../ui/runBatch';
import {
  whiteboardApi,
  WHITEBOARD_MAX_TITLE_CHARS,
  WhiteboardChange,
  whiteboardErrorText,
  type WhiteboardChangeEvent,
  type WhiteboardSummary,
  type WorkspaceRef,
} from './api';
import { forgetRecent, readRecent, rememberOpened, type RecentBoard } from './recent';
import { whiteboardViewFields } from './view';

export interface WhiteboardsState {
  boards: Record<string, WhiteboardSummary>;
  order: string[];
  loaded: boolean;
  loading: boolean;
  listError?: string;
  /** Deleted board ids noticed during this session (for pane title strike-through). */
  deleted: Record<string, true>;
  /** Last /ws change event per boardId so open panes react cleanly. */
  lastChange: Record<string, WhiteboardChangeEvent>;
  /** When this browser last showed each board in a pane (recent.ts). */
  opened: Record<string, number>;
}

const openedMap = (list: readonly RecentBoard[]): Record<string, number> => Object.fromEntries(list.map((r) => [r.id, r.at]));

export const useWhiteboards = create<WhiteboardsState>(() => ({
  boards: {},
  order: [],
  loaded: false,
  loading: false,
  listError: undefined,
  deleted: {},
  lastChange: {},
  opened: openedMap(readRecent()),
}));

let inflightList: Promise<WhiteboardSummary[]> | undefined;
let reloadListNeeded = false;

const byUpdated = (a: WhiteboardSummary, b: WhiteboardSummary) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);

/** Takes a board's summary, unless the one known is of a later change (an
 * answer that arrives after the broadcast of another client's rename). */
export function noteBoardSummary(summary: WhiteboardSummary): void {
  useWhiteboards.setState((s) => {
    const known = s.boards[summary.id];
    if (known && known.updatedAt > summary.updatedAt) return s;
    const boards = { ...s.boards, [summary.id]: summary };
    const order = Object.values(boards)
      .sort(byUpdated)
      .map((b) => b.id);
    const deleted = { ...s.deleted };
    delete deleted[summary.id];
    return { boards, order, deleted };
  });
}

export function noteBoardDeleted(boardId: string): void {
  const opened = openedMap(forgetRecent(new Set([boardId])));
  useWhiteboards.setState((s) => {
    const boards = { ...s.boards };
    delete boards[boardId];
    const order = s.order.filter((id) => id !== boardId);
    return { boards, order, deleted: { ...s.deleted, [boardId]: true }, opened };
  });
}

/** Notes that a pane shows board `boardId` now (the landing's recent boards). */
export function noteBoardOpened(boardId: string, at = Date.now()): void {
  useWhiteboards.setState({ opened: openedMap(rememberOpened(boardId, at)) });
}

/** Remove from Recent: this browser forgets that it opened the board (the
 * board stays, listed by when it changed). */
export function forgetBoardOpened(boardId: string): void {
  useWhiteboards.setState({ opened: openedMap(forgetRecent(new Set([boardId]))) });
}

export function loadWhiteboards(opts?: { fresh?: boolean }): Promise<WhiteboardSummary[]> {
  if (inflightList) {
    if (!opts?.fresh) return inflightList;
    reloadListNeeded = true;
    return inflightList.catch(() => []).then(() => inflightList ?? loadWhiteboards());
  }
  const run = (): Promise<WhiteboardSummary[]> => {
    useWhiteboards.setState({ loading: true, listError: undefined });
    return whiteboardApi
      .list()
      .then((list) => {
        const boards: Record<string, WhiteboardSummary> = {};
        for (const b of list) boards[b.id] = b;
        const order = list.map((b) => b.id);
        useWhiteboards.setState((s) => ({
          boards,
          order,
          loaded: true,
          loading: false,
          listError: undefined,
          deleted: Object.fromEntries(Object.entries(s.deleted).filter(([id]) => !(id in boards))),
        }));
        return list;
      })
      .catch((e: unknown) => {
        useWhiteboards.setState({ loading: false, listError: whiteboardErrorText(e) });
        throw e;
      })
      .finally(() => {
        if (reloadListNeeded) {
          reloadListNeeded = false;
          inflightList = run();
          void inflightList.catch(() => {});
        } else {
          inflightList = undefined;
        }
      });
  };
  inflightList = run();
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

/** A board on the landing: when it was last opened here or changed on the hub, whichever is later. */
export interface RecentEntry {
  board: WhiteboardSummary;
  at: number;
  /** Whether `at` is this browser's opening (else the hub's last change). */
  opened: boolean;
}

/** The hub's boards, the latest opened here or changed first. */
export function recentBoards(boards: readonly WhiteboardSummary[], opened: Readonly<Record<string, number>>): RecentEntry[] {
  return boards
    .map((board) => {
      const seen = opened[board.id] ?? 0;
      return seen >= board.updatedAt ? { board, at: seen, opened: true } : { board, at: board.updatedAt, opened: false };
    })
    .sort((a, b) => b.at - a.at || a.board.id.localeCompare(b.board.id));
}

/** Reads the list again once a read in flight, which may have been
 * answered before the change, is done. */
function reloadWhiteboards(): void {
  void loadWhiteboards({ fresh: true }).catch(() => {});
}

/** Handles /ws plugin broadcasts from backend/features/whiteboard. A
 * broadcast reaches every page, so it names a board and its version only:
 * titles and the rest are read again from the list, which the hub gives
 * those that may read the boards. */
export function applyWhiteboardMessage(data: unknown): void {
  if (!data || typeof data !== 'object') return;
  const ev = data as Partial<WhiteboardChangeEvent>;
  if (ev.t !== 'changed') return;
  if (typeof ev.boardId !== 'string' || !ev.boardId) {
    if (ev.kind === WhiteboardChange.Bindings) reloadWhiteboards();
    return;
  }
  const change: WhiteboardChangeEvent = {
    t: 'changed',
    kind: ev.kind ?? WhiteboardChange.Updated,
    boardId: ev.boardId,
    ...(typeof ev.version === 'number' ? { version: ev.version } : {}),
    ...(typeof ev.updatedAt === 'number' ? { updatedAt: ev.updatedAt } : {}),
  };
  useWhiteboards.setState((s) => ({
    lastChange: { ...s.lastChange, [change.boardId]: change },
  }));
  if (change.kind === WhiteboardChange.Deleted) {
    noteBoardDeleted(change.boardId);
    return;
  }
  reloadWhiteboards();
}

const reconnectBoardListeners = new Set<() => void>();

/** Subscribes open WhiteboardPanes to /ws reconnects so missed remote edits resync. */
export function onWhiteboardReconnect(fn: () => void): () => void {
  reconnectBoardListeners.add(fn);
  return () => {
    reconnectBoardListeners.delete(fn);
  };
}

onReconnect(() => {
  if (useWhiteboards.getState().loaded || Object.keys(useWhiteboards.getState().boards).length > 0) {
    reloadWhiteboards();
  }
  for (const fn of [...reconnectBoardListeners]) fn();
});

/** Opens a new whiteboard tab on its landing (a new board, or a recent one). */
export function openWhiteboardLanding(machine: string): Promise<string> {
  return actions.openView(machine, whiteboardViewFields(''), { tab: true });
}

/** Creates a whiteboard bound to (machine, workspace) and returns its id, or
 * undefined after telling the user why it could not. */
export async function createWhiteboard(machine: string, workspace?: string): Promise<string | undefined> {
  try {
    const workspaces: WorkspaceRef[] = workspace ? [{ machine, workspace }] : [];
    const { data: _data, ...summary } = await whiteboardApi.create({ workspaces });
    noteBoardSummary(summary);
    return summary.id;
  } catch (e) {
    useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
    return undefined;
  }
}

/** The title of a copy of a board titled title: "{title} copy", else
 * "{title} copy 2"… when a board has it, the title cut so the hub keeps
 * the suffix. */
export function copyTitle(title: string, taken = new Set(Object.values(useWhiteboards.getState().boards).map((b) => b.title))): string {
  const base = title || t('whiteboard.untitled');
  for (let n = 1; ; n++) {
    const fill = (b: string) => (n === 1 ? t('whiteboard.copyOf', { title: b }) : t('whiteboard.copyOfN', { title: b, n }));
    const name = fill(base.slice(0, Math.max(0, WHITEBOARD_MAX_TITLE_CHARS - fill('').length)));
    if (!taken.has(name)) return name;
  }
}

/** Makes a copy of board id: its scene as the hub has it last saved and
 * its workspaces, under copyTitle. The copy's id, or undefined after
 * telling the user why it could not. Two existing routes, so every hub
 * does it. */
export async function duplicateWhiteboard(id: string): Promise<string | undefined> {
  try {
    const src = await whiteboardApi.get(id);
    const { data: _data, ...summary } = await whiteboardApi.create({
      title: copyTitle(src.title),
      data: src.data,
      workspaces: src.workspaces,
    });
    noteBoardSummary(summary);
    return summary.id;
  } catch (e) {
    useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
    return undefined;
  }
}

/** Creates a new whiteboard bound to (machine, workspace) and opens it in a
 * new tab whose layout leaf stores `boardId` ONLY. */
export async function openNewWhiteboard(machine: string, workspace?: string): Promise<string | undefined> {
  if (useStore.getState().viewOnly) return openWhiteboardLanding(machine);
  const id = await createWhiteboard(machine, workspace);
  return id ? actions.openView(machine, whiteboardViewFields(id), { tab: true }) : undefined;
}

/** Opens an existing whiteboard by boardId in a tab (reusing a tab in the same
 * workspace if already showing that boardId). Layout stores `boardId` only. */
export function openExistingWhiteboard(machine: string, boardId: string): Promise<string> {
  return actions.openView(machine, whiteboardViewFields(boardId), {
    tab: true,
    reuse: (v) => v.boardId === boardId,
  });
}

/** Renames a board without touching its version or scene (PUT …/title);
 * the board as the hub keeps it, or undefined after telling the user why not. */
export async function renameWhiteboard(boardId: string, title: string): Promise<WhiteboardSummary | undefined> {
  try {
    const saved = await whiteboardApi.rename(boardId, title);
    noteBoardSummary(saved);
    return saved;
  } catch (e) {
    useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
    return undefined;
  }
}

/** Deletes several boards once the user confirms, in one question that
 * says how many and names them; one call per board, the failures said
 * once. Resolves to the boards deleted. */
export async function deleteWhiteboards(boards: readonly { id: string; title: string }[]): Promise<string[]> {
  if (!boards.length) return [];
  if (boards.length === 1) return (await deleteWhiteboard(boards[0].id, boards[0].title)) ? [boards[0].id] : [];
  const ok = await confirmDialog({
    title: t('whiteboard.deleteNTitle', { n: boards.length }),
    message: t('whiteboard.deleteNConfirm', { names: quotedNames(boards.map((b) => b.title || t('whiteboard.untitled'))) }),
    confirm: t('whiteboard.deleteNButton', { n: boards.length }),
    danger: true,
  });
  if (!ok) return [];
  const r = await runBatch(boards, (b) => whiteboardApi.remove(b.id));
  for (const b of r.done) noteBoardDeleted(b.id);
  if (r.failed.length)
    useStore
      .getState()
      .toast(
        t('ui.batch.failed', { failed: r.failed.length, n: boards.length, error: whiteboardErrorText(r.failed[0].error) }),
        undefined,
        undefined,
        'error',
      );
  return r.done.map((b) => b.id);
}

/** Deletes a board once the user confirms; whether it is gone. */
export async function deleteWhiteboard(boardId: string, title: string): Promise<boolean> {
  const ok = await confirmDialog({
    title: t('whiteboard.deleteConfirmTitle'),
    message: t('whiteboard.deleteConfirm', { title: title || t('whiteboard.untitled') }),
    confirm: t('whiteboard.deleteConfirmButton'),
    danger: true,
  });
  if (!ok) return false;
  try {
    await whiteboardApi.remove(boardId);
    noteBoardDeleted(boardId);
    return true;
  } catch (e) {
    useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
    return false;
  }
}
