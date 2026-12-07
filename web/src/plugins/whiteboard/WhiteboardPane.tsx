// Whiteboard tab pane ({view: {id, plugin: 'whiteboard', kind: 'board', boardId}}):
// embeds Excalidraw with local bundled fonts, debounced autosave with optimistic
// concurrency version checks, conflict resolution (reload / overwrite), theme
// synchronization, board switcher (saving the pending edit before another
// board loads), and multi-workspace binding selector. Without a board
// (boardId "") it shows the landing (Landing.tsx). Cmd/Ctrl+S saves now.
//
// The title has a route of its own (PUT …/title), which leaves the version
// alone: a scene save carries no title, so it never undoes a rename made
// elsewhere, and a rename never makes another pane's save a conflict. The
// title the hub keeps comes from loads, this pane's renames and the list
// read again after the hub's `renamed` broadcasts (which carry no title),
// the latest by updatedAt winning; the input follows it unless the user is
// editing the title here.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Check, ChevronDown, FolderKanban, PenTool, Plus, RefreshCw, Save, Trash2 } from 'lucide-react';
import { canOperateResource, useAccess } from '../../access';
import { useThemeKind } from '../../appearance';
import { useDismiss } from '../../components/useDismiss';
import { t } from '../../i18n';
import { setUnsaved } from '../../state/panes';
import { useStore } from '../../state/store';
import { terms, useTerms } from '../../state/terms';
import * as L from '../../term/layout';
import { askUnsaved } from '../../unsaved';
import type { PaneViewProps } from '../api';
import { saveHandlers } from '../saveKey';
import { EmptyState, ErrorState, LoadingState } from '../../ui';
import {
  normalizeTitle,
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
  createWhiteboard,
  deleteWhiteboard,
  isBoundToWorkspace,
  loadWhiteboards,
  noteBoardDeleted,
  noteBoardOpened,
  noteBoardSummary,
  onWhiteboardReconnect,
  openNewWhiteboard,
  useWhiteboards,
} from './state';
import { boardIdOf, WHITEBOARD_PLUGIN, whiteboardViewFields } from './view';
import './whiteboard.css';

type SaveState =
  | { kind: 'loading' }
  | { kind: 'saved' }
  | { kind: 'dirty' }
  | { kind: 'saving' }
  | { kind: 'conflict'; serverVersion: number; updatedAt?: number }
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

export function WhiteboardPane({ m, pane, view, focused, debounceMs = AUTOSAVE_DEBOUNCE_MS }: PaneViewProps & WhiteboardPaneExtraProps) {
  const boardId = boardIdOf(view);
  const theme = useThemeKind();
  const viewOnly = useStore((s) => s.viewOnly);
  const caps = useAccess((s) => s.capabilities);
  const readOnly = viewOnly || (caps !== null && !canOperateResource(caps, 'plugin', WHITEBOARD_PLUGIN));

  const machines = useStore((s) => s.machines);
  const termMachines = useTerms((s) => s.machines);
  const boardsMap = useWhiteboards((s) => s.boards);
  const boardOrder = useWhiteboards((s) => s.order);
  const boardsLoaded = useWhiteboards((s) => s.loaded);
  const boardsLoading = useWhiteboards((s) => s.loading);
  const boardsError = useWhiteboards((s) => s.listError);
  const lastChange = useWhiteboards((s) => (boardId ? s.lastChange[boardId] : undefined));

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
  const [title, setTitle] = useState('');
  const [bindings, setBindings] = useState<WorkspaceRef[]>([]);
  const [reloadTick, setReloadTick] = useState(0);

  // Popover state
  const [boardsOpen, setBoardsOpen] = useState(false);
  const [wsOpen, setWsOpen] = useState(false);
  const boardsBtnRef = useRef<HTMLButtonElement>(null);
  const boardsPopRef = useRef<HTMLDivElement>(null);
  const wsBtnRef = useRef<HTMLButtonElement>(null);
  const wsPopRef = useRef<HTMLDivElement>(null);
  useDismiss(boardsOpen, boardsPopRef, () => setBoardsOpen(false), boardsBtnRef);
  useDismiss(wsOpen, wsPopRef, () => setWsOpen(false), wsBtnRef);

  // Mutable refs for debounced autosave, version tracking, and in-flight queueing.
  const versionRef = useRef(1);
  /** The title input's text. */
  const titleRef = useRef('');
  /** The title the hub keeps, and the updatedAt of what told it. */
  const savedTitleRef = useRef('');
  const titleAtRef = useRef(0);
  const latestDataRef = useRef<WhiteboardData>(EMPTY_WHITEBOARD_DATA);
  const latestFingerprintRef = useRef(fingerprintStoredScene(EMPTY_WHITEBOARD_DATA));
  const savedFingerprintRef = useRef(fingerprintStoredScene(EMPTY_WHITEBOARD_DATA));
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** The save in flight, resolving true once saved. */
  const savingRef = useRef<Promise<boolean> | null>(null);
  const queuedRef = useRef(false);
  const conflictRef = useRef(false);
  const latestRemoteRevRef = useRef(0);
  const mountedRef = useRef(true);
  const apiRef = useRef<ExcalidrawCanvasHandle | null>(null);
  const generationRef = useRef(0);
  /** Counts the board loads: a save started under an earlier one leaves the refs alone. */
  const loadRef = useRef(0);
  /** Set while the pane settles its edit to show another board. */
  const switchingRef = useRef(false);
  /** Whether the editor's scene changed since its last onChange (most of its updates change nothing saved). */
  const [watcher] = useState(sceneWatcher);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  }, []);

  // Load board list once so switcher and titles are populated.
  useEffect(() => {
    void loadWhiteboards().catch(() => {});
  }, []);

  // Load the active board whenever boardId or reloadTick changes.
  useEffect(() => {
    mountedRef.current = true;
    clearTimer();
    watcher.reset();
    loadRef.current += 1;
    savingRef.current = null;
    queuedRef.current = false;
    conflictRef.current = false;
    latestRemoteRevRef.current = 0;
    if (!boardId) {
      setLoadState({ kind: 'empty' });
      setSaveState(SAVED);
      setBindings([]);
      setTitle('');
      return;
    }
    const ac = new AbortController();
    setLoadState({ kind: 'loading' });
    setSaveState(LOADING);
    whiteboardApi
      .get(boardId, ac.signal)
      .then((rec) => {
        if (ac.signal.aborted || !mountedRef.current) return;
        const fp = fingerprintStoredScene(rec.data);
        versionRef.current = rec.version;
        titleRef.current = rec.title;
        savedTitleRef.current = rec.title;
        titleAtRef.current = rec.updatedAt;
        latestDataRef.current = rec.data;
        latestFingerprintRef.current = fp;
        savedFingerprintRef.current = fp;
        generationRef.current += 1;
        setVersion(rec.version);
        setTitle(rec.title);
        setBindings(rec.workspaces);
        setLoadState({ kind: 'ready', record: rec, generation: generationRef.current });
        setSaveState(SAVED);
        noteBoardSummary(summaryOf(rec));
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
  }, [boardId, reloadTick, clearTimer, watcher]);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
      clearTimer();
    };
  }, [clearTimer]);

  /** Whether the input holds another title than the hub's. */
  const titleDirty = useCallback(() => normalizeTitle(titleRef.current) !== savedTitleRef.current, []);

  const isDirty = useCallback(() => {
    return latestFingerprintRef.current !== savedFingerprintRef.current || titleDirty();
  }, [titleDirty]);

  /** Takes a title the hub has (`title` as of `at`): from another client's
   * rename, or from this pane's (`sent`, the title it asked for). An older
   * one than the pane knows is not taken; the input follows the hub's title
   * unless the user edits it here. */
  const takeTitle = useCallback(
    (title: string, at: number, sent?: string) => {
      const editing = sent === undefined ? titleDirty() : normalizeTitle(titleRef.current) !== sent;
      if (at >= titleAtRef.current) {
        titleAtRef.current = at;
        savedTitleRef.current = title;
      }
      if (!editing && normalizeTitle(titleRef.current) !== savedTitleRef.current) {
        titleRef.current = savedTitleRef.current;
        setTitle(savedTitleRef.current);
      }
    },
    [titleDirty],
  );

  const performSave = useCallback(
    (overrideBaseVersion?: number): Promise<boolean> => {
      if (!boardId || readOnly) return Promise.resolve(false);
      if (savingRef.current) {
        queuedRef.current = true;
        return Promise.resolve(false);
      }
      const baseVersion = overrideBaseVersion ?? versionRef.current;
      const nextTitle = normalizeTitle(titleRef.current);
      const nextData = latestDataRef.current;
      const nextFp = latestFingerprintRef.current;
      const renaming = nextTitle !== savedTitleRef.current;
      const saving = overrideBaseVersion !== undefined || nextFp !== savedFingerprintRef.current;
      if (!renaming && !saving) {
        setSaveState(SAVED);
        return Promise.resolve(true);
      }
      // A scene over the limit is not sent; a new title still is.
      const tooLarge = saving && savePayloadBytes(baseVersion, nextData) > WHITEBOARD_MAX_PAYLOAD_BYTES;
      if (tooLarge && !renaming) {
        conflictRef.current = false;
        setSaveState(TOO_LARGE);
        return Promise.resolve(false);
      }

      queuedRef.current = false;
      conflictRef.current = false;
      setSaveState(SAVING);
      const load = loadRef.current;
      const running = save();
      savingRef.current = running;
      return running;

      // The title and the scene are saved apart: one failing leaves the other
      // saved, and the pane shows the scene's failure (a conflict) first.
      async function save(): Promise<boolean> {
        let failure: unknown;
        if (renaming) {
          try {
            const renamed = await whiteboardApi.rename(boardId, nextTitle);
            // The pane has loaded a board since (another, or this one again): the refs are that load's.
            if (loadRef.current !== load) return true;
            if (mountedRef.current) {
              takeTitle(renamed.title, renamed.updatedAt, nextTitle);
              noteBoardSummary(renamed);
            }
          } catch (e) {
            if (loadRef.current !== load) return false;
            failure = e;
          }
        }
        let saved: WhiteboardSummary | undefined;
        if (saving && !tooLarge) {
          try {
            saved = await whiteboardApi.save(boardId, { version: baseVersion, data: nextData });
          } catch (e) {
            failure = e;
          }
          if (loadRef.current !== load) return failure === undefined;
        }
        savingRef.current = null;
        if (!mountedRef.current) return failure === undefined && !tooLarge;
        if (saved) onSaved(saved);
        if (failure !== undefined) return onFailed(failure);
        if (tooLarge) {
          setSaveState(TOO_LARGE);
          return false;
        }
        return onSettled();
      }

      function onSaved(saved: WhiteboardSummary): void {
        versionRef.current = saved.version;
        savedFingerprintRef.current = nextFp;
        setVersion(saved.version);
        setBindings(saved.workspaces);
        noteBoardSummary(saved);
      }

      /** Everything asked was saved: saves again what changed meanwhile, or
       * pulls in a remote version that arrived while our save was in flight. */
      function onSettled(): boolean {
        if (latestRemoteRevRef.current > versionRef.current) {
          if (queuedRef.current || isDirty()) {
            conflictRef.current = true;
            clearTimer();
            queuedRef.current = false;
            setSaveState({ kind: 'conflict', serverVersion: latestRemoteRevRef.current });
            return true;
          }
          void reloadLatestRef.current();
          return true;
        }
        if (queuedRef.current || isDirty()) {
          queuedRef.current = false;
          setSaveState(DIRTY);
          clearTimer();
          timerRef.current = setTimeout(() => {
            timerRef.current = undefined;
            void performSave();
          }, debounceMs);
        } else {
          setSaveState(SAVED);
        }
        return true;
      }

      function onFailed(e: unknown): boolean {
        if (e instanceof WhiteboardError && e.code === WhiteboardCode.VersionConflict) {
          conflictRef.current = true;
          clearTimer();
          queuedRef.current = false;
          setSaveState({
            kind: 'conflict',
            serverVersion: e.currentVersion ?? baseVersion + 1,
            updatedAt: e.updatedAt,
          });
          return false;
        }
        if (e instanceof WhiteboardError && e.code === WhiteboardCode.PayloadTooLarge) {
          clearTimer();
          queuedRef.current = false;
          setSaveState(TOO_LARGE);
          return false;
        }
        setSaveState({ kind: 'error', message: whiteboardErrorText(e) });
        return false;
      }
    },
    [boardId, readOnly, debounceMs, clearTimer, isDirty, takeTitle],
  );

  const scheduleSave = useCallback(() => {
    if (!boardId || readOnly || conflictRef.current) return;
    if (!titleDirty() && savePayloadBytes(versionRef.current, latestDataRef.current) > WHITEBOARD_MAX_PAYLOAD_BYTES) {
      clearTimer();
      setSaveState(TOO_LARGE);
      return;
    }
    setSaveState(DIRTY);
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      void performSave();
    }, debounceMs);
  }, [boardId, readOnly, debounceMs, clearTimer, performSave, titleDirty]);

  /** Saves the pending edit now (Cmd/Ctrl+S, the Save button). */
  const saveNow = useCallback(() => {
    clearTimer();
    return performSave();
  }, [clearTimer, performSave]);

  // Cmd/Ctrl+S in the pane's toolbar (the canvas takes its own: ExcalidrawCanvas's onSave).
  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;
  const [rootKeys] = useState(() => saveHandlers(() => saveNowRef.current()));

  // Register unsaved close guard while there are pending unsaved edits.
  const hasUnsaved = saveState.kind === 'dirty' || saveState.kind === 'saving' || saveState.kind === 'conflict';
  useEffect(() => {
    if (!boardId || readOnly || !hasUnsaved) {
      setUnsaved(m, pane, undefined);
      return;
    }
    setUnsaved(m, pane, {
      name: titleRef.current || t('whiteboard.untitled'),
      save: () => performSave(),
    });
    return () => setUnsaved(m, pane, undefined);
  }, [m, pane, boardId, readOnly, hasUnsaved, performSave]);

  // React to /ws broadcasts for this board from other tabs or clients.
  useEffect(() => {
    if (!boardId || !lastChange || loadState.kind !== 'ready') return;
    if (lastChange.kind === WhiteboardChange.Deleted) {
      clearTimer();
      setLoadState({ kind: 'not_found' });
      return;
    }
    if (lastChange.kind === WhiteboardChange.Bindings) {
      const summary = boardsMap[boardId];
      if (summary) setBindings(summary.workspaces);
      return;
    }
    // A rename leaves the version, the scene and a pending edit alone; its
    // title comes with the list read again.
    if (lastChange.kind === WhiteboardChange.Renamed) {
      const summary = boardsMap[boardId];
      if (summary) takeTitle(summary.title, summary.updatedAt);
      return;
    }
    if (lastChange.kind === WhiteboardChange.Updated && typeof lastChange.version === 'number' && lastChange.version > versionRef.current) {
      latestRemoteRevRef.current = Math.max(latestRemoteRevRef.current, lastChange.version);
      if (savingRef.current) return;
      if (isDirty()) {
        conflictRef.current = true;
        clearTimer();
        setSaveState({ kind: 'conflict', serverVersion: lastChange.version });
      } else {
        // Clean local pane: update scene in place without unmounting canvas.
        void reloadLatestRef.current();
      }
    }
  }, [boardId, lastChange, loadState.kind, boardsMap, clearTimer, isDirty, takeTitle]);

  const handleSceneChange = useCallback(
    (elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) => {
      if (!watcher.changed(elements, appState, files)) return;
      const { data, fingerprint } = serializeScene(elements, appState, files);
      latestDataRef.current = data;
      latestFingerprintRef.current = fingerprint;
      if (fingerprint === savedFingerprintRef.current) {
        if (!titleDirty() && !savingRef.current && !conflictRef.current) {
          clearTimer();
          setSaveState(SAVED);
        }
        return;
      }
      scheduleSave();
    },
    [clearTimer, scheduleSave, watcher, titleDirty],
  );

  const handleTitleChange = (next: string) => {
    setTitle(next);
    titleRef.current = next;
    if (!isDirty() && !savingRef.current && !conflictRef.current) {
      clearTimer();
      setSaveState(SAVED);
      return;
    }
    scheduleSave();
  };

  /** The title input left (or Enter): shows the title as the hub keeps it and saves it now. */
  const commitTitle = () => {
    const n = normalizeTitle(titleRef.current);
    if (n !== titleRef.current) {
      titleRef.current = n;
      setTitle(n);
    }
    if (titleDirty() && !conflictRef.current) {
      clearTimer();
      void performSave();
    }
  };

  const handleReloadLatest = useCallback(async () => {
    if (!boardId) return;
    clearTimer();
    conflictRef.current = false;
    try {
      const fresh = await whiteboardApi.get(boardId);
      if (!mountedRef.current) return;
      const fp = fingerprintStoredScene(fresh.data);
      versionRef.current = fresh.version;
      titleRef.current = fresh.title;
      savedTitleRef.current = fresh.title;
      titleAtRef.current = fresh.updatedAt;
      latestDataRef.current = fresh.data;
      latestFingerprintRef.current = fp;
      savedFingerprintRef.current = fp;
      setVersion(fresh.version);
      setTitle(fresh.title);
      setBindings(fresh.workspaces);
      setSaveState(SAVED);
      noteBoardSummary(summaryOf(fresh));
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
      if (!mountedRef.current) return;
      setSaveState({ kind: 'error', message: whiteboardErrorText(e) });
    }
  }, [boardId, clearTimer, watcher]);

  const reloadLatestRef = useRef(handleReloadLatest);
  reloadLatestRef.current = handleReloadLatest;

  // Resync active board after a /ws reconnect in case an update broadcast was missed while offline.
  useEffect(() => {
    if (!boardId || loadState.kind !== 'ready') return;
    return onWhiteboardReconnect(() => {
      if (!boardId || savingRef.current) return;
      if (!isDirty()) {
        void reloadLatestRef.current();
      } else {
        void whiteboardApi
          .get(boardId)
          .then((fresh) => {
            if (!mountedRef.current || fresh.version <= versionRef.current) return;
            latestRemoteRevRef.current = Math.max(latestRemoteRevRef.current, fresh.version);
            conflictRef.current = true;
            clearTimer();
            setSaveState({ kind: 'conflict', serverVersion: fresh.version, updatedAt: fresh.updatedAt });
          })
          .catch(() => {});
      }
    });
  }, [boardId, loadState.kind, isDirty, clearTimer]);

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
    if (!boardId || readOnly || loadState.kind !== 'ready') return true;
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
    return askUnsaved([{ name: titleRef.current || t('whiteboard.untitled'), save: () => performSave() }]);
  }, [boardId, readOnly, loadState.kind, clearTimer, isDirty, performSave]);

  /** Shows the board `next` names in this pane once this board's edit is settled. */
  const showBoard = useCallback(
    async (next: () => string | undefined | Promise<string | undefined>) => {
      if (switchingRef.current) return;
      switchingRef.current = true;
      try {
        if (!(await settleEdits())) return;
        const id = await next();
        if (id === undefined) return;
        // Layout stores `boardId` ONLY.
        terms.mutate(m, (l) => L.setViewFields(l, pane, whiteboardViewFields(id)));
      } finally {
        switchingRef.current = false;
      }
    },
    [m, pane, settleEdits],
  );

  const handleSwitchBoard = useCallback(
    (nextBoardId: string) => {
      setBoardsOpen(false);
      if (nextBoardId !== boardId) void showBoard(() => nextBoardId);
    },
    [boardId, showBoard],
  );

  const handleCreateHere = useCallback(async () => {
    setBoardsOpen(false);
    if (readOnly) return;
    await showBoard(() => createWhiteboard(m, currentWorkspaceId || undefined));
  }, [m, currentWorkspaceId, readOnly, showBoard]);

  const handleToggleWorkspace = useCallback(
    async (ref: WorkspaceRef) => {
      if (!boardId || readOnly) return;
      const exists = isBoundToWorkspace(bindings, ref.machine, ref.workspace);
      const next = exists ? bindings.filter((w) => !(w.machine === ref.machine && w.workspace === ref.workspace)) : [...bindings, ref];
      setBindings(next);
      try {
        const res = await whiteboardApi.setWorkspaces(boardId, next);
        if (!mountedRef.current) return;
        setBindings(res.workspaces);
        const cur = boardsMap[boardId];
        if (cur) noteBoardSummary({ ...cur, workspaces: res.workspaces, updatedAt: res.updatedAt });
      } catch (e) {
        if (!mountedRef.current) return;
        setBindings(bindings);
        useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
      }
    },
    [boardId, readOnly, bindings, boardsMap],
  );

  const handleDeleteBoard = useCallback(async () => {
    if (!boardId || readOnly) return;
    setBoardsOpen(false);
    if (!(await deleteWhiteboard(boardId, savedTitleRef.current))) return;
    clearTimer();
    setLoadState({ kind: 'not_found' });
  }, [boardId, readOnly, clearTimer]);

  const allBoards = useMemo<WhiteboardSummary[]>(() => {
    return boardOrder.map((id) => boardsMap[id]).filter((b): b is WhiteboardSummary => !!b);
  }, [boardOrder, boardsMap]);

  const workspaceBoards = useMemo(
    () => (currentWorkspaceId ? allBoards.filter((b) => isBoundToWorkspace(b.workspaces, m, currentWorkspaceId)) : []),
    [allBoards, m, currentWorkspaceId],
  );
  const otherBoards = useMemo(
    () => (currentWorkspaceId ? allBoards.filter((b) => !isBoundToWorkspace(b.workspaces, m, currentWorkspaceId)) : allBoards),
    [allBoards, m, currentWorkspaceId],
  );

  const bindingsLabel =
    bindings.length === 0
      ? t('whiteboard.workspacesNone')
      : bindings.length === 1
        ? t('whiteboard.workspacesOne')
        : t('whiteboard.workspacesCount', { count: bindings.length });

  const statusText = (() => {
    if (loadState.kind === 'loading' || saveState.kind === 'loading') return t('whiteboard.status.loading');
    if (readOnly) return t('whiteboard.status.readOnly', { version });
    switch (saveState.kind) {
      case 'saved':
        return t('whiteboard.status.saved', { version });
      case 'saving':
        return t('whiteboard.status.saving');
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

  return (
    <div className="whiteboard-pane" data-board-id={boardId} onKeyDown={rootKeys.root}>
      {/* The landing has its own list and its own New. */}
      {loadState.kind !== 'empty' && (
        <div className="whiteboard-bar">
          {/* Board switcher popover */}
          <div className="whiteboard-popover-wrap">
            <button
              ref={boardsBtnRef}
              type="button"
              className="whiteboard-btn"
              aria-expanded={boardsOpen}
              aria-haspopup="menu"
              onClick={() => {
                setWsOpen(false);
                setBoardsOpen((v) => !v);
                void loadWhiteboards().catch(() => {});
              }}
            >
              <PenTool />
              <span>{t('whiteboard.boards')}</span>
              <ChevronDown />
            </button>
            {boardsOpen && (
              <div ref={boardsPopRef} className="whiteboard-popover" data-float>
                {!readOnly && (
                  <>
                    <button type="button" className="whiteboard-popover-item" onClick={() => void handleCreateHere()}>
                      <Plus />
                      <span className="whiteboard-popover-item-title">{t('whiteboard.newBoard')}</span>
                    </button>
                    <button
                      type="button"
                      className="whiteboard-popover-item"
                      onClick={() => {
                        setBoardsOpen(false);
                        void openNewWhiteboard(m, currentWorkspaceId || undefined);
                      }}
                    >
                      <Plus />
                      <span className="whiteboard-popover-item-title">{t('whiteboard.newBoardInTab')}</span>
                    </button>
                    <div className="whiteboard-popover-sep" />
                  </>
                )}
                {workspaceBoards.length > 0 && (
                  <>
                    <div className="whiteboard-popover-section">{t('whiteboard.boardsHere')}</div>
                    {workspaceBoards.map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        className={`whiteboard-popover-item ${b.id === boardId ? 'is-active' : ''}`}
                        onClick={() => handleSwitchBoard(b.id)}
                      >
                        <span className="whiteboard-popover-item-title">{b.title || t('whiteboard.untitled')}</span>
                        <span className="whiteboard-popover-item-meta">v{b.version}</span>
                      </button>
                    ))}
                  </>
                )}
                {otherBoards.length > 0 && (
                  <>
                    <div className="whiteboard-popover-section">{t('whiteboard.boardsOther')}</div>
                    {otherBoards.map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        className={`whiteboard-popover-item ${b.id === boardId ? 'is-active' : ''}`}
                        onClick={() => handleSwitchBoard(b.id)}
                      >
                        <span className="whiteboard-popover-item-title">{b.title || t('whiteboard.untitled')}</span>
                        <span className="whiteboard-popover-item-meta">v{b.version}</span>
                      </button>
                    ))}
                  </>
                )}
                {allBoards.length === 0 ? (
                  boardsError ? (
                    <div className="whiteboard-popover-error" role="alert">
                      <span>{boardsError}</span>
                      <button type="button" className="whiteboard-btn" onClick={() => void loadWhiteboards().catch(() => {})}>
                        {t('whiteboard.retry')}
                      </button>
                    </div>
                  ) : !boardsLoaded || boardsLoading ? (
                    <div className="whiteboard-popover-hint">{t('whiteboard.status.loading')}</div>
                  ) : (
                    <div className="whiteboard-popover-hint">{t('whiteboard.boardsEmpty')}</div>
                  )
                ) : (
                  boardsError && (
                    <>
                      <div className="whiteboard-popover-sep" />
                      <div className="whiteboard-popover-error" role="alert">
                        <span>{boardsError}</span>
                        <button type="button" className="whiteboard-btn" onClick={() => void loadWhiteboards().catch(() => {})}>
                          {t('whiteboard.retry')}
                        </button>
                      </div>
                    </>
                  )
                )}
              </div>
            )}
          </div>

          {/* Inline title input */}
          {loadState.kind === 'ready' && (
            <input
              type="text"
              className="whiteboard-title-input"
              value={title}
              disabled={readOnly}
              placeholder={t('whiteboard.renamePlaceholder')}
              aria-label={t('whiteboard.renamePlaceholder')}
              onChange={(e) => handleTitleChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
                else if (e.key === 'Escape') {
                  handleTitleChange(savedTitleRef.current);
                  e.currentTarget.blur();
                }
              }}
              onBlur={commitTitle}
            />
          )}

          <div className="whiteboard-spacer" />

          {/* Save status indicator */}
          {loadState.kind === 'ready' && (
            <span
              className={`whiteboard-status ${
                saveState.kind === 'conflict'
                  ? 'is-conflict'
                  : saveState.kind === 'too_large' || saveState.kind === 'error'
                    ? 'is-error'
                    : saveState.kind === 'dirty'
                      ? 'is-dirty'
                      : ''
              }`}
              data-save-state={saveState.kind}
            >
              {saveState.kind === 'saved' && <Check width={13} height={13} />}
              {(saveState.kind === 'conflict' || saveState.kind === 'too_large' || saveState.kind === 'error') && (
                <AlertTriangle width={13} height={13} />
              )}
              <span>{statusText}</span>
            </span>
          )}

          {/* Explicit Save button when dirty */}
          {loadState.kind === 'ready' && !readOnly && (saveState.kind === 'dirty' || saveState.kind === 'error') && (
            <button type="button" className="whiteboard-btn" onClick={() => void saveNow()}>
              <Save />
              <span>{t('whiteboard.saveNow')}</span>
            </button>
          )}

          {/* Workspace bindings selector */}
          {loadState.kind === 'ready' && (
            <div className="whiteboard-popover-wrap">
              <button
                ref={wsBtnRef}
                type="button"
                className="whiteboard-btn"
                aria-expanded={wsOpen}
                aria-haspopup="dialog"
                onClick={() => {
                  setBoardsOpen(false);
                  setWsOpen((v) => !v);
                }}
              >
                <FolderKanban />
                <span>{bindingsLabel}</span>
              </button>
              {wsOpen && (
                <div ref={wsPopRef} className="whiteboard-popover is-right" data-float>
                  <div className="whiteboard-popover-head">{t('whiteboard.workspacesTitle')}</div>
                  <div className="whiteboard-popover-hint">{t('whiteboard.workspacesHint')}</div>
                  {workspaceOptions.length === 0 ? (
                    <div className="whiteboard-popover-hint">{t('whiteboard.workspacesEmpty')}</div>
                  ) : (
                    workspaceOptions.map((opt) => {
                      const checked = isBoundToWorkspace(bindings, opt.machine, opt.workspace);
                      return (
                        <label key={`${opt.machine}:${opt.workspace}`} className="whiteboard-popover-check">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={readOnly}
                            onChange={() => void handleToggleWorkspace({ machine: opt.machine, workspace: opt.workspace })}
                          />
                          <span className="whiteboard-popover-item-title">
                            {opt.machineLabel} / {opt.workspaceLabel}
                          </span>
                          {opt.current && <span className="whiteboard-popover-item-meta">{t('whiteboard.workspacesCurrent')}</span>}
                        </label>
                      );
                    })
                  )}
                  {/* Show any bound workspaces from offline/unloaded machines so users can still inspect or unbind them. */}
                  {bindings
                    .filter((b) => !workspaceOptions.some((o) => o.machine === b.machine && o.workspace === b.workspace))
                    .map((b) => (
                      <label key={`extra:${b.machine}:${b.workspace}`} className="whiteboard-popover-check">
                        <input type="checkbox" checked disabled={readOnly} onChange={() => void handleToggleWorkspace(b)} />
                        <span className="whiteboard-popover-item-title">
                          {machines[b.machine]?.label || b.machine} / {b.workspace}
                        </span>
                      </label>
                    ))}
                </div>
              )}
            </div>
          )}

          {/* Delete board button */}
          {loadState.kind === 'ready' && !readOnly && (
            <button
              type="button"
              className="whiteboard-btn danger"
              title={t('whiteboard.deleteBoard')}
              aria-label={t('whiteboard.deleteBoard')}
              onClick={() => void handleDeleteBoard()}
            >
              <Trash2 />
            </button>
          )}
        </div>
      )}

      {/* Optimistic concurrency conflict notice */}
      {saveState.kind === 'conflict' && (
        <div className="whiteboard-banner is-conflict" role="alert" data-whiteboard-conflict>
          <AlertTriangle width={15} height={15} />
          <span className="whiteboard-banner-text">
            {t('whiteboard.conflict.banner', { serverVersion: saveState.serverVersion, baseVersion: version })}
          </span>
          <div className="whiteboard-banner-actions">
            <button type="button" className="whiteboard-btn is-primary" onClick={() => void handleReloadLatest()}>
              <RefreshCw />
              <span>{t('whiteboard.conflict.reload')}</span>
            </button>
            {!readOnly && (
              <button type="button" className="whiteboard-btn" onClick={handleOverwriteConflict}>
                <Save />
                <span>{t('whiteboard.conflict.overwrite')}</span>
              </button>
            )}
          </div>
        </div>
      )}

      {/* 16 MiB payload limit notice */}
      {saveState.kind === 'too_large' && (
        <div className="whiteboard-banner is-error" role="alert" data-whiteboard-too-large>
          <AlertTriangle width={15} height={15} />
          <span className="whiteboard-banner-text">{t('whiteboard.error.payload_too_large')}</span>
        </div>
      )}

      {/* Generic save error notice */}
      {saveState.kind === 'error' && loadState.kind === 'ready' && (
        <div className="whiteboard-banner is-error" role="alert">
          <AlertTriangle width={15} height={15} />
          <span className="whiteboard-banner-text">{saveState.message}</span>
          {!readOnly && (
            <button type="button" className="whiteboard-btn" onClick={() => void performSave()}>
              <RefreshCw />
              <span>{t('whiteboard.retry')}</span>
            </button>
          )}
        </div>
      )}

      {/* Canvas or empty/error placeholder */}
      <div className="whiteboard-canvas">
        {loadState.kind === 'ready' ? (
          <ExcalidrawCanvas
            boardKey={`${loadState.record.id}:${loadState.generation}`}
            initialData={loadState.record.data}
            theme={theme}
            readOnly={readOnly}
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
              action={
                !readOnly && (
                  <button type="button" className="whiteboard-btn is-primary" onClick={() => void handleCreateHere()}>
                    <Plus />
                    <span>{t('whiteboard.newBoard')}</span>
                  </button>
                )
              }
            >
              <div className="whiteboard-empty-title">{t('whiteboard.notFoundTitle')}</div>
              <div className="whiteboard-empty-hint">{t('whiteboard.notFoundHint')}</div>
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
            readOnly={readOnly}
            focused={focused}
            onOpen={(id) => void showBoard(() => id)}
            onCreate={handleCreateHere}
          />
        )}
      </div>
    </div>
  );
}
