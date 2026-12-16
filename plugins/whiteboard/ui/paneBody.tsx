import { boardDraft, whiteboardCopyUri, setBoardDraft } from './draft';
// @state board-editor | Caller, board and pane | identity change, remote version or replacement | reconcile the retained scene against the current version | retain pending edits until saved or discarded | Whiteboard working copy
// @state-input working-copies | Remounts reacquire the pending scene
// @state-input whiteboards | Remote scene changes require a reload or conflict resolution
// @state-input write-context | A changed caller retires outstanding discard confirmations
// @state-input terminal-layout | A replay must still target the same board in the same pane
// Whiteboard tab pane ({view: {id, plugin: 'whiteboard', kind: 'board', boardId}}):
// embeds Excalidraw with local bundled fonts, debounced autosave with optimistic
// concurrency version checks, conflict resolution (reload / overwrite), theme
// synchronization. Without a board (boardId "") it shows the landing
// (Landing.tsx). Cmd/Ctrl+S saves now.
//
// What acts on the board is in the pane's header (usePaneHeader): its save
// state beside the title, then the boards to show in this pane instead
// (saving the pending edit before another board loads), New, Save Now, the
// workspaces it is bound to (where the header names a pane's source) and
// Delete. Its title is renamed in the header (Header.tsx) by the title's
// own route, which leaves the version alone: the pane's scene saves carry
// no title, so they never undo a rename and a rename never makes this
// pane's save a conflict.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ExternalLink, FolderKanban, PenTool, Plus, Save, Trash2 } from 'lucide-react';
import { loadScene, makeDetachedWhiteboardSaver, saveScene, reconcileScene, UnconfirmedSave } from './save';
import { useThemeKind } from '@host/appearance';
import { t } from '@host/i18n';
import { workingCopies, type WorkingCopy } from '@host/documents';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import * as L from '@host/layout';
import { askUnsaved } from '@host/unsaved';
import type { PaneViewProps } from '@host/contributions';
import { saveHandlers } from '@host/saveKey';
import {
  Dropdown,
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBar,
  PaneHeaderActions,
  type ActionBarItem,
  type DropdownItem,
  type NoticeAction,
} from '@workspace/ui';
import {
  whiteboardApi,
  WhiteboardChange,
  WhiteboardCode,
  WhiteboardError,
  whiteboardErrorText,
  type WhiteboardRecord,
  type WhiteboardSummary,
  type WorkspaceRef,
} from './api';
import { ExcalidrawCanvas, type ExcalidrawCanvasHandle } from './ExcalidrawCanvas';
import { useAccess } from '@host/access';
import { captureWrite } from '@host/writeContext';
import { onReconnect } from '@host/reconnect';
import { canEditBoards, captureBoardWrite } from './access';
import { WhiteboardLanding } from './Landing';
import {
  AUTOSAVE_DEBOUNCE_MS,
  EMPTY_WHITEBOARD_DATA,
  fingerprintStoredScene,
  persistentAppState,
  savePayloadBytes,
  sceneWatcher,
  serializeScene,
  WHITEBOARD_MAX_PAYLOAD_BYTES,
  type WhiteboardData,
} from './scene';
import {
  boardTitleOf,
  bindBoard,
  createWhiteboard,
  deleteWhiteboard,
  isBoundToWorkspace,
  loadWhiteboards,
  noteBoardDeleted,
  noteBoardOpened,
  boardSummaryWriter,
  openNewWhiteboard,
  useWhiteboards,
} from './state';
import { boardIdOf, whiteboardViewFields } from './view';
import './whiteboard.css';

type SaveState =
  | { kind: 'loading' }
  | { kind: 'saved' }
  | { kind: 'dirty' }
  | { kind: 'saving' }
  | { kind: 'conflict'; serverVersion: number; updatedAt?: number }
  | { kind: 'unconfirmed' }
  | { kind: 'too_large' }
  | { kind: 'error'; message: string };

// The save states without data, one object each: setting the one the pane is
// in renders nothing. Excalidraw's onChange, called on each update of the
// editor (a pointer move, a selection), sets SAVED or DIRTY.
const LOADING: SaveState = { kind: 'loading' };
const SAVED: SaveState = { kind: 'saved' };
const DIRTY: SaveState = { kind: 'dirty' };
const SAVING: SaveState = { kind: 'saving' };
const TOO_LARGE: SaveState = { kind: 'too_large' };

type LoadState =
  | { kind: 'empty' }
  | { kind: 'loading' }
  | { kind: 'ready'; record: WhiteboardRecord; generation: number }
  | { kind: 'not_found' }
  | { kind: 'error'; message: string };

interface WorkspaceOption {
  machine: string;
  machineLabel: string;
  workspace: string;
  workspaceLabel: string;
  current: boolean;
}

export interface WhiteboardPaneExtraProps {
  /** Override autosave debounce window in ms (tests). */
  debounceMs?: number;
}

const summaryOf = ({ data: _data, ...summary }: WhiteboardRecord): WhiteboardSummary => summary;

/** A workspace binding as one value of the workspaces' dropdown. */
const bindingKey = (w: WorkspaceRef) => `${w.machine}\u0000${w.workspace}`;
const bindingOf = (key: string): WorkspaceRef => {
  const at = key.indexOf('\u0000');
  return { machine: key.slice(0, at), workspace: key.slice(at + 1) };
};

/** How long the header's actions stay before folding into its "⋯": the
 * boards and the workspaces (what the pane shows and where it belongs)
 * last, Delete first. */
const PRIORITY = { save: 50, workspaces: 40, boards: 30, create: 20, remove: 0 } as const;

export function WhiteboardPane(props: PaneViewProps & WhiteboardPaneExtraProps) {
  const user = useAccess((s) => s.user);
  useEffect(() => {
    void loadWhiteboards().catch(() => {});
  }, [user]);

  // One editor owns one board. A layout switch must never pair the
  // next board's summary with the previous canvas or its save refs.
  return <BoardEditor key={JSON.stringify([user, boardIdOf(props.view)])} {...props} user={user} />;
}

function BoardEditor({
  m,
  pane,
  view,
  focused,
  debounceMs = AUTOSAVE_DEBOUNCE_MS,
  user,
}: PaneViewProps & WhiteboardPaneExtraProps & { user: string | null }) {
  const boardId = boardIdOf(view);
  const theme = useThemeKind();

  const machines = useStore((s) => s.machines);
  const termMachines = useTerms((s) => s.machines);
  const boardsMap = useWhiteboards((s) => s.boards);
  const boardOrder = useWhiteboards((s) => s.order);
  const boardsLoaded = useWhiteboards((s) => s.loaded);
  const boardsLoading = useWhiteboards((s) => s.loading);
  const boardsError = useWhiteboards((s) => s.listError);
  const lastChange = useWhiteboards((s) => (boardId ? s.lastChange[boardId] : undefined));
  // The title the unsaved guard names (renamed in the header).
  const title = useWhiteboards((s) => (boardId ? s.boards[boardId]?.title : undefined));

  const currentWorkspaceId = useMemo(() => {
    const layout = termMachines[m]?.layout;
    if (!layout) return '';
    const loc = L.locate(layout, pane);
    if (loc) return layout.workspaces[loc.workspace]?.id ?? '';
    return L.selectedWorkspace(layout)?.id ?? '';
  }, [termMachines, m, pane]);

  const workspaceOptions = useMemo<WorkspaceOption[]>(() => {
    const out: WorkspaceOption[] = [];
    for (const [mid, mt] of Object.entries(termMachines)) {
      const mLabel = machines[mid]?.label || mid;
      const workspaces = mt.layout?.workspaces ?? [];
      for (const ws of workspaces) {
        out.push({
          machine: mid,
          machineLabel: mLabel,
          workspace: ws.id,
          workspaceLabel: ws.name || ws.cwd || ws.id,
          current: mid === m && ws.id === currentWorkspaceId,
        });
      }
    }
    if (currentWorkspaceId && !out.some((o) => o.machine === m && o.workspace === currentWorkspaceId)) {
      out.push({
        machine: m,
        machineLabel: machines[m]?.label || m,
        workspace: currentWorkspaceId,
        workspaceLabel: currentWorkspaceId,
        current: true,
      });
    }
    return out;
  }, [termMachines, machines, m, currentWorkspaceId]);

  const [loadState, setLoadState] = useState<LoadState>(() => (boardId ? { kind: 'loading' } : { kind: 'empty' }));
  const [saveState, setSaveState] = useState<SaveState>(LOADING);
  const [version, setVersion] = useState(1);
  const summary = boardId ? boardsMap[boardId] : undefined;
  const pending = useWhiteboards((s) => (boardId ? s.bindingWrites[boardId] : undefined));
  const bindings = pending && pending.bindingsVersion === summary?.bindingsVersion ? pending.next : (summary?.workspaces ?? []);
  const [reloadTick, setReloadTick] = useState(0);

  // Mutable refs for debounced autosave, version tracking, and in-flight queueing.
  const versionRef = useRef(1);
  const latestFingerprintRef = useRef(fingerprintStoredScene(EMPTY_WHITEBOARD_DATA));
  const savedFingerprintRef = useRef(fingerprintStoredScene(EMPTY_WHITEBOARD_DATA));
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The save in flight, resolving true once saved. */
  const savingRef = useRef<Promise<boolean> | null>(null);
  const queuedRef = useRef(false);
  const reconnectedDuringSave = useRef(false);
  const conflictRef = useRef(false);
  const latestRemoteRevRef = useRef(0);
  const mountedRef = useRef(true);
  const apiRef = useRef<ExcalidrawCanvasHandle | null>(null);
  const generationRef = useRef(0);
  /** Counts the board loads: a save started under an earlier one leaves the refs alone. */
  const loadRef = useRef(0);
  /** Set while the pane settles its edit to show another board. */
  const switchingRef = useRef(false);
  const copyRef = useRef<WorkingCopy | undefined>(undefined);
  const titleRef = useRef(title);
  titleRef.current = title;
  const tooLargeRef = useRef(false);
  const discardedRef = useRef(false);
  const performSaveRef = useRef<(overrideBaseVersion?: number) => Promise<boolean>>(() => Promise.resolve(false));
  /** Whether the editor's scene changed since its last onChange (most of its updates change nothing saved). */
  const [watcher] = useState(sceneWatcher);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  }, []);

  // Acquire the resource-level WorkingCopy for this board so unsaved edits
  // outlive pane unmount (tab switch / eviction) and flush immediately in background.
  useEffect(() => {
    discardedRef.current = false;
    if (!boardId) {
      copyRef.current = undefined;
      return;
    }
    const uri = whiteboardCopyUri(boardId, user);
    const { copy, release } = workingCopies.acquire(
      {
        uri,

        m,
        path: boardId,
        name: titleRef.current || boardTitleOf(boardId),
      },
      pane,
      () => performSaveRef.current(),
    );
    copyRef.current = copy;
    const unsub = copy.subscribe(() => {
      if (!mountedRef.current || copyRef.current !== copy) return;
      const st = boardDraft(copy);
      if (st?.unconfirmed) {
        clearTimer();
        setSaveState({ kind: 'unconfirmed' });
      } else if (!copy.dirty && st && st.savedFingerprint === latestFingerprintRef.current) {
        versionRef.current = st.version;
        savedFingerprintRef.current = st.savedFingerprint;
        conflictRef.current = false;
        setVersion(st.version);
        setSaveState(SAVED);
      } else if (copy.dirty && st?.conflict && !conflictRef.current) {
        conflictRef.current = true;
        setSaveState({ kind: 'conflict', serverVersion: st.conflict.serverVersion, updatedAt: st.conflict.updatedAt });
      }
    });
    return () => {
      unsub();
      clearTimer();
      if (copyRef.current === copy) copyRef.current = undefined;
      const keep = !discardedRef.current && copy.dirty && !!boardDraft(copy);
      if (keep) {
        const shouldFlush = canEditBoards(user) && !conflictRef.current && !tooLargeRef.current && !boardDraft(copy)?.unconfirmed;
        release({
          keepIfDirty: true,
          detachedSave: makeDetachedWhiteboardSaver(copy, boardId, user),
          flushSave: shouldFlush ? () => copy.save() : undefined,
        });
      } else {
        release({ keepIfDirty: false });
      }
    };
  }, [m, pane, boardId, clearTimer]);

  // Keep the WorkingCopy name synced with board renames.
  useEffect(() => {
    if (copyRef.current && title) copyRef.current.setName(title);
  }, [title]);

  const scheduleSave = useCallback(() => {
    if (!boardId || conflictRef.current || boardDraft(copyRef.current)?.unconfirmed) return;
    if (savePayloadBytes(versionRef.current, latestFingerprintRef.current) > WHITEBOARD_MAX_PAYLOAD_BYTES) {
      clearTimer();
      tooLargeRef.current = true;
      setSaveState(TOO_LARGE);
      return;
    }
    tooLargeRef.current = false;
    setSaveState(DIRTY);
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      void performSaveRef.current();
    }, debounceMs);
  }, [boardId, debounceMs, clearTimer]);

  const markConflict = useCallback(
    (serverVersion: number, updatedAt?: number) => {
      latestRemoteRevRef.current = Math.max(latestRemoteRevRef.current, serverVersion);
      queuedRef.current = false;
      conflictRef.current = true;
      clearTimer();
      const conflict = {
        serverVersion: latestRemoteRevRef.current,
        updatedAt: serverVersion === latestRemoteRevRef.current ? updatedAt : undefined,
      };
      setSaveState({ kind: 'conflict', ...conflict });
      const draft = boardDraft(copyRef.current);
      if (draft?.conflict && draft.conflict.serverVersion === conflict.serverVersion && draft.conflict.updatedAt === conflict.updatedAt)
        return;
      setBoardDraft(
        copyRef.current,
        {
          fingerprint: latestFingerprintRef.current,
          savedFingerprint: savedFingerprintRef.current,
          version: versionRef.current,
          conflict,
        },
        true,
        titleRef.current || boardTitleOf(boardId),
      );
    },
    [boardId, clearTimer],
  );

  // Load the active board whenever boardId or reloadTick changes.
  useEffect(() => {
    mountedRef.current = true;
    clearTimer();
    watcher.reset();
    loadRef.current += 1;
    savingRef.current = null;
    queuedRef.current = false;
    conflictRef.current = false;
    tooLargeRef.current = false;
    latestRemoteRevRef.current = 0;
    if (!boardId) {
      setLoadState({ kind: 'empty' });
      setSaveState(SAVED);
      return;
    }
    const ac = new AbortController();
    const publish = boardSummaryWriter();
    setLoadState({ kind: 'loading' });
    setSaveState(LOADING);
    loadScene(copyRef.current, boardId, ac.signal)
      .then((rec) => {
        if (ac.signal.aborted || !mountedRef.current) return;
        const copy = copyRef.current;
        if (copy && boardDraft(copy)?.unconfirmed) reconcileScene(copy, boardId, rec);
        const pending = copy?.dirty ? boardDraft(copy) : undefined;
        if (pending && (pending.unconfirmed || pending.conflict || pending.fingerprint !== pending.savedFingerprint)) {
          const pendingData = JSON.parse(pending.fingerprint) as WhiteboardData;
          versionRef.current = pending.version;
          latestFingerprintRef.current = pending.fingerprint;
          savedFingerprintRef.current = pending.savedFingerprint;
          generationRef.current += 1;
          setVersion(pending.version);
          setLoadState({ kind: 'ready', record: { ...rec, data: pendingData }, generation: generationRef.current });
          if (pending.unconfirmed) setSaveState({ kind: 'unconfirmed' });
          else if (pending.conflict || rec.version > pending.version) {
            if (pending.conflict && pending.conflict.serverVersion >= rec.version) {
              markConflict(pending.conflict.serverVersion, pending.conflict.updatedAt);
            } else markConflict(rec.version, rec.updatedAt);
          } else {
            setSaveState(DIRTY);
            if (pending.resumeAutosave && rec.version === pending.version) scheduleSave();
          }
          publish(summaryOf(rec));
          noteBoardOpened(rec.id);
          return;
        }
        const fp = fingerprintStoredScene(rec.data);
        versionRef.current = rec.version;
        latestFingerprintRef.current = fp;
        savedFingerprintRef.current = fp;
        generationRef.current += 1;
        setVersion(rec.version);
        setLoadState({ kind: 'ready', record: rec, generation: generationRef.current });
        setSaveState(SAVED);
        setBoardDraft(copy, undefined, false, rec.title || t('whiteboard.untitled'));
        publish(summaryOf(rec));
        noteBoardOpened(rec.id);
      })
      .catch((e) => {
        if (ac.signal.aborted || !mountedRef.current) return;
        if (e instanceof WhiteboardError && e.code === WhiteboardCode.NotFound) {
          noteBoardDeleted(boardId);
          setLoadState({ kind: 'not_found' });
          setSaveState({ kind: 'error', message: whiteboardErrorText(e) });
          return;
        }
        const msg = whiteboardErrorText(e);
        setLoadState({ kind: 'error', message: msg });
        setSaveState({ kind: 'error', message: msg });
      });
    return () => {
      ac.abort();
      clearTimer();
    };
  }, [boardId, reloadTick, clearTimer, watcher, scheduleSave, markConflict]);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  const isDirty = useCallback(
    () => !!boardDraft(copyRef.current)?.unconfirmed || latestFingerprintRef.current !== savedFingerprintRef.current,
    [],
  );

  const performSave = useCallback(
    (overrideBaseVersion?: number): Promise<boolean> => {
      if (loadState.kind !== 'ready' || loadState.record.id !== boardId || !canEditBoards(user)) return Promise.resolve(false);
      if (savingRef.current) {
        queuedRef.current = true;
        return Promise.resolve(false);
      }
      const copy = copyRef.current;
      if (!copy || copy.disposed) return Promise.resolve(false);
      if (boardDraft(copy)?.unconfirmed) {
        return reloadLatestRef.current().then(() => !copy.disposed && !copy.dirty);
      }
      if (conflictRef.current && overrideBaseVersion === undefined) return Promise.resolve(false);
      const baseVersion = overrideBaseVersion ?? versionRef.current;
      const nextFp = latestFingerprintRef.current;
      if (overrideBaseVersion === undefined && nextFp === savedFingerprintRef.current) {
        setSaveState(SAVED);
        return Promise.resolve(true);
      }
      // A scene over the limit is not sent.
      if (savePayloadBytes(baseVersion, nextFp) > WHITEBOARD_MAX_PAYLOAD_BYTES) {
        conflictRef.current = false;
        tooLargeRef.current = true;
        setSaveState(TOO_LARGE);
        return Promise.resolve(false);
      }

      queuedRef.current = false;
      conflictRef.current = false;
      tooLargeRef.current = false;
      setSaveState(SAVING);
      const load = loadRef.current;
      const publish = boardSummaryWriter();
      reconnectedDuringSave.current = false;
      const current = captureBoardWrite(user);
      const running = save(copy);
      savingRef.current = running;
      return running;

      async function save(submittedCopy: WorkingCopy): Promise<boolean> {
        let failure: unknown;
        let saved: WhiteboardSummary | undefined;
        try {
          saved = await saveScene(submittedCopy, boardId, baseVersion, nextFp, current);
        } catch (e) {
          failure = e;
        }
        if (saved) publish(saved);
        // The pane has loaded a board since (another, or this one again): the refs are that load's.
        if (loadRef.current !== load) return failure === undefined;
        savingRef.current = null;
        if (!mountedRef.current) return failure === undefined;
        if (saved) onSaved(saved);
        if (failure !== undefined) return onFailed(failure);
        return onSettled();
      }

      function onSaved(saved: WhiteboardSummary): void {
        versionRef.current = saved.version;
        savedFingerprintRef.current = nextFp;
        setVersion(saved.version);
      }

      /** Everything asked was saved: saves again what changed meanwhile, or
       * pulls in a remote version that arrived while our save was in flight. */
      function onSettled(): boolean {
        if (latestRemoteRevRef.current > versionRef.current) {
          if (queuedRef.current || isDirty()) {
            markConflict(latestRemoteRevRef.current);
            return true;
          }
          void reloadLatestRef.current();
          return true;
        }
        if (queuedRef.current || isDirty()) {
          queuedRef.current = false;
          scheduleSave();
        } else {
          setSaveState(SAVED);
        }
        return true;
      }

      function onFailed(e: unknown): boolean {
        if (e instanceof UnconfirmedSave) {
          clearTimer();
          queuedRef.current = false;
          setSaveState({ kind: 'unconfirmed' });
          if (reconnectedDuringSave.current) void reloadLatestRef.current();
          return false;
        }
        if (e instanceof WhiteboardError && e.code === WhiteboardCode.VersionConflict) {
          markConflict(e.currentVersion ?? baseVersion + 1, e.updatedAt);
          return false;
        }
        if (e instanceof WhiteboardError && e.code === WhiteboardCode.PayloadTooLarge) {
          clearTimer();
          queuedRef.current = false;
          tooLargeRef.current = true;
          setSaveState(TOO_LARGE);
          return false;
        }
        setSaveState({ kind: 'error', message: whiteboardErrorText(e) });
        return false;
      }
    },
    [boardId, loadState, scheduleSave, clearTimer, isDirty, user, markConflict],
  );
  performSaveRef.current = performSave;

  /** Saves the pending edit now (Cmd/Ctrl+S, the Save button). */
  const saveNow = useCallback(() => {
    clearTimer();
    return performSave();
  }, [clearTimer, performSave]);

  // Cmd/Ctrl+S in the pane (the canvas takes its own: ExcalidrawCanvas's onSave).
  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;
  const [rootKeys] = useState(() => saveHandlers(() => saveNowRef.current()));

  // A binding or rename can follow a scene update before React renders.
  // Each carries the scene version, as does the authorized list.
  const remoteVersion = Math.max(lastChange?.version ?? 0, summary?.version ?? 0);
  const removed = lastChange?.kind === WhiteboardChange.Deleted;
  useEffect(() => {
    if (!boardId || loadState.kind !== 'ready') return;
    if (removed) {
      clearTimer();
      discardedRef.current = true;
      setBoardDraft(copyRef.current, undefined, false);
      setLoadState({ kind: 'not_found' });
      return;
    }
    if (remoteVersion > versionRef.current) {
      latestRemoteRevRef.current = Math.max(latestRemoteRevRef.current, remoteVersion);
      if (savingRef.current) return;
      if (boardDraft(copyRef.current)?.unconfirmed) {
        void reloadLatestRef.current();
      } else if (isDirty()) {
        markConflict(remoteVersion, summary?.version === remoteVersion ? summary.updatedAt : lastChange?.updatedAt);
      } else {
        // Clean local pane: update scene in place without unmounting canvas.
        void reloadLatestRef.current();
      }
    }
  }, [boardId, remoteVersion, removed, loadState.kind, clearTimer, isDirty, markConflict]);

  // A freshly restored canvas can differ from the bytes on the hub.
  // Compare edits and undo against the live baseline, while receipt
  // verification continues to use the immutable submitted bytes.
  const handleSceneRestored = useCallback(
    (elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) => {
      watcher.changed(elements, appState, files);
      const copy = copyRef.current;
      if (!copy || copy.disposed || copy.dirty || savingRef.current || conflictRef.current) return;
      const { fingerprint } = serializeScene(elements, appState, files);
      latestFingerprintRef.current = savedFingerprintRef.current = fingerprint;
    },
    [watcher],
  );

  const handleSceneChange = useCallback(
    (elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) => {
      if (!canEditBoards(user) || !watcher.changed(elements, appState, files)) return;
      const { fingerprint } = serializeScene(elements, appState, files);
      latestFingerprintRef.current = fingerprint;
      const unconfirmed = boardDraft(copyRef.current)?.unconfirmed;
      if (fingerprint === savedFingerprintRef.current && !unconfirmed && !savingRef.current && !conflictRef.current) {
        clearTimer();
        tooLargeRef.current = false;
        setSaveState(SAVED);
        setBoardDraft(copyRef.current, undefined, false);
        return;
      }
      if (boardId) {
        const prevConflict = boardDraft(copyRef.current)?.conflict;
        setBoardDraft(
          copyRef.current,
          {
            fingerprint,
            savedFingerprint: savedFingerprintRef.current,
            version: versionRef.current,
            unconfirmed,
            conflict: conflictRef.current ? prevConflict : undefined,
          },
          true,
          titleRef.current || boardTitleOf(boardId),
        );
      }
      scheduleSave();
    },
    [boardId, clearTimer, scheduleSave, watcher, user],
  );

  const refreshRef = useRef<AbortController | undefined>(undefined);
  useEffect(
    () => () => {
      refreshRef.current?.abort();
      refreshRef.current = undefined;
    },
    [boardId, user, reloadTick],
  );
  const handleReloadLatest = useCallback(
    async (discard = false) => {
      if (!boardId) return;
      refreshRef.current?.abort();
      const refresh = new AbortController();
      refreshRef.current = refresh;
      const load = loadRef.current;
      const before = latestFingerprintRef.current;
      const owner = copyRef.current;
      const submitted = boardDraft(owner)?.unconfirmed;
      const publish = boardSummaryWriter();
      const current = () => mountedRef.current && loadRef.current === load && refreshRef.current === refresh && !discardedRef.current;
      try {
        const fresh = await whiteboardApi.get(boardId, refresh.signal);
        if (!current() || fresh.version < Math.max(versionRef.current, latestRemoteRevRef.current)) return;
        // A read started before an ambiguous write cannot resolve it.
        if (owner !== copyRef.current || submitted !== boardDraft(owner)?.unconfirmed) return;
        if (!discard && submitted && owner) {
          if (savingRef.current) return;
          reconcileScene(owner, boardId, fresh);
          const state = boardDraft(owner);
          if (!state || state.unconfirmed) return;
          publish(summaryOf(fresh));
          versionRef.current = state.version;
          savedFingerprintRef.current = state.savedFingerprint;
          setVersion(state.version);
          if (state.conflict) markConflict(state.conflict.serverVersion, state.conflict.updatedAt);
          else {
            setSaveState(owner.dirty ? DIRTY : SAVED);
            if (owner.dirty && state.resumeAutosave) scheduleSave();
          }
          return;
        }
        // A reconnect or a remote save can start this read while the canvas is
        // clean. Even an explicit reload applies only to the edit it confirmed.
        if (savingRef.current || latestFingerprintRef.current !== before || (!discard && isDirty())) {
          if (!savingRef.current && isDirty() && fresh.version > versionRef.current) markConflict(fresh.version, fresh.updatedAt);
          return;
        }
        clearTimer();
        conflictRef.current = false;
        tooLargeRef.current = false;
        const fp = fingerprintStoredScene(fresh.data);
        versionRef.current = fresh.version;
        latestFingerprintRef.current = fp;
        savedFingerprintRef.current = fp;
        setVersion(fresh.version);
        setSaveState(SAVED);
        setBoardDraft(copyRef.current, undefined, false, fresh.title || t('whiteboard.untitled'));
        publish(summaryOf(fresh));
        if (apiRef.current) {
          watcher.reset();
          apiRef.current.updateScene({
            elements: fresh.data.elements ?? [],
            appState: persistentAppState(fresh.data),
          });
          const fileList = Object.values(fresh.data.files ?? {});
          if (fileList.length > 0) apiRef.current.addFiles(fileList);
        } else {
          generationRef.current += 1;
          setLoadState({ kind: 'ready', record: fresh, generation: generationRef.current });
        }
      } catch (e) {
        if (!current() || latestFingerprintRef.current !== before || savingRef.current || (!discard && isDirty())) return;
        setSaveState({ kind: 'error', message: whiteboardErrorText(e) });
      } finally {
        if (refreshRef.current === refresh) refreshRef.current = undefined;
      }
    },
    [boardId, clearTimer, watcher, isDirty, markConflict, scheduleSave],
  );

  const reloadLatestRef = useRef(handleReloadLatest);
  reloadLatestRef.current = handleReloadLatest;

  // Resync active board after a /ws reconnect in case an update broadcast was missed while offline.
  const [reconnect, setReconnect] = useState(0);
  const handledReconnect = useRef(0);
  useEffect(() => onReconnect(() => setReconnect((n) => n + 1)), []);
  useEffect(() => {
    if (!boardId || reconnect === handledReconnect.current) return;
    handledReconnect.current = reconnect;
    if (loadState.kind === 'not_found') return;
    if (loadState.kind !== 'ready') {
      setReloadTick((n) => n + 1);
      return;
    }
    if (savingRef.current) {
      reconnectedDuringSave.current = true;
      return;
    }
    void reloadLatestRef.current();
  }, [boardId, loadState.kind, reconnect]);

  const handleOverwriteConflict = useCallback(() => {
    if (saveState.kind !== 'conflict') return;
    conflictRef.current = false;
    void performSave(saveState.serverVersion);
  }, [saveState, performSave]);

  /** Before the pane shows another board, whose load cancels the debounced
   * autosave and replaces the edit: saves this board's unsaved edit now
   * (after the save in flight). One that cannot be saved (a conflict, too
   * large, a failed save) is asked about as closing the pane would be; false
   * keeps this board. */
  const settleEdits = useCallback(async (): Promise<boolean> => {
    if (!boardId || loadState.kind !== 'ready') return true;
    for (;;) {
      clearTimer();
      if (savingRef.current) {
        await savingRef.current;
        continue;
      }
      if (!mountedRef.current) return false;
      if (conflictRef.current || !isDirty() || !(await performSave())) break;
    }
    if (!conflictRef.current && !isDirty()) return true;
    const confirmed = latestFingerprintRef.current;
    const owner = copyRef.current;
    const writable = captureWrite();
    const current = () => writable() && mountedRef.current && copyRef.current === owner && latestFingerprintRef.current === confirmed;
    const ok = await askUnsaved([{ name: boardTitleOf(boardId), save: async () => current() && (await performSave()) && !isDirty() }]);
    if (!current()) return false;
    if (ok && (conflictRef.current || isDirty())) {
      discardedRef.current = true;
      setBoardDraft(copyRef.current, undefined, false);
    }
    return ok;
  }, [boardId, loadState.kind, clearTimer, isDirty, performSave]);

  /** Shows the board `next` names in this pane once this board's edit is settled. */
  const showBoard = useCallback(
    async (next: () => string | undefined | Promise<string | undefined>) => {
      if (switchingRef.current) return;
      switchingRef.current = true;
      const writable = captureWrite();
      const owner = copyRef.current;
      const current = () => writable() && mountedRef.current && copyRef.current === owner;
      try {
        if (!current() || !(await settleEdits()) || !current()) return;
        const before = latestFingerprintRef.current;
        const id = await next();
        if (id === undefined || !current() || before !== latestFingerprintRef.current) return;
        // A layout retry may find an entirely different board under this key.
        terms.mutate(m, (l) => {
          const leaf = L.findLeaf(l, pane);
          if (
            !leaf ||
            !L.isPluginLeaf(leaf) ||
            leaf.view.plugin !== view.plugin ||
            leaf.view.kind !== view.kind ||
            boardIdOf(leaf.view) !== boardId
          )
            return l;
          return L.setViewFields(l, pane, whiteboardViewFields(id));
        });
      } finally {
        switchingRef.current = false;
      }
    },
    [m, pane, settleEdits, boardId, view.plugin, view.kind],
  );

  const handleSwitchBoard = useCallback(
    (nextBoardId: string) => {
      if (nextBoardId !== boardId) void showBoard(() => nextBoardId);
    },
    [boardId, showBoard],
  );

  const handleCreateHere = useCallback(async () => {
    await showBoard(() => createWhiteboard(m, currentWorkspaceId || undefined));
  }, [m, currentWorkspaceId, showBoard]);

  const handleDeleteBoard = useCallback(async () => {
    if (!boardId) return;
    const owner = copyRef.current;
    if (!(await deleteWhiteboard(boardId, useWhiteboards.getState().boards[boardId]?.title ?? ''))) return;
    if (!mountedRef.current || owner !== copyRef.current) return;
    clearTimer();
    discardedRef.current = true;
    setBoardDraft(copyRef.current, undefined, false);
    setLoadState({ kind: 'not_found' });
  }, [boardId, clearTimer]);

  const allBoards = useMemo<WhiteboardSummary[]>(() => {
    return boardOrder.map((id) => boardsMap[id]).filter((b): b is WhiteboardSummary => !!b);
  }, [boardOrder, boardsMap]);

  // The boards to show here instead: this workspace's first.
  const boardItems = useMemo<DropdownItem[]>(() => {
    const here = (b: WhiteboardSummary) => !!currentWorkspaceId && isBoundToWorkspace(b.workspaces, m, currentWorkspaceId);
    const item = (b: WhiteboardSummary, group: string): DropdownItem => ({
      value: b.id,
      label: b.title || t('whiteboard.untitled'),
      description: `v${b.version}`,
      icon: <PenTool />,
      group,
    });
    return [
      ...allBoards.filter(here).map((b) => item(b, t('whiteboard.boardsHere'))),
      ...allBoards.filter((b) => !here(b)).map((b) => item(b, t('whiteboard.boardsOther'))),
    ];
  }, [allBoards, m, currentWorkspaceId]);

  // Every workspace, by machine, and those it is bound to on machines not
  // shown here (offline, not loaded), so they can still be unbound.
  const workspaceItems = useMemo<DropdownItem[]>(() => {
    const shown: DropdownItem[] = workspaceOptions.map((o) => ({
      value: bindingKey(o),
      label: o.workspaceLabel,
      description: o.current ? t('whiteboard.workspacesCurrent') : undefined,
      group: o.machineLabel,
    }));
    const others: DropdownItem[] = bindings
      .filter((b) => !workspaceOptions.some((o) => o.machine === b.machine && o.workspace === b.workspace))
      .map((b) => ({ value: bindingKey(b), label: b.workspace, group: machines[b.machine]?.label || b.machine }));
    return [...shown, ...others];
  }, [workspaceOptions, bindings, machines]);

  const bindingsLabel =
    bindings.length === 0
      ? t('whiteboard.workspacesNone')
      : bindings.length === 1
        ? t('whiteboard.workspacesOne')
        : t('whiteboard.workspacesCount', { count: bindings.length });

  const statusText = (() => {
    if (loadState.kind === 'loading' || saveState.kind === 'loading') return t('whiteboard.status.loading');
    switch (saveState.kind) {
      case 'saved':
        return t('whiteboard.status.saved', { version });
      case 'saving':
        return t('whiteboard.status.saving');
      case 'unconfirmed':
        return t('whiteboard.status.unconfirmed');
      case 'dirty':
        return t('whiteboard.status.dirty');
      case 'conflict':
        return t('whiteboard.status.conflict');
      case 'too_large':
        return t('whiteboard.status.tooLarge');
      case 'error':
        return t('whiteboard.status.error');
    }
  })();

  const ready = loadState.kind === 'ready';
  const failedSave =
    saveState.kind === 'unconfirmed' || saveState.kind === 'conflict' || saveState.kind === 'too_large' || saveState.kind === 'error';
  // Beside the title: whether what is drawn is saved, and as which version.
  const status = ready && (
    <span className="whiteboard-status" data-save-state={saveState.kind}>
      {saveState.kind === 'saved' && <Check aria-hidden />}
      {failedSave && <AlertTriangle aria-hidden />}
      <span>{statusText}</span>
    </span>
  );

  // The landing has its own list and its own New.
  const actions: ActionBarItem[] = [];
  if (loadState.kind !== 'empty') {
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
            onChange={handleSwitchBoard}
          />
        </span>
      ),
    });
    actions.push({
      id: 'whiteboard.new',
      label: t('whiteboard.newBoard'),
      icon: Plus,
      priority: PRIORITY.create,
      menu: () => [
        {
          label: t('whiteboard.newBoard'),
          icon: <Plus />,
          run: () => void handleCreateHere(),
        },
        {
          label: t('whiteboard.newBoardInTab'),
          icon: <ExternalLink />,
          run: () => void openNewWhiteboard(m, currentWorkspaceId || undefined),
        },
      ],
    });
  }
  if (ready && (saveState.kind === 'dirty' || saveState.kind === 'error'))
    actions.push({
      id: 'whiteboard.save',
      kind: 'text',
      label: t('whiteboard.saveNow'),
      icon: Save,
      priority: PRIORITY.save,
      onPress: () => void saveNow(),
    });
  if (ready)
    actions.push({
      id: 'whiteboard.workspaces',
      kind: 'custom',
      label: t('whiteboard.workspaces'),
      priority: PRIORITY.workspaces,
      render: () => (
        <Dropdown
          multiple
          aria-label={t('whiteboard.workspacesTitle')}
          label={t('whiteboard.workspacesTitle')}
          className="whiteboard-picker"
          items={workspaceItems}
          value={bindings.map(bindingKey)}
          keepOrder
          display={{ label: bindingsLabel, icon: <FolderKanban /> }}
          emptyText={t('whiteboard.workspacesEmpty')}
          disabledReason={pending || !summary ? 'running' : undefined}
          onChange={(keys) => {
            if (summary && !pending) void bindBoard(summary, keys.map(bindingOf), user);
          }}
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

  const conflictActions: NoticeAction[] = [
    {
      label: t('whiteboard.conflict.reload'),
      primary: true,
      onPress: () => void handleReloadLatest(true),
    },
    {
      label: t('whiteboard.conflict.overwrite'),
      onPress: handleOverwriteConflict,
    },
  ];

  return (
    <div className="whiteboard-pane" data-board-id={boardId} onKeyDown={rootKeys.root}>
      <PaneHeaderActions config={{ status, actions }} label={t('whiteboard.toolbar')} />

      {/* Optimistic concurrency conflict notice */}
      {saveState.kind === 'conflict' && (
        <NoticeBar
          tone="warning"
          data-whiteboard-conflict=""
          text={t('whiteboard.conflict.banner', { serverVersion: saveState.serverVersion, baseVersion: version })}
          actions={conflictActions}
        />
      )}

      {/* 16 MiB payload limit notice */}
      {saveState.kind === 'too_large' && (
        <NoticeBar tone="danger" data-whiteboard-too-large="" text={t('whiteboard.error.payload_too_large')} />
      )}

      {saveState.kind === 'unconfirmed' && ready && (
        <NoticeBar
          tone="warning"
          data-whiteboard-unconfirmed=""
          text={t('whiteboard.unconfirmed')}
          actions={[{ label: t('whiteboard.checkSave'), primary: true, onPress: () => void handleReloadLatest() }]}
        />
      )}

      {/* Generic save error notice */}
      {saveState.kind === 'error' && ready && (
        <NoticeBar
          tone="danger"
          data-whiteboard-error=""
          text={saveState.message}
          actions={[
            {
              label: t('whiteboard.retry'),
              primary: true,
              onPress: () => void performSave(),
            },
          ]}
        />
      )}

      {/* Canvas or empty/error placeholder */}
      <div className="whiteboard-canvas">
        {ready ? (
          <ExcalidrawCanvas
            key={loadState.generation}
            boardKey={`${loadState.record.id}:${loadState.generation}`}
            initialData={loadState.record.data}
            theme={theme}
            onSceneRestored={handleSceneRestored}
            onSceneChange={handleSceneChange}
            onSave={saveNow}
            onApiReady={(api) => {
              apiRef.current = api;
            }}
          />
        ) : loadState.kind === 'loading' ? (
          <div className="whiteboard-empty">
            <LoadingState>{t('whiteboard.status.loading')}</LoadingState>
          </div>
        ) : loadState.kind === 'not_found' ? (
          <div className="whiteboard-empty" data-whiteboard-not-found>
            <EmptyState
              icon={<PenTool />}
              title={t('whiteboard.notFoundTitle')}
              action={{
                label: t('whiteboard.newBoard'),
                onPress: () => void handleCreateHere(),
              }}
            >
              {t('whiteboard.notFoundHint')}
            </EmptyState>
          </div>
        ) : loadState.kind === 'error' ? (
          <div className="whiteboard-empty">
            <ErrorState onRetry={() => setReloadTick((n) => n + 1)}>
              <div className="whiteboard-empty-title">{t('whiteboard.status.error')}</div>
              <div>{loadState.message}</div>
            </ErrorState>
          </div>
        ) : (
          <WhiteboardLanding
            m={m}
            workspace={currentWorkspaceId}
            focused={focused}
            onOpen={(id) => void showBoard(() => id)}
            onCreate={handleCreateHere}
          />
        )}
      </div>
    </div>
  );
}
