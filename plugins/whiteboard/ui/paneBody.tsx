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
import {
  applyReconciled,
  applyReloaded,
  beginSave,
  canAcceptRestoredBaseline,
  canFlushOnUnmount,
  canScheduleAutosave,
  createSaveLifecycle,
  hydrateLoadedSave,
  inFlightSave,
  isConflict,
  isSaving,
  markConflict as transitionConflict,
  markError,
  markSaved,
  markTooLarge,
  noteLocalEdit,
  noteReconnect,
  noteRemoteVersion,
  overwriteConflictVersion,
  sameDisplayedSaveState,
  SAVE_LOADING,
  settleSave,
  syncExternalDraft,
  type BoardSaveState,
  type SaveConflict,
  type SaveLifecycle,
  type SaveOutcome,
} from './saveLifecycle';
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

type LoadState =
  | { kind: 'empty' }
  | { kind: 'loading' }
  | { kind: 'ready'; record: WhiteboardRecord; generation: number }
  | { kind: 'not_found' }
  | { kind: 'error'; message: string };

type SettleDecision = { kind: 'stay' } | { kind: 'clean' } | { kind: 'discard'; copy: WorkingCopy; fingerprint: string };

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

/** Clears the shared working-copy draft only when it holds no draft or matches
 * the scene this editor wrote or saw, leaving another view's unsaved edit intact. */
function dropOwnDraft(copy: WorkingCopy | undefined, expectedFingerprint: string, name?: string): boolean {
  const current = boardDraft(copy);
  if (!current || current.fingerprint === expectedFingerprint) {
    setBoardDraft(copy, undefined, false, name);
    return true;
  }
  if (name && copy && !copy.disposed) copy.setName(name);
  return false;
}

/** A workspace binding as one value of the workspaces' dropdown. */
const bindingKey = (w: WorkspaceRef) => `${w.machine}\u0000${w.workspace}`;
const bindingOf = (key: string): WorkspaceRef => {
  const at = key.indexOf('\u0000');
  return { machine: key.slice(0, at), workspace: key.slice(at + 1) };
};

/** How long the header's actions stay before folding into its "⋯": the
 * boards and the workspaces (what the pane shows and where it belongs)
 * last, Delete first. */
const PRIORITY = {
  save: 50,
  workspaces: 40,
  boards: 30,
  create: 20,
  remove: 0,
} as const;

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
  const lifecycleRef = useRef<SaveLifecycle>(createSaveLifecycle());
  const [saveState, setSaveState] = useState<BoardSaveState>(SAVE_LOADING);
  const [version, setVersion] = useState(1);
  const summary = boardId ? boardsMap[boardId] : undefined;
  const pending = useWhiteboards((s) => (boardId ? s.bindingWrites[boardId] : undefined));
  const bindings = pending && pending.bindingsVersion === summary?.bindingsVersion ? pending.next : (summary?.workspaces ?? []);
  const [reloadTick, setReloadTick] = useState(0);

  // Mutable refs for debounced autosave, baseline fingerprints, and mount/load identity.
  const versionRef = useRef(1);
  const latestFingerprintRef = useRef(fingerprintStoredScene(EMPTY_WHITEBOARD_DATA));
  const savedFingerprintRef = useRef(fingerprintStoredScene(EMPTY_WHITEBOARD_DATA));
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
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
  /** Set once this board is deleted (locally or remotely), retiring in-flight reads and drafts. */
  const deletedRef = useRef(false);
  /** Confirmed switch-discard scoped to the working copy and scene the user saw; applied only on switch unmount. */
  const pendingDiscardRef = useRef<{ copy: WorkingCopy; fingerprint: string } | undefined>(undefined);
  const performSaveRef = useRef<(overrideBaseVersion?: number) => Promise<boolean>>(() => Promise.resolve(false));
  /** Whether the editor's scene changed since its last onChange (most of its updates change nothing saved). */
  const [watcher] = useState(sceneWatcher);

  const commitLifecycle = useCallback((next: SaveLifecycle) => {
    lifecycleRef.current = next;
    if (mountedRef.current) {
      setSaveState((prev) => (sameDisplayedSaveState(prev, next.state) ? prev : next.state));
    }
  }, []);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== undefined) {
      clearTimeout(timerRef.current);
      timerRef.current = undefined;
    }
  }, []);

  // Acquire the resource-level WorkingCopy for this board so unsaved edits
  // outlive pane unmount (tab switch / eviction) and flush immediately in background.
  useEffect(() => {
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
      const result = syncExternalDraft(lifecycleRef.current, {
        dirty: copy.dirty,
        unconfirmed: !!st?.unconfirmed,
        matchesLatest: !!st && st.savedFingerprint === latestFingerprintRef.current,
        conflict: st?.conflict,
      });
      if (result.effect === 'adopt_saved' && st) {
        versionRef.current = st.version;
        savedFingerprintRef.current = st.savedFingerprint;
        setVersion(st.version);
      } else if (result.effect === 'cancel_timer') {
        clearTimer();
      }
      commitLifecycle(result.lifecycle);
    });
    return () => {
      unsub();
      clearTimer();
      if (copyRef.current === copy) copyRef.current = undefined;
      const pendingDiscard = pendingDiscardRef.current;
      if (pendingDiscard?.copy === copy) pendingDiscardRef.current = undefined;
      if (deletedRef.current) {
        setBoardDraft(copy, undefined, false);
        release({ keepIfDirty: false });
        return;
      }
      if (pendingDiscard !== undefined && pendingDiscard.copy === copy && pendingDiscard.fingerprint === latestFingerprintRef.current) {
        const cleared = dropOwnDraft(copy, pendingDiscard.fingerprint);
        if (cleared || !copy.dirty) {
          release({ keepIfDirty: false });
          return;
        }
      }
      const keep = copy.dirty && !!boardDraft(copy);
      if (keep) {
        const shouldFlush = canEditBoards(user) && canFlushOnUnmount(lifecycleRef.current) && !boardDraft(copy)?.unconfirmed;
        release({
          keepIfDirty: true,
          detachedSave: makeDetachedWhiteboardSaver(copy, boardId, user),
          flushSave: shouldFlush ? () => copy.save() : undefined,
        });
      } else {
        release({ keepIfDirty: false });
      }
    };
  }, [m, pane, boardId, clearTimer, commitLifecycle]);

  // Keep the WorkingCopy name synced with board renames.
  useEffect(() => {
    if (copyRef.current && title) copyRef.current.setName(title);
  }, [title]);

  const scheduleTimer = useCallback(() => {
    if (!boardId || !canScheduleAutosave(lifecycleRef.current) || boardDraft(copyRef.current)?.unconfirmed) return;
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = undefined;
      void performSaveRef.current();
    }, debounceMs);
  }, [boardId, debounceMs, clearTimer]);

  const persistConflictDraft = useCallback(
    (conflict: SaveConflict) => {
      const draft = boardDraft(copyRef.current);
      if (draft?.conflict && draft.conflict.serverVersion === conflict.serverVersion && draft.conflict.updatedAt === conflict.updatedAt)
        return;
      setBoardDraft(
        copyRef.current,
        {
          fingerprint: latestFingerprintRef.current,
          savedFingerprint: savedFingerprintRef.current,
          version: versionRef.current,
          conflict: {
            serverVersion: conflict.serverVersion,
            updatedAt: conflict.updatedAt,
          },
        },
        true,
        titleRef.current || boardTitleOf(boardId),
      );
    },
    [boardId],
  );

  // Load the active board whenever boardId or reloadTick changes.
  useEffect(() => {
    mountedRef.current = true;
    deletedRef.current = false;
    clearTimer();
    watcher.reset();
    loadRef.current += 1;
    if (!boardId) {
      setLoadState({ kind: 'empty' });
      commitLifecycle(createSaveLifecycle('saved'));
      return;
    }
    const ac = new AbortController();
    const publish = boardSummaryWriter();
    setLoadState({ kind: 'loading' });
    commitLifecycle(createSaveLifecycle('loading'));
    loadScene(copyRef.current, boardId, ac.signal)
      .then((rec) => {
        if (ac.signal.aborted || !mountedRef.current) return;
        const copy = copyRef.current;
        if (copy && boardDraft(copy)?.unconfirmed) reconcileScene(copy, boardId, rec);
        const pending = copy?.dirty ? boardDraft(copy) : undefined;
        const hydrated = hydrateLoadedSave({
          loadedVersion: rec.version,
          loadedUpdatedAt: rec.updatedAt,
          pending,
          tooLarge: pending ? savePayloadBytes(pending.version, pending.fingerprint) > WHITEBOARD_MAX_PAYLOAD_BYTES : false,
        });
        if (hydrated.source === 'draft') {
          const pendingData = JSON.parse(hydrated.pending.fingerprint) as WhiteboardData;
          versionRef.current = hydrated.pending.version;
          latestFingerprintRef.current = hydrated.pending.fingerprint;
          savedFingerprintRef.current = hydrated.pending.savedFingerprint;
          generationRef.current += 1;
          setVersion(hydrated.pending.version);
          setLoadState({
            kind: 'ready',
            record: { ...rec, data: pendingData },
            generation: generationRef.current,
          });
          commitLifecycle(hydrated.lifecycle);
          if (hydrated.lifecycle.state.kind === 'conflict') {
            clearTimer();
            persistConflictDraft(hydrated.lifecycle.state);
          } else if (hydrated.effect === 'schedule_save') {
            scheduleTimer();
          }
        } else {
          const fp = fingerprintStoredScene(rec.data);
          versionRef.current = rec.version;
          latestFingerprintRef.current = fp;
          savedFingerprintRef.current = fp;
          generationRef.current += 1;
          setVersion(rec.version);
          setLoadState({
            kind: 'ready',
            record: rec,
            generation: generationRef.current,
          });
          commitLifecycle(hydrated.lifecycle);
          setBoardDraft(copy, undefined, false, rec.title || t('whiteboard.untitled'));
        }
        publish(summaryOf(rec));
        noteBoardOpened(rec.id);
      })
      .catch((e) => {
        if (ac.signal.aborted || !mountedRef.current) return;
        if (e instanceof WhiteboardError && e.code === WhiteboardCode.NotFound) {
          noteBoardDeleted(boardId);
          setLoadState({ kind: 'not_found' });
          commitLifecycle(markError(lifecycleRef.current, whiteboardErrorText(e)));
          return;
        }
        const msg = whiteboardErrorText(e);
        setLoadState({ kind: 'error', message: msg });
        commitLifecycle(markError(lifecycleRef.current, msg));
      });
    return () => {
      ac.abort();
      clearTimer();
    };
  }, [boardId, reloadTick, clearTimer, watcher, commitLifecycle, persistConflictDraft, scheduleTimer]);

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
      const currentLifecycle = lifecycleRef.current;
      if (isSaving(currentLifecycle)) return Promise.resolve(false);
      const copy = copyRef.current;
      if (!copy || copy.disposed) return Promise.resolve(false);
      if (currentLifecycle.state.kind === 'unconfirmed' || boardDraft(copy)?.unconfirmed) {
        return reloadLatestRef.current().then(() => !copy.disposed && !copy.dirty);
      }
      if (isConflict(currentLifecycle) && overrideBaseVersion === undefined) return Promise.resolve(false);
      const baseVersion = overrideBaseVersion ?? versionRef.current;
      const nextFp = latestFingerprintRef.current;
      if (overrideBaseVersion === undefined && nextFp === savedFingerprintRef.current) {
        commitLifecycle(markSaved(currentLifecycle));
        return Promise.resolve(true);
      }
      // A scene over the limit is not sent.
      if (savePayloadBytes(baseVersion, nextFp) > WHITEBOARD_MAX_PAYLOAD_BYTES) {
        clearTimer();
        commitLifecycle(markTooLarge(currentLifecycle));
        return Promise.resolve(false);
      }

      const publish = boardSummaryWriter();
      const current = captureBoardWrite(user);
      let resolveRunning!: (ok: boolean) => void;
      const running = new Promise<boolean>((resolve) => {
        resolveRunning = resolve;
      });
      commitLifecycle(
        beginSave(currentLifecycle, {
          inFlight: running,
          baseVersion,
          submittedFingerprint: nextFp,
        }),
      );
      void save(copy).then(resolveRunning);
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
        // Only the load that started this save owns its lifecycle slot.
        if (inFlightSave(lifecycleRef.current) !== running) return failure === undefined;

        let outcome: SaveOutcome;
        if (saved) {
          versionRef.current = saved.version;
          savedFingerprintRef.current = nextFp;
          const latestFingerprint = latestFingerprintRef.current;
          const tooLarge =
            latestFingerprint !== nextFp && savePayloadBytes(saved.version, latestFingerprint) > WHITEBOARD_MAX_PAYLOAD_BYTES;
          outcome = {
            kind: 'saved',
            version: saved.version,
            latestFingerprint,
            tooLarge,
          };
        } else if (failure instanceof UnconfirmedSave) {
          outcome = { kind: 'unconfirmed' };
        } else if (failure instanceof WhiteboardError && failure.code === WhiteboardCode.VersionConflict) {
          outcome = {
            kind: 'conflict',
            serverVersion: failure.currentVersion ?? baseVersion + 1,
            updatedAt: failure.updatedAt,
          };
        } else if (failure instanceof WhiteboardError && failure.code === WhiteboardCode.PayloadTooLarge) {
          outcome = { kind: 'too_large' };
        } else {
          outcome = { kind: 'error', message: whiteboardErrorText(failure) };
        }

        const settled = settleSave(lifecycleRef.current, outcome);
        commitLifecycle(settled.lifecycle);
        if (!mountedRef.current) return failure === undefined;

        if (saved) setVersion(saved.version);
        if (settled.lifecycle.state.kind === 'conflict') {
          clearTimer();
          persistConflictDraft(settled.lifecycle.state);
        } else if (settled.lifecycle.state.kind === 'unconfirmed' || settled.lifecycle.state.kind === 'too_large') {
          clearTimer();
        }
        if (settled.effect === 'schedule_save') {
          scheduleTimer();
        } else if (settled.effect === 'reload_latest') {
          void reloadLatestRef.current();
        }
        return failure === undefined;
      }
    },
    [boardId, loadState, clearTimer, commitLifecycle, persistConflictDraft, scheduleTimer, user],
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
  const remoteUpdatedAt = summary?.version === remoteVersion ? summary.updatedAt : lastChange?.updatedAt;
  const remoteUpdatedAtRef = useRef(remoteUpdatedAt);
  remoteUpdatedAtRef.current = remoteUpdatedAt;
  const removed = lastChange?.kind === WhiteboardChange.Deleted;
  useEffect(() => {
    if (!boardId || loadState.kind !== 'ready') return;
    if (removed) {
      clearTimer();
      deletedRef.current = true;
      setBoardDraft(copyRef.current, undefined, false);
      setLoadState({ kind: 'not_found' });
      return;
    }
    if (remoteVersion > versionRef.current) {
      const result = noteRemoteVersion(lifecycleRef.current, {
        remoteVersion,
        updatedAt: remoteUpdatedAtRef.current,
        currentVersion: versionRef.current,
        hasUncommittedEdits: isDirty(),
      });
      commitLifecycle(result.lifecycle);
      if (result.lifecycle.state.kind === 'conflict') {
        clearTimer();
        persistConflictDraft(result.lifecycle.state);
      }
      if (result.effect === 'reload_latest') {
        void reloadLatestRef.current();
      }
    }
  }, [boardId, remoteVersion, removed, loadState.kind, clearTimer, isDirty, commitLifecycle, persistConflictDraft]);

  // A freshly restored canvas can differ from the bytes on the hub.
  // Compare edits and undo against the live baseline, while receipt
  // verification continues to use the immutable submitted bytes.
  const handleSceneRestored = useCallback(
    (elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) => {
      watcher.changed(elements, appState, files);
      const copy = copyRef.current;
      if (!copy || copy.disposed || copy.dirty || !canAcceptRestoredBaseline(lifecycleRef.current)) return;
      const { fingerprint } = serializeScene(elements, appState, files);
      latestFingerprintRef.current = savedFingerprintRef.current = fingerprint;
    },
    [watcher],
  );

  const handleSceneChange = useCallback(
    (elements: readonly unknown[], appState: Record<string, unknown>, files: Record<string, unknown>) => {
      if (!canEditBoards(user) || !watcher.changed(elements, appState, files)) return;
      const { fingerprint } = serializeScene(elements, appState, files);
      const previousFingerprint = latestFingerprintRef.current;
      latestFingerprintRef.current = fingerprint;
      const unconfirmed = boardDraft(copyRef.current)?.unconfirmed;
      const result = noteLocalEdit(lifecycleRef.current, {
        matchesSaved: fingerprint === savedFingerprintRef.current,
        unconfirmed: !!unconfirmed,
        tooLarge: savePayloadBytes(versionRef.current, fingerprint) > WHITEBOARD_MAX_PAYLOAD_BYTES,
      });
      commitLifecycle(result.lifecycle);
      if (result.effect === 'clear_clean') {
        clearTimer();
        dropOwnDraft(copyRef.current, previousFingerprint);
        return;
      }
      if (boardId) {
        const conflict =
          result.lifecycle.state.kind === 'conflict'
            ? {
                serverVersion: result.lifecycle.state.serverVersion,
                updatedAt: result.lifecycle.state.updatedAt,
              }
            : undefined;
        setBoardDraft(
          copyRef.current,
          {
            fingerprint,
            savedFingerprint: savedFingerprintRef.current,
            version: versionRef.current,
            unconfirmed,
            conflict,
          },
          true,
          titleRef.current || boardTitleOf(boardId),
        );
      }
      if (result.effect === 'schedule_save') {
        scheduleTimer();
      } else if (result.effect === 'cancel_timer') {
        clearTimer();
      }
    },
    [boardId, clearTimer, commitLifecycle, scheduleTimer, watcher, user],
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
      const current = () => mountedRef.current && loadRef.current === load && refreshRef.current === refresh && !deletedRef.current;
      try {
        const fresh = await whiteboardApi.get(boardId, refresh.signal);
        if (!current() || fresh.version < Math.max(versionRef.current, lifecycleRef.current.latestRemoteVersion)) return;
        // A read started before an ambiguous write cannot resolve it.
        if (owner !== copyRef.current || submitted !== boardDraft(owner)?.unconfirmed) return;
        if (!discard && submitted && owner) {
          if (isSaving(lifecycleRef.current)) return;
          reconcileScene(owner, boardId, fresh);
          const state = boardDraft(owner);
          if (!state || state.unconfirmed) return;
          publish(summaryOf(fresh));
          versionRef.current = state.version;
          savedFingerprintRef.current = state.savedFingerprint;
          setVersion(state.version);
          const reconciled = applyReconciled(lifecycleRef.current, {
            dirty: owner.dirty,
            conflict: state.conflict,
            resumeAutosave: state.resumeAutosave,
            tooLarge: savePayloadBytes(state.version, latestFingerprintRef.current) > WHITEBOARD_MAX_PAYLOAD_BYTES,
          });
          commitLifecycle(reconciled.lifecycle);
          if (reconciled.lifecycle.state.kind === 'conflict') {
            clearTimer();
            persistConflictDraft(reconciled.lifecycle.state);
          } else if (reconciled.effect === 'schedule_save') {
            scheduleTimer();
          }
          return;
        }
        // A reconnect or a remote save can start this read while the canvas is
        // clean. Even an explicit reload applies only to the edit it confirmed.
        if (isSaving(lifecycleRef.current) || latestFingerprintRef.current !== before || (!discard && isDirty())) {
          if (!isSaving(lifecycleRef.current) && isDirty() && fresh.version > versionRef.current) {
            const next = transitionConflict(lifecycleRef.current, fresh.version, fresh.updatedAt);
            commitLifecycle(next);
            if (next.state.kind === 'conflict') {
              clearTimer();
              persistConflictDraft(next.state);
            }
          }
          return;
        }
        clearTimer();
        const fp = fingerprintStoredScene(fresh.data);
        versionRef.current = fresh.version;
        latestFingerprintRef.current = fp;
        savedFingerprintRef.current = fp;
        setVersion(fresh.version);
        commitLifecycle(applyReloaded(lifecycleRef.current, fresh.version));
        dropOwnDraft(copyRef.current, before, fresh.title || t('whiteboard.untitled'));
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
          setLoadState({
            kind: 'ready',
            record: fresh,
            generation: generationRef.current,
          });
        }
      } catch (e) {
        if (!current() || latestFingerprintRef.current !== before || isSaving(lifecycleRef.current) || (!discard && isDirty())) return;
        // Read failures report via toast and never enter the save-error phase, whose Retry issues a PUT.
        useStore.getState().toast(whiteboardErrorText(e), undefined, undefined, 'error');
      } finally {
        if (refreshRef.current === refresh) refreshRef.current = undefined;
      }
    },
    [boardId, clearTimer, watcher, isDirty, commitLifecycle, persistConflictDraft, scheduleTimer],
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
    const result = noteReconnect(lifecycleRef.current);
    commitLifecycle(result.lifecycle);
    if (result.effect === 'reload_latest') {
      void reloadLatestRef.current();
    }
  }, [boardId, loadState.kind, reconnect, commitLifecycle]);

  const handleOverwriteConflict = useCallback(() => {
    const serverVersion = overwriteConflictVersion(lifecycleRef.current);
    if (serverVersion === undefined) return;
    void performSave(serverVersion);
  }, [performSave]);

  /** Before the pane shows another board, whose load cancels the debounced
   * autosave and replaces the edit: saves this board's unsaved edit now
   * (after the save in flight). One that cannot be saved (a conflict, too
   * large, a failed save) is asked about as closing the pane would be; `stay`
   * keeps this board and `discard` scopes disposal to the confirmed scene. */
  const settleEdits = useCallback(async (): Promise<SettleDecision> => {
    if (!boardId || loadState.kind !== 'ready') return { kind: 'clean' };
    for (;;) {
      clearTimer();
      const pendingSave = inFlightSave(lifecycleRef.current);
      if (pendingSave) {
        await pendingSave;
        continue;
      }
      if (!mountedRef.current) return { kind: 'stay' };
      if (isConflict(lifecycleRef.current) || !isDirty() || !(await performSave())) break;
    }
    if (!mountedRef.current) return { kind: 'stay' };
    if (!isConflict(lifecycleRef.current) && !isDirty()) return { kind: 'clean' };
    const confirmed = latestFingerprintRef.current;
    const owner = copyRef.current;
    if (!owner) return { kind: 'stay' };
    const writable = captureWrite();
    const current = () => writable() && mountedRef.current && copyRef.current === owner && latestFingerprintRef.current === confirmed;
    const ok = await askUnsaved([
      {
        name: boardTitleOf(boardId),
        save: async () => current() && (await performSave()) && !isDirty(),
      },
    ]);
    if (!ok || !current()) return { kind: 'stay' };
    if (isConflict(lifecycleRef.current) || isDirty()) {
      return { kind: 'discard', copy: owner, fingerprint: confirmed };
    }
    return { kind: 'clean' };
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
        if (!current()) return;
        const settled = await settleEdits();
        if (settled.kind === 'stay' || !current()) return;
        const before = settled.kind === 'discard' ? settled.fingerprint : latestFingerprintRef.current;
        const id = await next();
        if (id === undefined || !current() || before !== latestFingerprintRef.current) return;
        let switched = false;
        if (settled.kind === 'discard') {
          pendingDiscardRef.current = { copy: settled.copy, fingerprint: settled.fingerprint };
        }
        try {
          // A layout retry may find an entirely different board under this key.
          switched = terms.mutate(m, (l) => {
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
          if (!switched && settled.kind === 'discard') {
            pendingDiscardRef.current = undefined;
          }
        }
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
    deletedRef.current = true;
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
      .map((b) => ({
        value: bindingKey(b),
        label: b.workspace,
        group: machines[b.machine]?.label || b.machine,
      }));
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
          text={t('whiteboard.conflict.banner', {
            serverVersion: saveState.serverVersion,
            baseVersion: version,
          })}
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
          actions={[
            {
              label: t('whiteboard.checkSave'),
              primary: true,
              onPress: () => void handleReloadLatest(),
            },
          ]}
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
