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
import { useThemeKind } from '../../appearance';
import { t } from '../../i18n';
import { whiteboardCopyUri, workingCopies, type WorkingCopy } from '../../editor/workingCopy';
import { useStore } from '../../state/store';
import { terms, useTerms } from '../../state/terms';
import * as L from '../../workbench/layout';
import { askUnsaved } from '../../workbench/unsaved';
import type { PaneViewProps } from '../api';
import { saveHandlers } from '../saveKey';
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
} from '../../ui';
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
import { useCanEditBoards } from './Header';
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
import { boardIdOf, whiteboardViewFields } from './view';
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

/** Persists a detached whiteboard WorkingCopy without the mounted pane
 * (triggered immediately on unmount flush or from an unsaved close/quit dialog). */
function makeDetachedWhiteboardSaver(copy: WorkingCopy, boardId: string): () => Promise<boolean> {
  let inflight: Promise<boolean> | null = null;
  return async () => {
    if (inflight) return inflight;
    const run = (async (): Promise<boolean> => {
      while (!copy.disposed && copy.dirty) {
        const st = copy.whiteboard;
        if (!st) {
          copy.setWhiteboardState(undefined, false);
          return true;
        }
        if (st.fingerprint === st.savedFingerprint && !st.conflict) {
          copy.setWhiteboardState(undefined, false);
          return true;
        }
        const data = st.data as WhiteboardData;
        if (savePayloadBytes(st.version, data) > WHITEBOARD_MAX_PAYLOAD_BYTES) return false;
        try {
          const saved = await whiteboardApi.save(boardId, { version: st.version, data });
          noteBoardSummary(saved);
          if (copy.disposed) return true;
          if (!copy.whiteboard || copy.whiteboard.fingerprint === st.fingerprint) {
            copy.setWhiteboardState(
              {
                data,
                fingerprint: st.fingerprint,
                savedFingerprint: st.fingerprint,
                version: saved.version,
              },
              false,
            );
            return true;
          }
          // A newer edit arrived while this save was in flight: advance baseline and loop.
          copy.whiteboard = {
            ...copy.whiteboard,
            version: saved.version,
            savedFingerprint: st.fingerprint,
            conflict: undefined,
          };
        } catch (e) {
          if (e instanceof WhiteboardError && e.code === WhiteboardCode.VersionConflict && copy.whiteboard && !copy.disposed) {
            copy.setWhiteboardState(
              {
                ...copy.whiteboard,
                conflict: { serverVersion: e.currentVersion ?? st.version + 1, updatedAt: e.updatedAt },
              },
              true,
            );
          }
          return false;
        }
      }
      return true;
    })();
    inflight = run;
    try {
      return await run;
    } finally {
      inflight = null;
    }
  };
}

export function WhiteboardPane({ m, pane, view, focused, debounceMs = AUTOSAVE_DEBOUNCE_MS }: PaneViewProps & WhiteboardPaneExtraProps) {
  const boardId = boardIdOf(view);
  const theme = useThemeKind();
  const readOnly = !useCanEditBoards();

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
  const [bindings, setBindings] = useState<WorkspaceRef[]>([]);
  const [reloadTick, setReloadTick] = useState(0);

  // Mutable refs for debounced autosave, version tracking, and in-flight queueing.
  const versionRef = useRef(1);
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
  const copyRef = useRef<WorkingCopy | undefined>(undefined);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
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

  // Load board list once so switcher and titles are populated.
  useEffect(() => {
    void loadWhiteboards().catch(() => {});
  }, []);

  // Acquire the resource-level WorkingCopy for this board so unsaved edits
  // outlive pane unmount (tab switch / eviction) and flush immediately in background.
  useEffect(() => {
    discardedRef.current = false;
    if (!boardId) {
      copyRef.current = undefined;
      return;
    }
    const uri = whiteboardCopyUri(boardId);
    const copy = workingCopies.acquire(
      {
        uri,
        kind: 'whiteboard',
        m,
        path: boardId,
        name: titleRef.current || boardTitleOf(boardId),
      },
      pane,
    );
    copyRef.current = copy;
    copy.setHolderSaveAdapter(m, pane, () => performSaveRef.current());
    const unsub = copy.subscribe(() => {
      if (!mountedRef.current || copyRef.current !== copy) return;
      const st = copy.whiteboard;
      if (!copy.dirty && st && st.savedFingerprint === latestFingerprintRef.current) {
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
      const keep = !readOnlyRef.current && !discardedRef.current && copy.dirty && !!copy.whiteboard;
      if (keep) {
        const shouldFlush = !conflictRef.current && !savingRef.current && !tooLargeRef.current;
        workingCopies.release(uri, m, pane, {
          keepIfDirty: true,
          detachedSave: makeDetachedWhiteboardSaver(copy, boardId),
          flushSave: shouldFlush ? () => copy.save() : undefined,
        });
      } else {
        workingCopies.release(uri, m, pane, { keepIfDirty: false });
      }
    };
  }, [m, pane, boardId, clearTimer]);

  // Keep the WorkingCopy name synced with board renames, and drop dirty flag in view-only mode.
  useEffect(() => {
    if (copyRef.current && title) copyRef.current.setName(title);
  }, [title]);
  useEffect(() => {
    if (readOnly && copyRef.current?.dirty) copyRef.current.setWhiteboardState(undefined, false);
  }, [readOnly]);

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
      setBindings([]);
      return;
    }
    const ac = new AbortController();
    setLoadState({ kind: 'loading' });
    setSaveState(LOADING);
    whiteboardApi
      .get(boardId, ac.signal)
      .then((rec) => {
        if (ac.signal.aborted || !mountedRef.current) return;
        const copy = copyRef.current;
        const pending =
          copy && copy.dirty && copy.whiteboard && copy.whiteboard.fingerprint !== copy.whiteboard.savedFingerprint
            ? copy.whiteboard
            : undefined;
        if (pending && !readOnlyRef.current) {
          const pendingData = pending.data as WhiteboardData;
          versionRef.current = pending.version;
          latestDataRef.current = pendingData;
          latestFingerprintRef.current = pending.fingerprint;
          savedFingerprintRef.current = pending.savedFingerprint;
          generationRef.current += 1;
          setVersion(pending.version);
          setBindings(rec.workspaces);
          setLoadState({ kind: 'ready', record: { ...rec, data: pendingData }, generation: generationRef.current });
          if (pending.conflict || rec.version > pending.version) {
            conflictRef.current = true;
            const serverVersion = Math.max(rec.version, pending.conflict?.serverVersion ?? 0);
            setSaveState({ kind: 'conflict', serverVersion, updatedAt: pending.conflict?.updatedAt ?? rec.updatedAt });
          } else {
            setSaveState(DIRTY);
          }
          noteBoardSummary(summaryOf(rec));
          noteBoardOpened(rec.id);
          return;
        }
        const fp = fingerprintStoredScene(rec.data);
        versionRef.current = rec.version;
        latestDataRef.current = rec.data;
        latestFingerprintRef.current = fp;
        savedFingerprintRef.current = fp;
        generationRef.current += 1;
        setVersion(rec.version);
        setBindings(rec.workspaces);
        setLoadState({ kind: 'ready', record: rec, generation: generationRef.current });
        setSaveState(SAVED);
        copy?.setWhiteboardState(undefined, false, rec.title || t('whiteboard.untitled'));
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

  const isDirty = useCallback(() => latestFingerprintRef.current !== savedFingerprintRef.current, []);

  const performSave = useCallback(
    (overrideBaseVersion?: number): Promise<boolean> => {
      if (!boardId || readOnly) return Promise.resolve(false);
      if (savingRef.current) {
        queuedRef.current = true;
        return Promise.resolve(false);
      }
      const baseVersion = overrideBaseVersion ?? versionRef.current;
      const nextData = latestDataRef.current;
      const nextFp = latestFingerprintRef.current;
      if (overrideBaseVersion === undefined && nextFp === savedFingerprintRef.current) {
        setSaveState(SAVED);
        return Promise.resolve(true);
      }
      // A scene over the limit is not sent.
      if (savePayloadBytes(baseVersion, nextData) > WHITEBOARD_MAX_PAYLOAD_BYTES) {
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
      const running = save();
      savingRef.current = running;
      return running;

      async function save(): Promise<boolean> {
        let failure: unknown;
        let saved: WhiteboardSummary | undefined;
        try {
          saved = await whiteboardApi.save(boardId, { version: baseVersion, data: nextData });
        } catch (e) {
          failure = e;
        }
        const activeCopy = workingCopies.get(whiteboardCopyUri(boardId));
        if (saved) {
          noteBoardSummary(saved);
          if (activeCopy && activeCopy.whiteboard) {
            if (activeCopy.whiteboard.fingerprint === nextFp) {
              activeCopy.setWhiteboardState(
                {
                  data: nextData,
                  fingerprint: nextFp,
                  savedFingerprint: nextFp,
                  version: saved.version,
                },
                false,
              );
            } else {
              activeCopy.whiteboard = {
                ...activeCopy.whiteboard,
                version: saved.version,
                savedFingerprint: nextFp,
                conflict: undefined,
              };
            }
          }
        } else if (failure instanceof WhiteboardError && failure.code === WhiteboardCode.VersionConflict) {
          if (activeCopy && activeCopy.whiteboard) {
            activeCopy.setWhiteboardState(
              {
                ...activeCopy.whiteboard,
                conflict: { serverVersion: failure.currentVersion ?? baseVersion + 1, updatedAt: failure.updatedAt },
              },
              true,
            );
          }
        }
        // The pane has loaded a board since (another, or this one again): the refs are that load's.
        if (loadRef.current !== load) return failure === undefined;
        savingRef.current = null;
        if (!mountedRef.current) {
          if (saved && activeCopy && activeCopy.dirty && !activeCopy.whiteboard?.conflict && activeCopy.holders.size === 0) {
            void activeCopy.save();
          }
          return failure === undefined;
        }
        if (saved) onSaved(saved);
        if (failure !== undefined) return onFailed(failure);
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
            copyRef.current?.setWhiteboardState(
              {
                data: latestDataRef.current,
                fingerprint: latestFingerprintRef.current,
                savedFingerprint: savedFingerprintRef.current,
                version: versionRef.current,
                conflict: { serverVersion: latestRemoteRevRef.current },
              },
              true,
              titleRef.current || boardTitleOf(boardId),
            );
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
          const serverVersion = e.currentVersion ?? baseVersion + 1;
          setSaveState({
            kind: 'conflict',
            serverVersion,
            updatedAt: e.updatedAt,
          });
          copyRef.current?.setWhiteboardState(
            {
              data: latestDataRef.current,
              fingerprint: latestFingerprintRef.current,
              savedFingerprint: savedFingerprintRef.current,
              version: versionRef.current,
              conflict: { serverVersion, updatedAt: e.updatedAt },
            },
            true,
            titleRef.current || boardTitleOf(boardId),
          );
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
    [boardId, readOnly, debounceMs, clearTimer, isDirty],
  );
  performSaveRef.current = performSave;

  const scheduleSave = useCallback(() => {
    if (!boardId || readOnly || conflictRef.current) return;
    if (savePayloadBytes(versionRef.current, latestDataRef.current) > WHITEBOARD_MAX_PAYLOAD_BYTES) {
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
      void performSave();
    }, debounceMs);
  }, [boardId, readOnly, debounceMs, clearTimer, performSave]);

  /** Saves the pending edit now (Cmd/Ctrl+S, the Save button). */
  const saveNow = useCallback(() => {
    clearTimer();
    return performSave();
  }, [clearTimer, performSave]);

  // Cmd/Ctrl+S in the pane (the canvas takes its own: ExcalidrawCanvas's onSave).
  const saveNowRef = useRef(saveNow);
  saveNowRef.current = saveNow;
  const [rootKeys] = useState(() => saveHandlers(() => saveNowRef.current()));

  // React to /ws broadcasts for this board from other tabs or clients. A
  // rename leaves the version, the scene and a pending edit alone: the
  // header follows the list read again.
  useEffect(() => {
    if (!boardId || !lastChange || loadState.kind !== 'ready') return;
    if (lastChange.kind === WhiteboardChange.Deleted) {
      clearTimer();
      discardedRef.current = true;
      copyRef.current?.setWhiteboardState(undefined, false);
      setLoadState({ kind: 'not_found' });
      return;
    }
    if (lastChange.kind === WhiteboardChange.Bindings) {
      const summary = boardsMap[boardId];
      if (summary) setBindings(summary.workspaces);
      return;
    }
    if (lastChange.kind === WhiteboardChange.Updated && typeof lastChange.version === 'number' && lastChange.version > versionRef.current) {
      latestRemoteRevRef.current = Math.max(latestRemoteRevRef.current, lastChange.version);
      if (savingRef.current) return;
      if (isDirty()) {
        conflictRef.current = true;
        clearTimer();
        setSaveState({ kind: 'conflict', serverVersion: lastChange.version });
        copyRef.current?.setWhiteboardState(
          {
            data: latestDataRef.current,
            fingerprint: latestFingerprintRef.current,
            savedFingerprint: savedFingerprintRef.current,
            version: versionRef.current,
            conflict: { serverVersion: lastChange.version },
          },
          true,
          titleRef.current || boardTitleOf(boardId),
        );
      } else {
        // Clean local pane: update scene in place without unmounting canvas.
        void reloadLatestRef.current();
      }
    }
  }, [boardId, lastChange, loadState.kind, boardsMap, clearTimer, isDirty]);

  const handleSceneChange = useCallback(
    (elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) => {
      if (!watcher.changed(elements, appState, files)) return;
      const { data, fingerprint } = serializeScene(elements, appState, files);
      latestDataRef.current = data;
      latestFingerprintRef.current = fingerprint;
      if (fingerprint === savedFingerprintRef.current) {
        if (!savingRef.current && !conflictRef.current) {
          clearTimer();
          tooLargeRef.current = false;
          setSaveState(SAVED);
          copyRef.current?.setWhiteboardState(undefined, false);
        }
        return;
      }
      if (!readOnly && boardId) {
        const prevConflict = copyRef.current?.whiteboard?.conflict;
        copyRef.current?.setWhiteboardState(
          {
            data,
            fingerprint,
            savedFingerprint: savedFingerprintRef.current,
            version: versionRef.current,
            conflict: conflictRef.current ? prevConflict : undefined,
          },
          true,
          titleRef.current || boardTitleOf(boardId),
        );
      }
      scheduleSave();
    },
    [boardId, readOnly, clearTimer, scheduleSave, watcher],
  );

  const handleReloadLatest = useCallback(async () => {
    if (!boardId) return;
    clearTimer();
    conflictRef.current = false;
    tooLargeRef.current = false;
    try {
      const fresh = await whiteboardApi.get(boardId);
      if (!mountedRef.current) return;
      const fp = fingerprintStoredScene(fresh.data);
      versionRef.current = fresh.version;
      latestDataRef.current = fresh.data;
      latestFingerprintRef.current = fp;
      savedFingerprintRef.current = fp;
      setVersion(fresh.version);
      setBindings(fresh.workspaces);
      setSaveState(SAVED);
      copyRef.current?.setWhiteboardState(undefined, false, fresh.title || t('whiteboard.untitled'));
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
            copyRef.current?.setWhiteboardState(
              {
                data: latestDataRef.current,
                fingerprint: latestFingerprintRef.current,
                savedFingerprint: savedFingerprintRef.current,
                version: versionRef.current,
                conflict: { serverVersion: fresh.version, updatedAt: fresh.updatedAt },
              },
              true,
              titleRef.current || boardTitleOf(boardId),
            );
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
    const ok = await askUnsaved([{ name: boardTitleOf(boardId), save: () => performSave() }]);
    if (ok && (conflictRef.current || isDirty())) {
      discardedRef.current = true;
      copyRef.current?.setWhiteboardState(undefined, false);
    }
    return ok;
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
      if (nextBoardId !== boardId) void showBoard(() => nextBoardId);
    },
    [boardId, showBoard],
  );

  const handleCreateHere = useCallback(async () => {
    if (readOnly) return;
    await showBoard(() => createWhiteboard(m, currentWorkspaceId || undefined));
  }, [m, currentWorkspaceId, readOnly, showBoard]);

  /** Binds the board to these workspaces (at once in the dropdown, put back
   * when the hub refuses). */
  const handleBindings = useCallback(
    async (next: WorkspaceRef[]) => {
      if (!boardId || readOnly) return;
      const before = bindings;
      setBindings(next);
      try {
        const res = await whiteboardApi.setWorkspaces(boardId, next);
        if (!mountedRef.current) return;
        setBindings(res.workspaces);
        const cur = useWhiteboards.getState().boards[boardId];
        if (cur) noteBoardSummary({ ...cur, workspaces: res.workspaces, updatedAt: res.updatedAt });
      } catch (e) {
        if (!mountedRef.current) return;
        setBindings(before);
        useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
      }
    },
    [boardId, readOnly, bindings],
  );

  const handleDeleteBoard = useCallback(async () => {
    if (!boardId || readOnly) return;
    if (!(await deleteWhiteboard(boardId, useWhiteboards.getState().boards[boardId]?.title ?? ''))) return;
    clearTimer();
    discardedRef.current = true;
    copyRef.current?.setWhiteboardState(undefined, false);
    setLoadState({ kind: 'not_found' });
  }, [boardId, readOnly, clearTimer]);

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

  const ready = loadState.kind === 'ready';
  const failedSave = saveState.kind === 'conflict' || saveState.kind === 'too_large' || saveState.kind === 'error';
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
    if (!readOnly)
      actions.push({
        id: 'whiteboard.new',
        label: t('whiteboard.newBoard'),
        icon: Plus,
        priority: PRIORITY.create,
        menu: () => [
          { label: t('whiteboard.newBoard'), icon: <Plus />, run: () => void handleCreateHere() },
          {
            label: t('whiteboard.newBoardInTab'),
            icon: <ExternalLink />,
            run: () => void openNewWhiteboard(m, currentWorkspaceId || undefined),
          },
        ],
      });
  }
  if (ready && !readOnly && (saveState.kind === 'dirty' || saveState.kind === 'error'))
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
          disabledReason={readOnly ? 'viewOnly' : undefined}
          onChange={(keys) => void handleBindings(keys.map(bindingOf))}
        />
      ),
    });
  if (ready && !readOnly)
    actions.push({
      id: 'whiteboard.delete',
      label: t('whiteboard.deleteBoard'),
      icon: Trash2,
      danger: true,
      priority: PRIORITY.remove,
      onPress: () => void handleDeleteBoard(),
    });

  const conflictActions: NoticeAction[] = [
    { label: t('whiteboard.conflict.reload'), primary: true, onPress: () => void handleReloadLatest() },
    ...(readOnly ? [] : [{ label: t('whiteboard.conflict.overwrite'), onPress: handleOverwriteConflict }]),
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

      {/* Generic save error notice */}
      {saveState.kind === 'error' && ready && (
        <NoticeBar
          tone="danger"
          data-whiteboard-error=""
          text={saveState.message}
          actions={readOnly ? [] : [{ label: t('whiteboard.retry'), primary: true, onPress: () => void performSave() }]}
        />
      )}

      {/* Canvas or empty/error placeholder */}
      <div className="whiteboard-canvas">
        {ready ? (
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
              title={t('whiteboard.notFoundTitle')}
              action={readOnly ? undefined : { label: t('whiteboard.newBoard'), onPress: () => void handleCreateHere() }}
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
