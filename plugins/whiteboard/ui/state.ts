// @state whiteboards | Hub and board id | deletion, edits and reconnect | refresh summaries from Hub SQLite | evict summaries only, never scenes | Whiteboard documents on the hub
// @state-input window-access | Identity changes invalidate summaries while preserving edits
// Zustand cache of whiteboard summaries (metadata only; a board's scene is
// its live session's on the hub, which a window's connection follows:
// board.ts), the boards this
// browser opened lately (recent.ts), and helpers to open whiteboards as
// layout tabs storing `boardId` only, rename and delete them.
import { create } from 'zustand';
import { useAccess } from '@host/access';
import { actions } from '@host/workspace';
import { quotedNames } from '@host/actionContext';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { listReader } from '@host/listReader';
import { onReconnect } from '@host/reconnect';
import { captureBoardWrite } from './access';
import { useStore } from '@host/windowState';
import { runBatch } from '@workspace/ui/runBatch';
import {
  validSummary,
  whiteboardApi,
  WHITEBOARD_MAX_TITLE_CHARS,
  WhiteboardChange,
  whiteboardErrorText,
  type WhiteboardChangeEvent,
  type WhiteboardSummary,
  type WorkspaceRef,
} from './api';
import type { LiveEvent } from '../shared/contract.ts';
import { forgetRecent, readRecent, rememberOpened, type RecentBoard } from './recent';
import { whiteboardViewFields } from './view';

export interface WhiteboardsState {
  boards: Record<string, WhiteboardSummary>;
  bindingWrites: Record<string, { bindingsVersion: number; next: WorkspaceRef[] }>;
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
  bindingWrites: {},
  order: [],
  loaded: false,
  loading: false,
  listError: undefined,
  deleted: {},
  lastChange: {},
  opened: openedMap(readRecent()),
}));

let summaryScope = Symbol();

// Invalidating the metadata cache never overwrites a pending document edit.
function clearMetadata() {
  summaryScope = Symbol();
  summaries.reset();
  useWhiteboards.setState({
    boards: {},
    bindingWrites: {},
    order: [],
    loaded: false,
    loading: false,
    listError: undefined,
    deleted: {},
    lastChange: {},
  });
}

/** Bind a summary update to the identity in which its read or save began. */
export function boardSummaryWriter() {
  const scope = summaryScope;
  return (summary: WhiteboardSummary) => {
    if (scope === summaryScope) noteBoardSummary(summary);
  };
}

const byUpdated = (a: WhiteboardSummary, b: WhiteboardSummary) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);

/** Takes a board's summary, unless the one known is of a later change (an
 * answer that arrives after the broadcast of another client's rename). */
export function noteBoardSummary(summary: WhiteboardSummary): void {
  useWhiteboards.setState((s) => {
    const known = s.boards[summary.id];
    if (s.deleted[summary.id] || (known && summary.revision <= known.revision)) return s;
    const boards = { ...s.boards, [summary.id]: summary };
    const order = Object.values(boards)
      .sort(byUpdated)
      .map((b) => b.id);
    return { boards, order };
  });
}

/** A stored scene: the board's version and time of change, without
 * reading the list again (a board being drawn on is stored every second). */
function noteBoardStored(id: string, version: number, updatedAt: number): void {
  const s = useWhiteboards.getState();
  const known = s.boards[id];
  if (!known) {
    if (s.loaded) reloadWhiteboards();
    return;
  }
  if (version <= known.version) return;
  const boards = { ...s.boards, [id]: { ...known, version, updatedAt } };
  useWhiteboards.setState({
    boards,
    order: Object.values(boards)
      .sort(byUpdated)
      .map((b) => b.id),
  });
}

export function noteBoardDeleted(boardId: string): void {
  const opened = openedMap(forgetRecent(new Set([boardId])));
  useWhiteboards.setState((s) => {
    const boards = { ...s.boards };
    delete boards[boardId];
    const bindingWrites = { ...s.bindingWrites };
    delete bindingWrites[boardId];
    const order = s.order.filter((id) => id !== boardId);
    return { boards, bindingWrites, order, deleted: { ...s.deleted, [boardId]: true }, opened };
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

const summaries = listReader(
  async (signal) => {
    const before = useWhiteboards.getState();
    useWhiteboards.setState({ loading: true, listError: undefined });
    const list = await whiteboardApi.list(undefined, signal);
    return { list, before };
  },
  ({ list, before }) => {
    const boards: Record<string, WhiteboardSummary> = {};
    for (const b of list) boards[b.id] = b;
    const current = useWhiteboards.getState();
    for (const id of new Set([...Object.keys(boards), ...Object.keys(current.boards)])) {
      const latest = current.boards[id];
      const received = boards[id];
      // A receipt may have advanced the local cache while the list was
      // pending. Keep whichever committed revision is actually newer.
      const keep = latest && received ? received.revision <= latest.revision : latest !== before.boards[id];
      // A change announced meanwhile has the list read again, but for a
      // stored scene, whose version and time the read may bring anyway.
      const changed = current.lastChange[id] !== before.lastChange[id] && current.lastChange[id]?.kind !== WhiteboardChange.Updated;
      if (current.deleted[id] || keep || changed) {
        if (latest) boards[id] = latest;
        else delete boards[id];
      }
    }
    const order = Object.values(boards)
      .sort(byUpdated)
      .map((b) => b.id);
    useWhiteboards.setState({ boards, order, loaded: true, loading: false, listError: undefined });
  },
  (e) => useWhiteboards.setState({ loading: false, listError: whiteboardErrorText(e) }),
);

export async function loadWhiteboards(opts?: { fresh?: boolean }): Promise<WhiteboardSummary[]> {
  const scope = summaryScope;
  if (!(await summaries.load(opts?.fresh)) || scope !== summaryScope) return [];
  const { order, boards } = useWhiteboards.getState();
  return order.map((id) => boards[id]);
}

// One pending replacement per board, shared by all panes. A response
// cannot roll back a concurrent save, rename or another workspace edit.
export async function bindBoard(board: WhiteboardSummary, next: WorkspaceRef[], user: string | null) {
  const { id } = board;
  const current = captureBoardWrite(user);
  const state = useWhiteboards.getState();
  if (!current() || state.bindingWrites[id] || state.boards[id] !== board) return;
  const write = { bindingsVersion: board.bindingsVersion, next };
  const owns = () => useWhiteboards.getState().bindingWrites[id] === write;
  useWhiteboards.setState({ bindingWrites: { ...state.bindingWrites, [id]: write } });
  try {
    if (!owns() || !current()) return;
    const saved = await whiteboardApi.setWorkspaces(board, next);
    if (!owns() || !current()) return;
    if (
      useWhiteboards.getState().boards[id] &&
      validSummary(id, saved) &&
      saved.revision > board.revision &&
      saved.bindingsVersion === write.bindingsVersion + 1
    )
      noteBoardSummary(saved);
    else await reloadWhiteboards();
  } catch (error) {
    if (!owns() || !current()) return;
    useStore.getState().toast(whiteboardErrorText(error), undefined, undefined, 'error');
    // Failed delivery may still have committed. Never resend automatically.
    await reloadWhiteboards();
  } finally {
    if (owns())
      useWhiteboards.setState((s) => {
        const bindingWrites = { ...s.bindingWrites };
        delete bindingWrites[id];
        return { bindingWrites };
      });
  }
}

export function boardTitleOf(boardId: string): string {
  if (!boardId) return t('whiteboard.title');
  const b = useWhiteboards.getState().boards[boardId];
  return b ? b.title || t('whiteboard.untitled') : t('whiteboard.title');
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
function reloadWhiteboards() {
  return loadWhiteboards({ fresh: true }).catch(() => {});
}

let liveEvents: ((e: LiveEvent) => void) | undefined;

/** Takes the hub's live board events (board.ts, loaded with the canvas). */
export function onLiveEvents(fn: (e: LiveEvent) => void): void {
  liveEvents = fn;
}

/** Handles /ws plugin events from plugins/whiteboard: the change
 * broadcast, and the live board events sent to this page alone. A
 * broadcast reaches every page, so it names a board, its version and when
 * it changed only: titles and the rest are read again from the list, which
 * the hub gives those that may read the boards. */
export function applyWhiteboardMessage(data: unknown): void {
  if (!data || typeof data !== 'object') return;
  const ev = data as Partial<WhiteboardChangeEvent>;
  if (ev.t !== 'changed') {
    if (typeof (data as { board?: unknown }).board === 'string') liveEvents?.(data as LiveEvent);
    return;
  }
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
  if (change.kind === WhiteboardChange.Deleted) return noteBoardDeleted(change.boardId);
  if (change.kind === WhiteboardChange.Updated && change.version !== undefined && change.updatedAt !== undefined)
    return noteBoardStored(change.boardId, change.version, change.updatedAt);
  reloadWhiteboards();
}

function reconnectBoards() {
  const state = useWhiteboards.getState();
  clearMetadata();
  if (state.loaded || state.loading || Object.keys(state.boards).length > 0) reloadWhiteboards();
}

// Restored tab titles can need metadata before the canvas plugin activates.
// A synchronous swap between the manifest and the loaded view keeps the read.
let owners = 0;
let releaseMetadata: (() => void) | undefined;
export function retainBoardSummaries() {
  owners++;
  if (!releaseMetadata) {
    const access = useAccess.subscribe(reconnectBoards);
    const reconnect = onReconnect(reconnectBoards);
    releaseMetadata = () => {
      access();
      reconnect();
    };
  }
  let live = true;
  return () => {
    if (!live) return;
    live = false;
    if (--owners) return;
    queueMicrotask(() => {
      if (owners || !releaseMetadata) return;
      releaseMetadata();
      releaseMetadata = undefined;
      clearMetadata();
    });
  };
}

/** Opens a new whiteboard tab on its landing (a new board, or a recent one). */
export function openWhiteboardLanding(machine: string): Promise<string> {
  return actions.openView(machine, whiteboardViewFields(''), { tab: true });
}

/** Creates a whiteboard bound to (machine, workspace) and returns its id, or
 * undefined after telling the user why it could not. */
export async function createWhiteboard(machine: string, workspace?: string): Promise<string | undefined> {
  const current = captureBoardWrite();
  if (!current()) return;
  const publish = boardSummaryWriter();
  try {
    const workspaces: WorkspaceRef[] = workspace ? [{ machine, workspace }] : [];
    const { data: _data, ...summary } = await whiteboardApi.create({ workspaces });
    if (!current()) return;
    publish(summary);
    return summary.id;
  } catch (e) {
    if (current()) useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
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

/** Makes a copy of board id: its scene as the hub has it now and its
 * workspaces, under copyTitle. The copy's id, or undefined after
 * telling the user why it could not. Two existing routes, so every hub
 * does it. */
export async function duplicateWhiteboard(id: string): Promise<string | undefined> {
  const current = captureBoardWrite();
  if (!current()) return;
  const publish = boardSummaryWriter();
  try {
    const src = await whiteboardApi.get(id);
    if (!current()) return;
    const { data: _data, ...summary } = await whiteboardApi.create({
      title: copyTitle(src.title),
      data: src.data,
      workspaces: src.workspaces,
    });
    if (!current()) return;
    publish(summary);
    return summary.id;
  } catch (e) {
    if (current()) useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
    return undefined;
  }
}

/** Creates a new whiteboard bound to (machine, workspace) and opens it in a
 * new tab whose layout leaf stores `boardId` ONLY. */
export async function openNewWhiteboard(machine: string, workspace?: string): Promise<string | undefined> {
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

/** Deletes several boards once the user confirms, in one question that
 * says how many and names them; one call per board, the failures said
 * once. Resolves to the boards deleted. */
export async function deleteWhiteboards(boards: readonly { id: string; title: string }[]): Promise<string[]> {
  if (!boards.length) return [];
  if (boards.length === 1) return (await deleteWhiteboard(boards[0].id, boards[0].title)) ? [boards[0].id] : [];
  const current = captureBoardWrite();
  if (!current()) return [];
  const ok = await confirmDialog({
    title: t('whiteboard.deleteNTitle', { n: boards.length }),
    message: t('whiteboard.deleteNConfirm', { names: quotedNames(boards.map((b) => b.title || t('whiteboard.untitled'))) }),
    confirm: t('whiteboard.deleteNButton', { n: boards.length }),
    danger: true,
  });
  if (!ok || !current()) return [];
  const r = await runBatch(boards, (b) => {
    if (!current()) throw new DOMException('Access changed', 'AbortError');
    return whiteboardApi.remove(b.id);
  });
  if (!current()) return [];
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
  const current = captureBoardWrite();
  if (!current()) return false;
  const ok = await confirmDialog({
    title: t('whiteboard.deleteConfirmTitle'),
    message: t('whiteboard.deleteConfirm', { title: title || t('whiteboard.untitled') }),
    confirm: t('whiteboard.deleteConfirmButton'),
    danger: true,
  });
  if (!ok || !current()) return false;
  try {
    await whiteboardApi.remove(boardId);
    if (!current()) return false;
    noteBoardDeleted(boardId);
    return true;
  } catch (e) {
    if (current()) useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
    return false;
  }
}
