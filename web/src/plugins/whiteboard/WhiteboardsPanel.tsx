// The right sidebar's Whiteboards panel: every board of the hub, the latest
// changed first, with when and the workspaces it belongs to; a filter by
// title and, by a switch this browser keeps, the boards of the shown
// workspace only. A click opens the board in a tab of the shown workspace
// (its tab there if it has one); + in the panel's header (WhiteboardsActions)
// makes a new one bound to that workspace.
// Each can be renamed in place (the pencil, or F2 on its row), which leaves
// its version and scene alone, or deleted. The list follows the hub's
// broadcasts (state.ts applyWhiteboardMessage).
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Pencil, PenTool, Plus, SearchX, Trash2 } from 'lucide-react';
import { canOperateResource, useAccess } from '../../access';
import { storage } from '../../brand';
import { relativeTime } from '../../conversation/format';
import { locale, t } from '../../i18n';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import * as L from '../../term/layout';
import { EmptyState, ErrorState, List, ListRow, LoadingState, Switch } from '../../ui';
import { normalizeTitle, WHITEBOARD_MAX_TITLE_CHARS, whiteboardErrorText, type WhiteboardSummary, type WorkspaceRef } from './api';
import {
  deleteWhiteboard,
  isBoundToWorkspace,
  loadWhiteboards,
  openExistingWhiteboard,
  openNewWhiteboard,
  renameWhiteboard,
  useWhiteboards,
} from './state';
import { WHITEBOARD_PLUGIN } from './view';
import './whiteboard.css';

/** Where this browser keeps the panel's "this workspace only" switch. */
export const PANEL_HERE_ONLY_KEY = 'whiteboard.panel.hereOnly';

const ROW = '[data-whiteboard-row]';

function readHereOnly(): boolean {
  return storage.get(PANEL_HERE_ONLY_KEY) === '1';
}

/** Whether the user may only look at the boards. */
function useReadOnly(): boolean {
  const viewOnly = useStore((s) => s.viewOnly);
  const caps = useAccess((s) => s.capabilities);
  return viewOnly || (caps !== null && !canOperateResource(caps, 'plugin', WHITEBOARD_PLUGIN));
}

/** The panel's header actions (PanelDef.actions): a new board, bound to the
 * shown workspace. */
export function WhiteboardsActions() {
  const m = useStore((s) => s.machineId);
  const readOnly = useReadOnly();
  const workspace = useTerms((s) => {
    const layout = m ? s.machines[m]?.layout : undefined;
    return layout ? (L.selectedWorkspace(layout)?.id ?? '') : '';
  });
  if (readOnly) return null;
  return (
    <button
      type="button"
      className="icon"
      disabled={!m}
      aria-label={t('whiteboard.newBoard')}
      title={t('whiteboard.newBoard')}
      onClick={() => m && void openNewWhiteboard(m, workspace || undefined)}
    >
      <Plus />
    </button>
  );
}

export function WhiteboardsPanel() {
  const m = useStore((s) => s.machineId);
  const machines = useStore((s) => s.machines);
  const readOnly = useReadOnly();
  const termMachines = useTerms((s) => s.machines);
  const boardsMap = useWhiteboards((s) => s.boards);
  const order = useWhiteboards((s) => s.order);
  const loaded = useWhiteboards((s) => s.loaded);
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState('');
  const [hereOnly, setHereOnly] = useState(readHereOnly);
  const [renaming, setRenaming] = useState<string>();
  const listRef = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    setError(undefined);
    loadWhiteboards().catch((e: unknown) => setError(whiteboardErrorText(e)));
  }, []);
  useEffect(load, [load]);

  const layout = m ? termMachines[m]?.layout : undefined;
  const workspace = layout ? (L.selectedWorkspace(layout)?.id ?? '') : '';

  /** A binding as the user reads it: the workspace's name, after its machine's when not the shown one. */
  const wsLabel = (ref: WorkspaceRef): string => {
    const ws = termMachines[ref.machine]?.layout?.workspaces.find((w) => w.id === ref.workspace);
    const name = ws?.name || ws?.cwd || ref.workspace;
    return ref.machine === m ? name : `${machines[ref.machine]?.label || ref.machine} / ${name}`;
  };

  const boards = useMemo(() => order.map((id) => boardsMap[id]).filter((b): b is WhiteboardSummary => !!b), [order, boardsMap]);
  const needle = query.trim().toLocaleLowerCase();
  const shown = boards.filter(
    (b) =>
      (!hereOnly || !m || !workspace || isBoundToWorkspace(b.workspaces, m, workspace)) &&
      (!needle || (b.title || t('whiteboard.untitled')).toLocaleLowerCase().includes(needle)),
  );

  const toggleHereOnly = (on: boolean) => {
    setHereOnly(on);
    storage.set(PANEL_HERE_ONLY_KEY, on ? '1' : '0');
  };

  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.altKey || e.ctrlKey || e.metaKey || renaming) return;
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>(ROW) ?? [])];
    const at = rows.indexOf(document.activeElement as HTMLElement);
    let next: number;
    if (e.key === 'ArrowDown') next = Math.min(rows.length - 1, at + 1);
    else if (e.key === 'ArrowUp') next = Math.max(0, at - 1);
    else return;
    e.preventDefault();
    rows[next]?.focus();
  };

  const now = Date.now();
  return (
    <div className="whiteboard-panel">
      <div className="whiteboard-panel-filter">
        <input
          type="search"
          placeholder={t('whiteboard.panel.filter')}
          aria-label={t('whiteboard.panel.filter')}
          value={query}
          spellCheck={false}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setQuery('');
            else if (e.key === 'ArrowDown') {
              e.preventDefault();
              listRef.current?.querySelector<HTMLElement>(ROW)?.focus();
            }
          }}
        />
      </div>
      <div className="whiteboard-panel-scope small">
        <Switch id="whiteboard-here-only" checked={hereOnly} disabled={!workspace} onChange={toggleHereOnly} />
        <label htmlFor="whiteboard-here-only">{t('whiteboard.panel.hereOnly')}</label>
      </div>
      {error ? (
        <ErrorState onRetry={load}>{error}</ErrorState>
      ) : !loaded ? (
        <LoadingState>{t('whiteboard.status.loading')}</LoadingState>
      ) : boards.length === 0 ? (
        <EmptyState icon={<PenTool />}>{t('whiteboard.boardsEmpty')}</EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState icon={<SearchX />}>{t('whiteboard.panel.noMatch')}</EmptyState>
      ) : (
        <div ref={listRef} className="whiteboard-rows" onKeyDown={onListKeyDown}>
          <List flush label={t('whiteboard.panel.title')}>
            {shown.map((b) => (
              <BoardRow
                key={b.id}
                board={b}
                now={now}
                where={b.workspaces.map(wsLabel)}
                readOnly={readOnly}
                renaming={renaming === b.id}
                onOpen={m ? () => void openExistingWhiteboard(m, b.id) : undefined}
                onRename={() => setRenaming(b.id)}
                onRenamed={(refocus) => {
                  setRenaming(undefined);
                  // Enter or Escape gives the row the keyboard back; a click elsewhere keeps it there.
                  if (refocus)
                    requestAnimationFrame(() =>
                      listRef.current?.querySelector<HTMLElement>(`[data-board-id="${CSS.escape(b.id)}"] ${ROW}`)?.focus(),
                    );
                }}
              />
            ))}
          </List>
        </div>
      )}
    </div>
  );
}

function BoardRow({
  board,
  now,
  where,
  readOnly,
  renaming,
  onOpen,
  onRename,
  onRenamed,
}: {
  board: WhiteboardSummary;
  now: number;
  /** The workspaces it belongs to, as the user reads them. */
  where: string[];
  readOnly: boolean;
  renaming: boolean;
  /** Undefined without a machine to open it on. */
  onOpen?: () => void;
  onRename(): void;
  onRenamed(refocus: boolean): void;
}) {
  const title = board.title || t('whiteboard.untitled');
  const when = relativeTime(board.updatedAt / 1000, now, locale);
  const place = where.length === 0 ? t('whiteboard.workspacesNone') : where.length === 1 ? where[0] : `${where[0]} +${where.length - 1}`;
  return (
    <ListRow
      data-board-id={board.id}
      hoverActions
      icon={<PenTool />}
      title={title}
      meta={[when, place].join(' · ')}
      editor={renaming ? <RenameField board={board} onDone={onRenamed} /> : undefined}
      onOpen={onOpen ?? (() => {})}
      openProps={{
        'data-whiteboard-row': '',
        disabled: !onOpen,
        title: [title, ...where].join(' · '),
        onKeyDown: (e) => {
          if (e.key === 'F2' && !readOnly) {
            e.preventDefault();
            onRename();
          }
        },
      }}
      actions={
        !readOnly && !renaming ? (
          <>
            <button
              type="button"
              className="icon sm"
              aria-label={t('whiteboard.panel.renameNamed', { title })}
              title={t('whiteboard.panel.rename')}
              onClick={onRename}
            >
              <Pencil />
            </button>
            <button
              type="button"
              className="icon sm danger"
              aria-label={t('whiteboard.panel.deleteNamed', { title })}
              title={t('whiteboard.deleteBoard')}
              onClick={() => void deleteWhiteboard(board.id, board.title)}
            >
              <Trash2 />
            </button>
          </>
        ) : undefined
      }
    />
  );
}

/** The row's title being edited: Enter or leaving it renames, Escape keeps the title. */
function RenameField({ board, onDone }: { board: WhiteboardSummary; onDone(refocus: boolean): void }) {
  const [value, setValue] = useState(board.title);
  const done = useRef(false);
  const finish = async (commit: boolean, refocus: boolean) => {
    if (done.current) return;
    done.current = true;
    const next = normalizeTitle(value);
    if (commit && next !== board.title) await renameWhiteboard(board.id, next);
    onDone(refocus);
  };
  return (
    <input
      className="whiteboard-row-rename"
      autoFocus
      value={value}
      maxLength={WHITEBOARD_MAX_TITLE_CHARS}
      placeholder={t('whiteboard.untitled')}
      aria-label={t('whiteboard.renamePlaceholder')}
      onFocus={(e) => e.currentTarget.select()}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          void finish(true, true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          void finish(false, true);
        }
      }}
      onBlur={() => void finish(true, false)}
    />
  );
}
