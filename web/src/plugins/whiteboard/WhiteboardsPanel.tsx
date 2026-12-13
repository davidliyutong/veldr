// The right sidebar's Whiteboards panel: every board of the hub, the latest
// changed first (or by title, as the empty space's menu sorts them), with
// when and the workspaces it belongs to; a filter by title and, as this
// browser keeps it, all of them or the boards of the workspace it follows
// (the header's third row: the pane's, or the shown one for the sidebar's
// panel, state/panelScope.ts). A click opens the board in a tab of that
// machine (its tab there if it has one); New ("+") makes one bound to that
// workspace. Each can be renamed in place (the pencil, F2 or its menu),
// which leaves its version and scene alone, duplicated, or deleted; several
// are selected (the header's Select, or ⌘/Ctrl- and Shift-clicks) and
// deleted after one question. The list follows the hub's broadcasts
// (state.ts applyWhiteboardMessage).
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { ArrowDownAZ, Check, Clock, CopyPlus, ExternalLink, Pencil, PenTool, Plus, SearchX, Trash2 } from 'lucide-react';
import type { MenuEntry } from '../../contextMenu';
import { canOperateResource, useAccess } from '../../access';
import { storage } from '../../brand';
import { commandItem, commandsFor } from '../../commands/commandItem';
import { relativeTime } from '../../conversation/format';
import { locale, t } from '../../i18n';
import type { ObjectRef } from '../../objects';
import { usePanelScope } from '../../state/panelScope';
import { useStore } from '../../state/store';
import { useTerms } from '../../state/terms';
import {
  EmptyState,
  IconButton,
  InlineRename,
  List,
  RowContent,
  Segmented,
  Tooltip,
  renameClick,
  usePanelHeader,
  usePersistentState,
  useSelectionMode,
  type CollectionTargets,
  type SelectionStore,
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
import { WHITEBOARD_PANEL, WHITEBOARD_PLUGIN } from './view';
import './whiteboard.css';

/** Where this browser keeps whether the panel shows the shown workspace's
 * boards only ('1') or all of them. */
export const PANEL_HERE_ONLY_KEY = 'whiteboard.panel.hereOnly';

/** Which boards the panel lists: a fixed pair (a segmented control). */
type Scope = 'all' | 'here';

/** How the panel orders the boards. */
type Sort = 'modified' | 'title';

const boardKey = (b: WhiteboardSummary) => b.id;
const titleOf = (b: WhiteboardSummary) => b.title || t('whiteboard.untitled');

function readScope(): Scope {
  return storage.get(PANEL_HERE_ONLY_KEY) === '1' ? 'here' : 'all';
}

/** Whether the user may only look at the boards. */
function useReadOnly(): boolean {
  const viewOnly = useStore((s) => s.viewOnly);
  const caps = useAccess((s) => s.capabilities);
  return viewOnly || (caps !== null && !canOperateResource(caps, 'plugin', WHITEBOARD_PLUGIN));
}

/** The menu items of the commands that act on these objects, after a line. */
function objectCommands(refs: readonly ObjectRef[]): MenuEntry[] {
  const ids = refs.length ? commandsFor(refs) : [];
  return ids.length ? ['sep', ...ids.map((id) => commandItem(id, refs))] : [];
}

export function WhiteboardsPanel() {
  const follows = usePanelScope(WHITEBOARD_PANEL);
  const m = follows.m;
  const machines = useStore((s) => s.machines);
  const readOnly = useReadOnly();
  const termMachines = useTerms((s) => s.machines);
  const boardsMap = useWhiteboards((s) => s.boards);
  const order = useWhiteboards((s) => s.order);
  const loaded = useWhiteboards((s) => s.loaded);
  const [error, setError] = useState<string>();
  // The filter's text and the order, kept in this browser as the scope is.
  const [query, setQuery] = usePersistentState('whiteboard.panel.filter', '');
  const [sort, setSort] = usePersistentState<Sort>('whiteboard.panel.sort', 'modified');
  const [scope, setScopeState] = useState<Scope>(readScope);
  const [renaming, setRenaming] = useState<string>();
  const [selection, setSelection] = useState<SelectionStore['value']>({ selection: [] });
  const mode = useSelectionMode();

  const load = useCallback(() => {
    setError(undefined);
    loadWhiteboards().catch((e: unknown) => setError(whiteboardErrorText(e)));
  }, []);
  useEffect(load, [load]);

  const workspace = follows.ws ?? '';

  /** A binding as the user reads it: the workspace's name, after its machine's when not the panel's. */
  const wsLabel = (ref: WorkspaceRef): string => {
    const ws = termMachines[ref.machine]?.layout?.workspaces.find((w) => w.id === ref.workspace);
    const name = ws?.name || ws?.cwd || ref.workspace;
    return ref.machine === m ? name : `${machines[ref.machine]?.label || ref.machine} / ${name}`;
  };

  const boards = useMemo(() => order.map((id) => boardsMap[id]).filter((b): b is WhiteboardSummary => !!b), [order, boardsMap]);
  const needle = query.trim().toLocaleLowerCase();
  const hereOnly = scope === 'here' && !!m && !!workspace;
  const shown = useMemo(() => {
    const list = boards.filter(
      (b) => (!hereOnly || isBoundToWorkspace(b.workspaces, m!, workspace)) && (!needle || titleOf(b).toLocaleLowerCase().includes(needle)),
    );
    return sort === 'title' ? list.sort((a, b) => titleOf(a).localeCompare(titleOf(b), locale)) : list;
  }, [boards, hereOnly, m, workspace, needle, sort]);

  const setScope = (next: Scope) => {
    setScopeState(next);
    storage.set(PANEL_HERE_ONLY_KEY, next === 'here' ? '1' : '0');
  };
  const canNew = !readOnly && !!m;
  const newBoard = () => {
    if (m) void openNewWhiteboard(m, workspace || undefined);
  };
  const select = (id: string) => setSelection({ selection: [id], cursor: id, anchor: id });

  /** The empty space's menu: a new board, and the order. */
  const blankMenu = (): MenuEntry[] => {
    const by = (value: Sort, label: string, icon: ReactNode): MenuEntry => ({
      label,
      icon: sort === value ? <Check /> : icon,
      run: () => setSort(value),
    });
    return [
      ...(readOnly
        ? []
        : [
            {
              label: t('whiteboard.newBoard'),
              icon: <Plus />,
              disabled: !m,
              disabledReason: m ? undefined : { text: t('whiteboard.panel.noMachine') },
              run: newBoard,
            },
            'sep' as const,
          ]),
      {
        label: t('whiteboard.panel.sort'),
        submenu: [
          by('modified', t('whiteboard.panel.sortModified'), <Clock />),
          by('title', t('whiteboard.panel.sortTitle'), <ArrowDownAZ />),
        ],
      },
    ];
  };

  /** A row's menu, on the boards selected when it is one of them. */
  const rowMenu = ({ items, refs }: CollectionTargets<WhiteboardSummary>): MenuEntry[] => {
    if (items.length > 1)
      return readOnly
        ? objectCommands(refs)
        : [
            {
              label: t('whiteboard.deleteN', { n: items.length }),
              icon: <Trash2 />,
              danger: true,
              run: () => void deleteWhiteboards(items),
            },
            ...objectCommands(refs),
          ];
    const b = items[0]!;
    const out: MenuEntry[] = [];
    if (m) out.push({ label: t('whiteboard.panel.open'), icon: <ExternalLink />, run: () => void openExistingWhiteboard(m, b.id) });
    if (!readOnly)
      out.push(
        { label: t('whiteboard.panel.rename'), icon: <Pencil />, hint: 'F2', run: () => setRenaming(b.id) },
        // The copy is selected, beside its board.
        {
          label: t('whiteboard.panel.duplicate'),
          icon: <CopyPlus />,
          run: () => void duplicateWhiteboard(b.id).then((id) => id && select(id)),
        },
        'sep',
        { label: t('whiteboard.deleteBoard'), icon: <Trash2 />, danger: true, run: () => void deleteWhiteboard(b.id, b.title) },
      );
    return [...out, ...objectCommands(refs)];
  };

  usePanelHeader({
    onNew: readOnly ? undefined : newBoard,
    newLabel: t('whiteboard.newBoard'),
    newDisabledReason: canNew ? undefined : { text: t('whiteboard.panel.noMachine') },
    selection: readOnly ? undefined : mode,
    menu: blankMenu,
    scope: (
      <Segmented<Scope>
        size="sm"
        aria-label={t('whiteboard.panel.scope')}
        data-whiteboard-scope=""
        options={[
          { value: 'all', label: t('whiteboard.panel.all') },
          { value: 'here', label: t('whiteboard.panel.here') },
        ]}
        value={scope}
        disabled={!workspace}
        onChange={setScope}
      />
    ),
    filter: { value: query, onChange: setQuery, label: t('whiteboard.panel.filter') },
  });

  const now = Date.now();
  return (
    <div className="whiteboard-panel">
      <List<WhiteboardSummary>
        label={t('whiteboard.panel.title')}
        items={loaded && !error ? shown : []}
        getKey={boardKey}
        textValue={titleOf}
        refOf={(b) => ({ kind: 'whiteboard', m: '', id: b.id })}
        onAction={(_key, b) => {
          if (m) void openExistingWhiteboard(m, b.id);
        }}
        multiple={!readOnly}
        selection={{ value: selection, set: setSelection }}
        selectionMode={readOnly ? undefined : mode}
        batchActions={({ items }) =>
          readOnly ? null : (
            <button type="button" className="sm danger" onClick={() => void deleteWhiteboards(items)}>
              <Trash2 />
              <span>{t('whiteboard.deleteN', { n: items.length })}</span>
            </button>
          )
        }
        onRename={readOnly ? undefined : (key) => setRenaming(key)}
        onDelete={readOnly ? undefined : ({ items }) => void deleteWhiteboards(items)}
        rowMenu={rowMenu}
        blankMenu={blankMenu}
        loading={!loaded && !error}
        error={error}
        onRetry={load}
        empty={
          boards.length === 0 ? (
            <EmptyState
              icon={<PenTool />}
              action={canNew ? { label: t('whiteboard.newBoard'), onPress: newBoard, 'data-action': 'new-board' } : undefined}
            >
              {t('whiteboard.boardsEmpty')}
            </EmptyState>
          ) : (
            <EmptyState icon={<SearchX />}>{t('whiteboard.panel.noMatch')}</EmptyState>
          )
        }
        renderRow={(b) => (
          <BoardRow
            board={b}
            now={now}
            where={b.workspaces.map(wsLabel)}
            readOnly={readOnly}
            renaming={renaming === b.id}
            onRename={() => setRenaming(b.id)}
            onRenamed={() => setRenaming(undefined)}
          />
        )}
        rowActions={(b, state) =>
          readOnly || state.selecting || renaming === b.id ? null : (
            <span className="whiteboard-row-actions">
              <IconButton
                icon={Pencil}
                label={t('whiteboard.panel.renameNamed', { title: titleOf(b) })}
                tabIndex={-1}
                onPress={() => setRenaming(b.id)}
              />
              <IconButton
                icon={Trash2}
                danger
                label={t('whiteboard.panel.deleteNamed', { title: titleOf(b) })}
                tabIndex={-1}
                onPress={() => void deleteWhiteboard(b.id, b.title)}
              />
            </span>
          )
        }
      />
    </div>
  );
}

function BoardRow({
  board,
  now,
  where,
  readOnly,
  renaming,
  onRename,
  onRenamed,
}: {
  board: WhiteboardSummary;
  now: number;
  /** The workspaces it belongs to, as the user reads them. */
  where: string[];
  readOnly: boolean;
  renaming: boolean;
  onRename(): void;
  onRenamed(): void;
}) {
  const title = titleOf(board);
  const when = relativeTime(board.updatedAt / 1000, now, locale);
  const place = where.length === 0 ? t('whiteboard.workspacesNone') : where.length === 1 ? where[0] : `${where[0]} +${where.length - 1}`;
  if (renaming)
    return (
      <span className="whiteboard-row" data-board-id={board.id}>
        <InlineRename
          value={board.title}
          className="whiteboard-row-rename"
          maxLength={WHITEBOARD_MAX_TITLE_CHARS}
          placeholder={t('whiteboard.untitled')}
          label={t('whiteboard.renamePlaceholder')}
          // An emptied title is the untitled board's again.
          // The list gives its row the keyboard back once the field goes.
          onDone={(v) => {
            const next = v === undefined ? undefined : normalizeTitle(v);
            const saved = next !== undefined && next !== board.title ? renameWhiteboard(board.id, next) : Promise.resolve();
            void Promise.resolve(saved).then(onRenamed);
          }}
        />
      </span>
    );
  return (
    <span className="whiteboard-row" data-board-id={board.id}>
      <RowContent
        icon={<PenTool />}
        title={
          <Tooltip content={[title, ...where].join(' · ')}>
            <span>{title}</span>
          </Tooltip>
        }
        meta={[when, place].join(' · ')}
        // The title's text renames; the click before it has shown the board.
        onTitleDoubleClick={(e) => {
          if (readOnly || !renameClick(e)) return;
          e.stopPropagation();
          onRename();
        }}
      />
    </span>
  );
}
