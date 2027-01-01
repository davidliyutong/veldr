// @state whiteboard-pane-bind | Empty whiteboard landing pane initial binding | access or hub change | keep in-flight board creation binding its landing pane across tab switches | dedupe per pane and discard stale bindings on authority loss | Whiteboard layout binding
// @state-input write-context | Window access changes retire pending landing-pane bindings
import { useWindow } from '@workspace/ui/window';
// Whiteboard tab pane ({view: {id, plugin: 'whiteboard', kind: 'board', boardId}}):
// a view of the window's connection to the board's live session on the hub
// (board.ts), shared by every pane of the window that shows the board. Each
// pane owns its Excalidraw canvas and its chrome; the board is the hub's.
// Without a board (boardId "") it shows the landing (Landing.tsx).
//
// What acts on the board is in the pane's header (PaneHeaderActions): who
// draws when another device does, with Draw Here, then the boards list
// (opens another board in a tab, reusing an existing tab for it), New
// (opens a new board in a new tab), the workspaces it is bound to, and
// Delete. Once bound to a boardId, a pane stays on that board until closed;
// only an empty landing pane binds a board in place (bindWhiteboardPane).
// Its title is renamed in the header (Header.tsx).
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { CloudOff, FolderKanban, PenTool, Plus, Trash2 } from 'lucide-react';
import { useAccess } from '@host/access';
import { useThemeKind } from '@host/appearance';
import type { PaneViewProps } from '@host/contributions';
import { request, answer } from '@host/http';
import { t } from '@host/i18n';
import * as L from '@host/layout';
import { saveHandlers } from '@host/saveKey';
import { terms, useTerms } from '@host/terminals';
import { useStore } from '@host/windowState';
import { captureWrite } from '@host/writeContext';
import { workOwner } from '@host/workOwner';
import type { PairedDevicesSnapshot } from '@workspace/hub-contract/remote';
import {
  Dropdown,
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBar,
  PaneHeaderActions,
  type ActionBarItem,
  type DropdownItem,
} from '@workspace/ui';
import type { WhiteboardSummary, WorkspaceRef } from './api';
import { acquireBoard, type BoardSnapshot, type BoardViewHandle, type CanvasHandle, type DrawerView } from './board';
import { ExcalidrawCanvas } from './ExcalidrawCanvas';
import { WhiteboardLanding } from './Landing';
import type { WhiteboardData } from './scene';
import {
  bindBoard,
  createWhiteboard,
  deleteWhiteboard,
  isBoundToWorkspace,
  loadWhiteboards,
  openExistingWhiteboard,
  openNewWhiteboard,
  useWhiteboards,
} from './state';
import { bindWhiteboardPane, boardIdOf } from './view';
import './whiteboard.css';

interface WorkspaceOption {
  machine: string;
  machineLabel: string;
  workspace: string;
  workspaceLabel: string;
  current: boolean;
}

/** A workspace binding as one value of the workspaces' dropdown. */
const bindingKey = (w: WorkspaceRef) => `${w.machine}\u0000${w.workspace}`;
const bindingOf = (key: string): WorkspaceRef => {
  const at = key.indexOf('\u0000');
  return { machine: key.slice(0, at), workspace: key.slice(at + 1) };
};

/** How long the header's actions stay before folding into its "⋯": Draw
 * Here longest, the boards and the workspaces (what the pane shows and where
 * it belongs) next, Delete first. */
const PRIORITY = {
  drawHere: 60,
  workspaces: 40,
  boards: 30,
  create: 20,
  remove: 0,
} as const;

const EMPTY_SNAPSHOT: BoardSnapshot = Object.freeze<BoardSnapshot>({ status: { kind: 'loading' } });
const NOOP_UNSUB = () => {};
const EMPTY_ITEMS: readonly DropdownItem[] = [];
const whiteboardBindWork = workOwner<string, void, string>({ maxSettled: 0 });

type TermMachines = ReturnType<typeof useTerms.getState>['machines'];
type StoreMachines = ReturnType<typeof useStore.getState>['machines'];

/** Builds dropdown items for every workspace across machines, plus any
 * bindings on offline/unloaded machines so they can still be unbound. */
function buildWorkspaceItems(
  termMachines: TermMachines,
  machines: StoreMachines,
  m: string,
  currentWorkspaceId: string,
  bindings: readonly WorkspaceRef[],
): DropdownItem[] {
  const options: WorkspaceOption[] = [];
  for (const [mid, mt] of Object.entries(termMachines)) {
    const mLabel = machines[mid]?.label || mid;
    const workspaces = mt.layout?.workspaces ?? [];
    for (const ws of workspaces) {
      options.push({
        machine: mid,
        machineLabel: mLabel,
        workspace: ws.id,
        workspaceLabel: ws.name || ws.cwd || ws.id,
        current: mid === m && ws.id === currentWorkspaceId,
      });
    }
  }
  if (currentWorkspaceId && !options.some((o) => o.machine === m && o.workspace === currentWorkspaceId)) {
    options.push({
      machine: m,
      machineLabel: machines[m]?.label || m,
      workspace: currentWorkspaceId,
      workspaceLabel: currentWorkspaceId,
      current: true,
    });
  }
  const shown: DropdownItem[] = options.map((o) => ({
    value: bindingKey(o),
    label: o.workspaceLabel,
    description: o.current ? t('whiteboard.workspacesCurrent') : undefined,
    group: o.machineLabel,
  }));
  const others: DropdownItem[] = bindings
    .filter((b) => !options.some((o) => o.machine === b.machine && o.workspace === b.workspace))
    .map((b) => ({
      value: bindingKey(b),
      label: b.workspace,
      group: machines[b.machine]?.label || b.machine,
    }));
  return [...shown, ...others];
}

/** Lazily populates workspace dropdown options only when the user opens the
 * picker, avoiding subscribing BoardPaneView to the entire machines maps. */
const WorkspacePicker = memo(function WorkspacePicker({
  m,
  currentWorkspaceId,
  bindings,
  bindingsLabel,
  summary,
  pending,
  user,
}: {
  m: string;
  currentWorkspaceId: string;
  bindings: readonly WorkspaceRef[];
  bindingsLabel: string;
  summary: WhiteboardSummary | undefined;
  pending: boolean;
  user: string | null;
}) {
  const [snapshot, setSnapshot] = useState<{ termMachines: TermMachines; machines: StoreMachines }>();
  const capture = useCallback(() => {
    setSnapshot({
      termMachines: useTerms.getState().machines,
      machines: useStore.getState().machines,
    });
  }, []);
  const items = useMemo<readonly DropdownItem[]>(() => {
    if (!snapshot) return EMPTY_ITEMS;
    return buildWorkspaceItems(snapshot.termMachines, snapshot.machines, m, currentWorkspaceId, bindings);
  }, [snapshot, m, currentWorkspaceId, bindings]);
  const value = useMemo(() => bindings.map(bindingKey), [bindings]);
  const display = useMemo(() => ({ label: bindingsLabel, icon: <FolderKanban /> }), [bindingsLabel]);
  return (
    <span
      className="whiteboard-workspaces"
      onClickCapture={capture}
      onKeyDownCapture={(e) => {
        if (
          e.key === 'ArrowDown' ||
          e.key === 'ArrowUp' ||
          (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && e.key !== ' ')
        ) {
          capture();
        }
      }}
    >
      <Dropdown
        multiple
        aria-label={t('whiteboard.workspacesTitle')}
        label={t('whiteboard.workspacesTitle')}
        className="whiteboard-picker"
        items={items}
        value={value}
        keepOrder
        display={display}
        emptyText={t('whiteboard.workspacesEmpty')}
        disabledReason={pending || !summary ? 'running' : undefined}
        onChange={(keys) => {
          if (summary && !pending) void bindBoard(summary, keys.map(bindingOf), user);
        }}
      />
    </span>
  );
});

/** Whether this window has the focus and is visible. */
function useWindowFocus() {
  const owner = useWindow();
  const subscribe = useCallback(
    (fn: () => void) => {
      owner.addEventListener('focus', fn);
      owner.addEventListener('blur', fn);
      owner.document.addEventListener('visibilitychange', fn);
      return () => {
        owner.removeEventListener('focus', fn);
        owner.removeEventListener('blur', fn);
        owner.document.removeEventListener('visibilitychange', fn);
      };
    },
    [owner],
  );
  return useSyncExternalStore(subscribe, () => owner.document.visibilityState === 'visible' && owner.document.hasFocus());
}

/** The names of the hub's paired devices, read once per window. */
let deviceNames: Promise<Map<string, string>> | undefined;
function readDeviceNames(): Promise<Map<string, string>> {
  deviceNames ??= request('/api/devices', { cache: 'no-store' })
    .then((r) => answer<PairedDevicesSnapshot>(r))
    .then((snap) => new Map(snap.devices.map((d) => [d.id, d.name])))
    .catch(() => {
      deviceNames = undefined;
      return new Map<string, string>();
    });
  return deviceNames;
}

/** Who draws, as the header names it: a paired device's name, the hub's
 * own computer (its desktop app has no pairing), or another device. */
function useDrawerName(drawer: DrawerView): string | undefined {
  const device = drawer.kind === 'elsewhere' ? drawer.device : undefined;
  const [names, setNames] = useState<Map<string, string>>();
  useEffect(() => {
    if (!device) return;
    let live = true;
    void readDeviceNames().then((m) => {
      if (live) setNames(m);
    });
    return () => {
      live = false;
    };
  }, [device]);
  if (drawer.kind !== 'elsewhere') return undefined;
  if (!drawer.device) return t('whiteboard.drawer.hubComputer');
  return names?.get(drawer.device) || t('whiteboard.drawer.otherDevice');
}

export function WhiteboardPane(props: PaneViewProps) {
  const user = useAccess((s) => s.user);
  useEffect(() => {
    void loadWhiteboards().catch(() => {});
  }, [user]);

  // Initial binding from the landing (boardId "" -> non-empty) or an account
  // change mounts a fresh view of the window's connection to the board.
  return <BoardPaneView key={JSON.stringify([user, boardIdOf(props.view)])} {...props} user={user} />;
}

function BoardPaneView({ m, pane, view, focused, shown, user }: PaneViewProps & { user: string | null }) {
  const boardId = boardIdOf(view);
  const theme = useThemeKind();

  const boardsMap = useWhiteboards((s) => s.boards);
  const boardOrder = useWhiteboards((s) => s.order);
  const boardsLoaded = useWhiteboards((s) => s.loaded);
  const boardsLoading = useWhiteboards((s) => s.loading);
  const boardsError = useWhiteboards((s) => s.listError);

  const currentWorkspaceId = useTerms((s) => {
    const layout = s.machines[m]?.layout;
    if (!layout) return '';
    const loc = L.locate(layout, pane);
    if (loc) return layout.workspaces[loc.workspace]?.id ?? '';
    return L.selectedWorkspace(layout)?.id ?? '';
  });

  const summary = boardId ? boardsMap[boardId] : undefined;
  const pending = useWhiteboards((s) => (boardId ? s.bindingWrites[boardId] : undefined));
  const bindings = pending && pending.bindingsVersion === summary?.bindingsVersion ? pending.next : (summary?.workspaces ?? []);

  // This pane's view of the board, for as long as it shows the board.
  const [board, setBoard] = useState<BoardViewHandle | null>(null);
  const boardRef = useRef<BoardViewHandle | null>(null);
  boardRef.current = board;
  useEffect(() => {
    if (!boardId) return;
    const handle = acquireBoard(boardId, user, m, pane);
    setBoard(handle);
    return () => {
      handle.release();
      setBoard((current) => (current === handle ? null : current));
    };
  }, [boardId, user, m, pane]);

  // Moving the focus off the board (another pane, tab, window or app)
  // lets go of drawing (board.ts).
  const inWindowFocus = useWindowFocus();
  const inFocus = focused && shown !== false && inWindowFocus;
  useEffect(() => {
    board?.setFocused(inFocus);
  }, [board, inFocus]);

  const subscribe = useCallback((onStoreChange: () => void) => (board ? board.subscribe(onStoreChange) : NOOP_UNSUB), [board]);
  const getSnapshot = useCallback(() => (board ? board.getSnapshot() : EMPTY_SNAPSHOT), [board]);
  const { status, notice } = useSyncExternalStore(subscribe, getSnapshot);

  // The scene a canvas starts from, taken when it mounts: what changes
  // later reaches it through its handle.
  const [initial, setInitial] = useState<WhiteboardData>();
  useEffect(() => {
    if (!board || status.kind !== 'ready') setInitial(undefined);
    else if (!initial) setInitial(board.scene());
  }, [board, status.kind, initial]);

  // Cmd/Ctrl+S sends what is drawn at once; boards need no saving.
  const flush = useCallback(() => boardRef.current?.flush(), []);
  const [rootKeys] = useState(() => saveHandlers(() => flush()));

  const handleRestored = useCallback((elements: readonly unknown[]) => boardRef.current?.restored(elements), []);
  const handleChange = useCallback(
    (elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) =>
      boardRef.current?.changed(elements, appState, files),
    [],
  );
  const handleApiReady = useCallback((canvas: CanvasHandle | undefined) => boardRef.current?.attach(canvas), []);

  /** Binds a board to this empty landing pane (never switches a bound pane).
   * Survives tab switches / unmounts while creation is in flight so a newly
   * created board still binds its landing pane instead of being orphaned. */
  const bindInitialBoard = useCallback(
    async (next: () => string | undefined | Promise<string | undefined>) => {
      if (boardId) return;
      const writable = captureWrite();
      if (!writable()) return;
      await whiteboardBindWork.run(
        `${m}\0${pane}`,
        async ({ permitted }) => {
          const id = await next();
          if (!id || !permitted()) return;
          terms.mutate(m, (l) => bindWhiteboardPane(l, pane, id));
        },
        { authority: writable, retain: 'none' },
      );
    },
    [m, pane, boardId],
  );

  const handlePickBoard = useCallback(
    (nextBoardId: string) => {
      if (nextBoardId && nextBoardId !== boardId) void openExistingWhiteboard(m, nextBoardId);
    },
    [m, boardId],
  );

  const handleOpenNewBoard = useCallback(() => {
    void openNewWhiteboard(m, currentWorkspaceId || undefined);
  }, [m, currentWorkspaceId]);

  const handleLandingOpen = useCallback(
    (id: string) => {
      void bindInitialBoard(() => id);
    },
    [bindInitialBoard],
  );

  const handleLandingCreate = useCallback(() => {
    return bindInitialBoard(() => createWhiteboard(m, currentWorkspaceId || undefined));
  }, [bindInitialBoard, m, currentWorkspaceId]);

  const handleDeleteBoard = useCallback(async () => {
    if (boardId) await deleteWhiteboard(boardId, useWhiteboards.getState().boards[boardId]?.title ?? '');
  }, [boardId]);

  const allBoards = useMemo<WhiteboardSummary[]>(() => {
    return boardOrder.map((id) => boardsMap[id]).filter((b): b is WhiteboardSummary => !!b);
  }, [boardOrder, boardsMap]);

  // The boards available to open in a tab: this workspace's first.
  const boardItems = useMemo<DropdownItem[]>(() => {
    const here = (b: WhiteboardSummary) => !!currentWorkspaceId && isBoundToWorkspace(b.workspaces, m, currentWorkspaceId);
    const item = (b: WhiteboardSummary, group: string): DropdownItem => ({
      value: b.id,
      label: b.title || t('whiteboard.untitled'),
      icon: <PenTool />,
      group,
    });
    return [
      ...allBoards.filter(here).map((b) => item(b, t('whiteboard.boardsHere'))),
      ...allBoards.filter((b) => !here(b)).map((b) => item(b, t('whiteboard.boardsOther'))),
    ];
  }, [allBoards, m, currentWorkspaceId]);

  const bindingsLabel =
    bindings.length === 0
      ? t('whiteboard.workspacesNone')
      : bindings.length === 1
        ? t('whiteboard.workspacesOne')
        : t('whiteboard.workspacesCount', { count: bindings.length });

  const ready = status.kind === 'ready' && !!initial;
  const drawer: DrawerView = status.kind === 'ready' ? status.drawer : { kind: 'none' };
  const drawerName = useDrawerName(drawer);
  // Beside the title: who draws, when it is not a window of this device.
  const statusText = (() => {
    switch (drawer.kind) {
      case 'elsewhere':
        return t('whiteboard.drawing', { name: drawerName ?? '' });
      case 'taking':
        return t('whiteboard.taking');
      case 'releasing':
        return t('whiteboard.releasing');
      case 'resuming':
        return t('whiteboard.reconnecting');
      case 'unsaved':
        return t('whiteboard.unsaved');
      case 'offline':
        return t('whiteboard.offline');
      case 'none':
        return undefined;
    }
  })();
  const headerStatus = ready && statusText && (
    <span className="whiteboard-status" data-drawer={drawer.kind}>
      {drawer.kind === 'offline' || drawer.kind === 'unsaved' ? <CloudOff aria-hidden /> : <PenTool aria-hidden />}
      <span>{statusText}</span>
    </span>
  );

  // The landing has its own list and its own New.
  const actions: ActionBarItem[] = [];
  if (ready && drawer.kind === 'elsewhere')
    actions.push({
      id: 'whiteboard.drawHere',
      kind: 'text',
      label: t('whiteboard.drawHere'),
      icon: PenTool,
      priority: PRIORITY.drawHere,
      onPress: () => boardRef.current?.take(),
    });
  if (boardId) {
    actions.push({
      id: 'whiteboard.boards',
      kind: 'custom',
      label: t('whiteboard.boards'),
      priority: PRIORITY.boards,
      render: () => (
        // Opening the list reads it again (another client's boards).
        <span className="whiteboard-boards" onClickCapture={() => void loadWhiteboards().catch(() => {})}>
          <Dropdown
            aria-label={t('whiteboard.boards')}
            label={t('whiteboard.boards')}
            className="whiteboard-picker"
            items={boardItems}
            value={boardId}
            keepOrder
            display={{ label: t('whiteboard.boards'), icon: <PenTool /> }}
            emptyText={boardsError ?? (!boardsLoaded || boardsLoading ? t('whiteboard.status.loading') : t('whiteboard.boardsEmpty'))}
            onChange={handlePickBoard}
          />
        </span>
      ),
    });
    actions.push({
      id: 'whiteboard.new',
      label: t('whiteboard.newBoard'),
      icon: Plus,
      priority: PRIORITY.create,
      onPress: handleOpenNewBoard,
    });
  }
  if (ready)
    actions.push({
      id: 'whiteboard.workspaces',
      kind: 'custom',
      label: t('whiteboard.workspaces'),
      priority: PRIORITY.workspaces,
      render: () => (
        <WorkspacePicker
          m={m}
          currentWorkspaceId={currentWorkspaceId}
          bindings={bindings}
          bindingsLabel={bindingsLabel}
          summary={summary}
          pending={!!pending}
          user={user}
        />
      ),
    });
  if (ready)
    actions.push({
      id: 'whiteboard.delete',
      label: t('whiteboard.deleteBoard'),
      icon: Trash2,
      danger: true,
      priority: PRIORITY.remove,
      onPress: () => void handleDeleteBoard(),
    });

  return (
    <div className="whiteboard-pane" data-board-id={boardId} onKeyDown={rootKeys.root}>
      <PaneHeaderActions config={{ status: headerStatus, actions }} label={t('whiteboard.toolbar')} />

      {ready && notice === 'discarded' && (
        <NoticeBar
          tone="warning"
          data-whiteboard-discarded=""
          text={t('whiteboard.discarded')}
          actions={[{ label: t('whiteboard.dismiss'), onPress: () => boardRef.current?.dismissNotice() }]}
        />
      )}
      {ready && notice === 'too_large' && (
        <NoticeBar
          tone="danger"
          data-whiteboard-too-large=""
          text={t('whiteboard.error.payload_too_large')}
          actions={[{ label: t('whiteboard.dismiss'), onPress: () => boardRef.current?.dismissNotice() }]}
        />
      )}

      <div className="whiteboard-canvas">
        {!boardId ? (
          <WhiteboardLanding
            m={m}
            workspace={currentWorkspaceId}
            focused={focused}
            onOpen={handleLandingOpen}
            onCreate={handleLandingCreate}
          />
        ) : status.kind === 'gone' ? (
          <div className="whiteboard-empty" data-whiteboard-not-found>
            <EmptyState
              icon={<PenTool />}
              title={t('whiteboard.notFoundTitle')}
              action={{
                label: t('whiteboard.newBoard'),
                onPress: handleOpenNewBoard,
              }}
            >
              {t('whiteboard.notFoundHint')}
            </EmptyState>
          </div>
        ) : status.kind === 'failed' ? (
          <div className="whiteboard-empty" data-whiteboard-failed>
            <ErrorState onRetry={() => boardRef.current?.retry()}>
              <div className="whiteboard-empty-title">{t('whiteboard.readFailed')}</div>
              <div>{status.message}</div>
            </ErrorState>
          </div>
        ) : status.kind === 'ready' && initial ? (
          <ExcalidrawCanvas
            boardKey={boardId}
            initialData={initial}
            theme={theme}
            viewOnly={!status.editable}
            onSceneRestored={handleRestored}
            onSceneChange={handleChange}
            onSave={flush}
            onApiReady={handleApiReady}
          />
        ) : (
          <div className="whiteboard-empty">
            <LoadingState>{t('whiteboard.status.loading')}</LoadingState>
          </div>
        )}
      </div>
    </div>
  );
}
