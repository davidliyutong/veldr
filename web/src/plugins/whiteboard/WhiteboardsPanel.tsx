// The right sidebar's Whiteboards panel: every board of the hub, the latest
// changed first, with when and the workspaces it belongs to; a filter by
// title and, by a switch this browser keeps, the boards of the shown
// workspace only. A click opens the board in a tab of the shown workspace
// (its tab there if it has one); + in the panel's header (WhiteboardsActions)
// makes a new one bound to that workspace.
// Each can be renamed in place (the pencil, or F2 on its row), which leaves
// its version and scene alone, or deleted. The list follows the hub's
// broadcasts (state.ts applyWhiteboardMessage).
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CopyPlus, ExternalLink, Pencil, PenTool, Plus, SearchX, Trash2 } from 'lucide-react';
import { openMenu, type MenuEntry } from '../../contextMenu';
import { canOperateResource, useAccess } from '../../access';
import { storage } from '../../brand';
import { relativeTime } from '../../conversation/format';
import { locale, t } from '../../i18n';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import * as L from '../../term/layout';
import {
  EmptyState,
  ErrorState,
  InlineRename,
  List,
  ListRow,
  LoadingState,
  SelectionBar,
  Switch,
  renameClick,
  useSelection,
  usePersistentState,
  type RowSelection,
} from '../../ui';
import { normalizeTitle, WHITEBOARD_MAX_TITLE_CHARS, whiteboardErrorText, type WhiteboardSummary, type WorkspaceRef } from './api';
import {
  deleteWhiteboard,
  deleteWhiteboards,
  duplicateWhiteboard,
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
  // The filter's text, kept in this browser as the switch is.
  const [query, setQuery] = usePersistentState('whiteboard.panel.filter', '');
  const [hereOnly, setHereOnly] = useState(readHereOnly);
  const [renaming, setRenaming] = useState<string>();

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

  // Boards selected together (⌘/Ctrl- and Shift-clicks, which open none):
  // the bar, a row's menu and Delete remove them after one question.
  const shownKey = shown.map((b) => b.id).join(' ');
  const ids = useMemo(() => shown.map((b) => b.id), [shownKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const boardsOf = (picked: string[]) => shown.filter((b) => picked.includes(b.id));
  const sel = useSelection({
    ids,
    enabled: !readOnly,
    onDelete: (picked) => void deleteWhiteboards(boardsOf(picked)),
    onRename: (id) => setRenaming(id),
  });
  const listRef = sel.listProps.ref;
  const menuOf = (b: WhiteboardSummary): MenuEntry[] => {
    const picked = sel.menu(b.id);
    if (picked.length > 1)
      return readOnly
        ? []
        : [
            {
              label: t('whiteboard.deleteN', { n: picked.length }),
              icon: <Trash2 />,
              danger: true,
              run: () => void deleteWhiteboards(boardsOf(picked)),
            },
          ];
    const out: MenuEntry[] = [];
    if (m) out.push({ label: t('whiteboard.panel.open'), icon: <ExternalLink />, run: () => void openExistingWhiteboard(m, b.id) });
    if (!readOnly)
      out.push(
        { label: t('whiteboard.panel.rename'), icon: <Pencil />, hint: 'F2', run: () => setRenaming(b.id) },
        // The copy is selected, beside its board.
        {
          label: t('whiteboard.panel.duplicate'),
          icon: <CopyPlus />,
          run: () => void duplicateWhiteboard(b.id).then((id) => id && sel.set({ selection: [id], cursor: id, anchor: id })),
        },
        'sep',
        {
          label: t('whiteboard.deleteBoard'),
          icon: <Trash2 />,
          danger: true,
          run: () => void deleteWhiteboard(b.id, b.title),
        },
      );
    return out;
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
        <div className="whiteboard-rows" {...sel.listProps}>
          {!readOnly && sel.count > 1 && (
            <SelectionBar count={sel.count} onClear={sel.clear}>
              <button type="button" className="sm danger" onClick={() => void deleteWhiteboards(boardsOf(sel.selected))}>
                <Trash2 />
                <span>{t('whiteboard.deleteN', { n: sel.count })}</span>
              </button>
            </SelectionBar>
          )}
          <List flush multiselectable label={t('whiteboard.panel.title')}>
            {shown.map((b) => (
              <BoardRow
                key={b.id}
                board={b}
                now={now}
                where={b.workspaces.map(wsLabel)}
                readOnly={readOnly}
                selection={sel.rowProps(b.id)}
                many={sel.targets(b.id).length > 1}
                onMenu={(e) => openMenu(e, menuOf(b))}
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
  selection,
  many,
  onMenu,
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
  selection: RowSelection;
  /** One of several boards selected: its buttons are the bar's. */
  many: boolean;
  onMenu(e: React.MouseEvent): void;
  renaming: boolean;
  /** Undefined without a machine to open it on. */
  onOpen?: () => void;
  onRename(): void;
  onRenamed(refocus: boolean): void;
}) {
  const title = board.title || t('whiteboard.untitled');
  // How the rename field closed: Enter and Escape give the row the keyboard back.
  const closedBy = useRef<'key' | 'blur'>('blur');
  const when = relativeTime(board.updatedAt / 1000, now, locale);
  const place = where.length === 0 ? t('whiteboard.workspacesNone') : where.length === 1 ? where[0] : `${where[0]} +${where.length - 1}`;
  return (
    <ListRow
      {...selection}
      data-board-id={board.id}
      hoverActions
      onContextMenu={onMenu}
      // The title's text renames; the click before it has shown the board.
      onTitleDoubleClick={(e) => {
        if (readOnly || !renameClick(e)) return;
        e.stopPropagation();
        onRename();
      }}
      icon={<PenTool />}
      title={title}
      meta={[when, place].join(' · ')}
      editor={
        renaming ? (
          <InlineRename
            value={board.title}
            className="whiteboard-row-rename"
            maxLength={WHITEBOARD_MAX_TITLE_CHARS}
            placeholder={t('whiteboard.untitled')}
            label={t('whiteboard.renamePlaceholder')}
            // An emptied title is the untitled board's again.
            onClose={(by) => (closedBy.current = by)}
            onDone={(v) => {
              const next = v === undefined ? undefined : normalizeTitle(v);
              const saved = next !== undefined && next !== board.title ? renameWhiteboard(board.id, next) : Promise.resolve();
              void Promise.resolve(saved).then(() => onRenamed(closedBy.current === 'key'));
            }}
          />
        ) : undefined
      }
      onOpen={onOpen ?? (() => {})}
      openProps={{
        'data-whiteboard-row': '',
        disabled: !onOpen,
        title: [title, ...where].join(' · '),
      }}
      actions={
        !readOnly && !renaming && !many ? (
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
