// @state editor-session | Pane, machine and file | target change or newer save | refresh the active copy on reconnect | abort superseded reads and detach on unmount | Working copy and user decisions
// @state-input file-save | Acknowledgements update only the submitted revision
// @state-input media | A new file generation invalidates in-flight observations
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { fileCopyUri, workingCopies, type WorkingCopy } from '@host/documents';
import { isMixed, type MixedLineEndings } from '@host/eol';
import { t } from '@host/i18n';
import { REVALIDATE_MS, sameFileVersion } from '@host/files';
import { captureMachine } from '@host/writeContext';
import { useStore } from '@host/windowState';

import { setLanguage } from '@host/editor';
import { saveHandlers } from '@host/saveKey';
import { errorText, FilesError, filesApi } from '../api';
import { dropCachedFile, getCachedFile, observeFileConnection, putCachedFile, touchCachedFile } from '../fileCache';
import { followFile, noteFile, type FileState } from '../gone';
import { recoverFile, saveCopy, saveIssue, savingFile } from '../writeReceipt';

import { useEditorSession } from './session';
import { acquireLoad, diskKey, loadText, noteLoaded, type EditorInstance, type Loaded, type Version } from './model';

const matchesDisk = (v: Version | undefined, disk: FileState) => (v ? disk.exists && sameFileVersion(disk, v) : !disk.exists);

function saveError(err: unknown, retry?: { label: string; run(): void }) {
  const { toast } = useStore.getState();
  if (err instanceof FilesError && err.code === 'write_unconfirmed') toast(errorText(err), undefined, undefined, 'warning');
  else toast(t('files.saveFailed', { error: errorText(err) }), retry, undefined, 'error');
}

function saveConflictError(name: string, issue: 'changed' | 'saveAs') {
  useStore
    .getState()
    .toast(t(issue === 'saveAs' ? 'files.conflict.unavailable' : 'files.conflict.changed', { name }), undefined, undefined, 'error');
}

export interface FileLifecycleCallbacks {
  onBeforeLoad?: (m: string, pane: string, path: string, isMarkdown: boolean, hasKept: boolean) => void;
  onBeforeCleanup?: (m: string, pane: string, path: string, isMarkdown: boolean) => void;
}

export interface UseFileSyncOptions {
  m: string;
  pane: string;

  path: string;
  currentKey: string;
  isMarkdown: boolean;
  paneShown: boolean;

  eolMode: MixedLineEndings;
  initialCopy: WorkingCopy | undefined;
  edRef: RefObject<EditorInstance | undefined>;
  editorCleanupRef: RefObject<(() => void) | undefined>;
  lifecycleRef: RefObject<FileLifecycleCallbacks>;
}

export function useFileSync({
  m,
  pane,
  path,
  currentKey,
  isMarkdown,
  paneShown,
  eolMode,
  initialCopy,
  edRef,
  editorCleanupRef,
  lifecycleRef,
}: UseFileSyncOptions) {
  const [mixed, setMixed] = useState(false);
  const locked = mixed && eolMode === 'readOnly';
  const lastCheckedRef = useRef(0);
  const copyRef = useRef<WorkingCopy | undefined>(undefined);

  // Hydrate synchronously from live/retained WorkingCopy or fileCache so switching
  // back to an opened file tab NEVER flashes "Loading..." even if remounted.
  const initialHydrated = initialCopy?.hydrated ? initialCopy : undefined;
  const initialCached = initialHydrated ? undefined : getCachedFile(m, path);
  const { current: session, send, status, isTextReady, saving } = useEditorSession(currentKey, !!(initialHydrated || initialCached));
  const [content, setContent] = useState<string>(() =>
    initialHydrated
      ? initialHydrated.model
        ? initialHydrated.model.getValue()
        : initialHydrated.raw
      : initialCached
        ? initialCached.text
        : '',
  );
  const [dirty, setDirty] = useState(() => !!initialHydrated?.dirty);
  const contentRef = useRef(content);
  const paneShownRef = useRef(paneShown);

  const loadKeyRef = useRef('');
  const [retry, setRetry] = useState(0);

  const pendingRead = useRef<
    { kind: 'stat'; controller: AbortController } | { kind: 'reload'; controller: AbortController; recheck: boolean } | undefined
  >(undefined);
  const cancelRead = useCallback(() => {
    const read = pendingRead.current;
    pendingRead.current = undefined;
    read?.controller.abort();
  }, []);
  // Keep the file subscription and model independent of provider activation.
  // A returning preview must read edits made while only the source was shown.
  const preview = useMemo<{ mode: 'unseen' | 'active' | 'hidden' }>(() => ({ mode: 'unseen' }), [currentKey]);
  useLayoutEffect(() => {
    if (!isMarkdown) {
      if (preview.mode === 'active') preview.mode = 'hidden';
      return;
    }
    preview.mode = 'active';
    const copy = copyRef.current;
    if (copy?.hydrated && loadKeyRef.current === currentKey) setContent(copy.model?.getValue() ?? copy.raw);
  }, [currentKey, preview, isMarkdown]);

  useLayoutEffect(() => {
    contentRef.current = content;
    paneShownRef.current = paneShown;
  });

  const showText = useCallback(
    (text: string, v: Version | undefined) => {
      const copy = copyRef.current;
      if (!copy || !copy.loadFileText(text, v, Date.now())) return false;
      setContent(text);
      if (v) putCachedFile(m, path, text, v, lastCheckedRef.current);
      const c = edRef.current;
      const model = c?.editor.getModel() ?? undefined;
      if (c && model) setLanguage(c.monaco, model, path);
      send({ type: 'loaded', key: currentKey });
      return true;
    },
    [m, path, currentKey, edRef, send],
  );

  /** Loads the file (again). In the background (the file changed on disk
   * while the text had no changes), typing meanwhile wins: the text stays
   * and the bar offers the change. */
  const reload = useCallback(
    async (background = false) => {
      if (session.current.kind === 'saving' || loadKeyRef.current !== currentKey) return;
      cancelRead();
      const ac = new AbortController();
      const request = { kind: 'reload' as const, controller: ac, recheck: false };
      pendingRead.current = request;
      const copy = copyRef.current;
      const baseline = copy?.fileVersion;
      const revision = copy?.revision;
      const model = copy?.model;
      const r = await loadText(m, path, ac.signal).catch((e): Loaded => ({ kind: 'error', message: errorText(e) }));
      if (pendingRead.current !== request) return;
      pendingRead.current = undefined;
      if (request.recheck)
        queueMicrotask(() => {
          if (copy && copy === copyRef.current && paneShownRef.current) void checkDiskRef.current().catch(() => {});
        });
      if (
        ac.signal.aborted ||
        loadKeyRef.current !== currentKey ||
        !copy ||
        copyRef.current !== copy ||
        copy.disposed ||
        copy.fileVersion !== baseline ||
        savingFile(copy)
      )
        return;
      noteLoaded(m, path, r);
      // Only an explicit reload may discard the edit visible at its start.
      // A clean Monaco attachment during a preview read is not a user edit.
      const edited = model ? copy.revision !== revision : copy.dirty;
      if (edited || (background && copy.dirty)) {
        if (r.kind === 'text') send({ type: 'disk', conflict: diskKey(r.version) });
        else if (r.kind === 'missing') {
          dropCachedFile(m, path);
          send({ type: 'disk' });
        }
        return;
      }
      if (r.kind === 'text') {
        if (!showText(r.text, r.version)) return;
      } else if (r.kind === 'missing') {
        dropCachedFile(m, path);
        if (!copy.hydrated && !copy.dirty) {
          send({ type: 'block', status: { kind: 'missing' } });
          return r;
        }
        if (!showText('', undefined)) return;
      } else {
        dropCachedFile(m, path);
        if (copy.dirty) {
          const text =
            r.kind === 'error'
              ? r.message
              : t(
                  r.kind === 'binary'
                    ? 'files.binary'
                    : r.kind === 'tooLarge'
                      ? 'files.tooLarge'
                      : r.kind === 'isDir'
                        ? 'files.isDir'
                        : 'files.notUtf8',
                  { name: copy.name },
                );
          useStore.getState().toast(text, undefined, undefined, 'error');
          return;
        }
        send({ type: 'block', status: r });
      }
      return r;
    },
    [m, path, currentKey, showText, session, send, cancelRead],
  );

  const saveRef = useRef<(force?: boolean) => Promise<boolean>>(async () => false);
  const reportSaveFailure = (
    err: unknown,
    copy: WorkingCopy,
    base: WorkingCopy['fileVersion'],
    revision: number,
    permitted: () => boolean,
  ) => {
    // Partial writes can only be retried over the exact draft the user saw.
    const retry =
      err instanceof FilesError && err.code === 'partial_write'
        ? {
            label: t('files.saveAgain'),
            run: () => {
              if (
                permitted() &&
                copyRef.current === copy &&
                copy.fileVersion === base &&
                copy.revision === revision &&
                loadKeyRef.current === currentKey
              )
                void saveRef.current(true);
            },
          }
        : undefined;
    saveError(err, retry);
  };
  const save = useCallback(
    async (force = false) => {
      const copy = copyRef.current;
      const model = copy?.model;
      if (locked || !copy || !model || loadKeyRef.current !== currentKey) return false;
      const previous = session.current;
      const attempt = send({ type: 'save', key: currentKey });
      if (attempt === previous || attempt.kind !== 'saving') return false;
      cancelRead();
      const base = copy.fileVersion;
      const revision = copy.revision;
      const permitted = captureMachine(m);
      try {
        return await saveCopy(copy, path, force);
      } catch (err) {
        const issue = saveIssue(err);
        const mounted = session.current === attempt && copyRef.current === copy;
        if (mounted) {
          if (issue) {
            send({
              type: 'failed',
              attempt,
              notice: issue.kind === 'changed' ? { kind: 'conflict', disk: diskKey(issue.current) } : issue,
            });
            if (!paneShownRef.current) saveConflictError(copy.name, issue.kind);
          } else {
            reportSaveFailure(err, copy, base, revision, permitted);
          }
          return false;
        }
        // Pane unmounted or switched away while saveCopy was in flight: do not
        // swallow the error while this WorkingCopy is still live at the same baseline.
        if (!copy.disposed && copy.fileVersion === base && workingCopies.get(copy.uri) === copy) {
          if (issue) saveConflictError(copy.name, issue.kind);
          else saveError(err);
        }
        return false;
      } finally {
        // A committed save already published 'loaded' through the working copy.
        if (session.current === attempt && copyRef.current === copy) send({ type: 'failed', attempt });
      }
    },
    [m, path, currentKey, locked, session, send, cancelRead],
  );
  useLayoutEffect(() => {
    saveRef.current = save;
  });
  const saveKeys = useMemo(() => saveHandlers(() => saveRef.current()), []);

  /** Lightweight stat check against disk: reloads silently if clean and changed,
   * shows conflict bar if dirty and changed, never flashes "Loading...". */
  const checkDisk = useCallback(async () => {
    const observed = session.current;
    const copy = copyRef.current;
    if (observed.kind !== 'editing' || observed.key !== currentKey || !copy || savingFile(copy)) return;
    if (pendingRead.current?.kind === 'reload') {
      pendingRead.current.recheck = true;
      return;
    }
    const ms = useStore.getState().machines[m]?.status;
    if (ms && ms !== 'ready') return;
    const baseline = copy.fileVersion;
    cancelRead();
    const controller = new AbortController();
    pendingRead.current = { kind: 'stat', controller };
    const active = () =>
      !controller.signal.aborted &&
      session.current === observed &&
      copyRef.current === copy &&
      !copy.disposed &&
      copy.fileVersion === baseline &&
      !savingFile(copy);
    let e;
    try {
      if ((await recoverFile(copy)) || !active()) return;
      [e] = await filesApi.stat(m, [path], controller.signal);
    } finally {
      if (pendingRead.current?.controller === controller) pendingRead.current = undefined;
    }
    if (!active() || !e || e.error) return;
    lastCheckedRef.current = Date.now();
    noteFile(m, path, e.exists);
    if (!e.exists) {
      dropCachedFile(m, path);
      send({ type: 'disk' });
      return;
    }
    const same = matchesDisk(baseline, e);
    if (same) touchCachedFile(m, path, lastCheckedRef.current);
    if (same || copy.dirty || observed.notice.kind === 'conflict') send({ type: 'disk', conflict: same ? undefined : diskKey(e) });
    else await reload(true);
  }, [m, path, currentKey, reload, send, session, cancelRead]);

  // Split EditorPanes and worktree DiffPanes share one file:// WorkingCopy
  // (one ITextModel, baseline and dirty state), avoiding 409 self-conflicts.
  useEffect(() => {
    let disposed = false;
    loadKeyRef.current = currentKey;

    const fileName = path.slice(path.lastIndexOf('/') + 1) || path;
    const { copy, release } = workingCopies.acquire({ uri: fileCopyUri(m, path), m, path, name: fileName }, pane);
    copyRef.current = copy;
    const offCopy = copy.subscribe((ev) => {
      if (disposed || loadKeyRef.current !== currentKey) return;
      if (ev.type === 'save-failed') {
        const issue = saveIssue(ev.error);
        if (issue) {
          if (issue.kind === 'changed') send({ type: 'disk', conflict: diskKey(issue.current) });
          else send({ type: 'saveAs' });
          if (!paneShownRef.current && copy.owners.values().next().value?.pane === pane) {
            saveConflictError(copy.name, issue.kind);
          }
        } else if (copy.owners.values().next().value?.pane === pane)
          reportSaveFailure(ev.error, copy, ev.baseline, ev.revision, captureMachine(m));
        return;
      }
      if (ev.type === 'content') {
        setDirty(copy.dirty);
        if (preview.mode === 'active' && copy.model) setContent(copy.model.getValue());
        return;
      }
      if (ev.type === 'saved' || ev.type === 'loaded' || ev.type === 'synced') {
        lastCheckedRef.current = copy.lastCheckedAt || Date.now();
        setMixed(isMixed(copy.raw));
        setDirty(copy.dirty);
        const missing = session.current.kind === 'unavailable' && session.current.status.kind === 'missing';
        if (missing || preview.mode === 'active') setContent(copy.model?.getValue() ?? copy.raw);
        if (ev.type !== 'loaded' || missing || (session.current.kind === 'editing' && session.current.notice.kind !== 'ready'))
          send({ type: 'loaded', key: currentKey });
        return;
      }
      if (ev.type === 'external-changed') {
        if (paneShownRef.current) void checkDiskRef.current().catch(() => {});
        else lastCheckedRef.current = 0;
      }
    });

    const hadDirtyCopy = copy.hydrated && copy.dirty;
    lifecycleRef.current.onBeforeLoad?.(m, pane, path, preview.mode === 'active', hadDirtyCopy);

    const finishHydrated = (revalidate: boolean) => {
      lastCheckedRef.current = copy.dirty ? 0 : copy.lastCheckedAt;
      setMixed(isMixed(copy.raw));
      setContent(copy.model?.getValue() ?? copy.raw);
      setDirty(copy.dirty);
      send({ type: 'loaded', key: currentKey });
      if (revalidate) void checkDisk().catch(() => {});
    };

    let releaseLoad: (() => void) | undefined;
    if (copy.hydrated) {
      finishHydrated(copy.dirty || Date.now() - copy.lastCheckedAt >= REVALIDATE_MS);
    } else {
      const cached = getCachedFile(m, path);
      if (cached) {
        noteFile(m, path, true);
        copy.initializeFileText(cached.text, cached.version, cached.verifiedAt);
        finishHydrated(Date.now() - cached.verifiedAt >= REVALIDATE_MS);
      } else {
        send({ type: 'block', status: { kind: 'loading' } });
        setDirty(false);
        setMixed(false);
        setContent('');
        const acquired = acquireLoad(m, path);
        releaseLoad = acquired.release;
        void acquired.promise
          .catch((e): Loaded => ({ kind: 'error', message: errorText(e) }))
          .then((first) => {
            if (disposed || acquired.signal.aborted) return;
            if (copy.hydrated || copy.dirty) {
              finishHydrated(false);
              return;
            }
            noteLoaded(m, path, first);
            if (first.kind === 'text') {
              const now = Date.now();
              putCachedFile(m, path, first.text, first.version, now);
              copy.initializeFileText(first.text, first.version, now);
              finishHydrated(false);
            } else {
              dropCachedFile(m, path);
              send({ type: 'block', status: first });
            }
          })
          .finally(() => {
            acquired.release();
            releaseLoad = undefined;
          });
      }
    }

    return () => {
      disposed = true;
      releaseLoad?.();
      cancelRead();
      loadKeyRef.current = '';
      offCopy();
      lifecycleRef.current.onBeforeCleanup?.(m, pane, path, preview.mode !== 'unseen');
      // Dispose this pane's Monaco view (preserving viewState; WorkingCopy owns the shared model).
      editorCleanupRef.current?.();
      editorCleanupRef.current = undefined;
      if (copyRef.current === copy) copyRef.current = undefined;
      release();
    };
  }, [m, pane, path, currentKey, preview, checkDisk, retry, editorCleanupRef, lifecycleRef, session, send, cancelRead]);

  // When a kept hidden tab becomes visible again, silently check disk if stale.
  const wasShownRef = useRef(paneShown);
  useEffect(() => {
    const becameShown = paneShown && !wasShownRef.current;
    wasShownRef.current = paneShown;
    if (becameShown && isTextReady && Date.now() - lastCheckedRef.current >= REVALIDATE_MS) {
      void checkDisk().catch(() => {});
    }
  }, [paneShown, isTextReady, checkDisk]);

  // When the pane's machine returns from offline/reboot/disable, reload an
  // editor stuck on an error or stale in-flight load (keeping saved view
  // state and unsaved edits) or check disk state immediately if already open.
  const checkDiskRef: RefObject<() => Promise<void>> = useRef(checkDisk);
  useLayoutEffect(() => {
    checkDiskRef.current = checkDisk;
  });
  // A disconnect and reconnect can land in the same React render. Observe
  // the same transitions as the cache, including that intermediate disconnect.
  useEffect(() => {
    let phase: 'idle' | 'queued' | 'closed' = 'idle';
    const off = observeFileConnection(m, () => {
      cancelRead();
      lastCheckedRef.current = 0;
      if (phase !== 'idle' || useStore.getState().machines[m]?.status !== 'ready') return;
      // Finish invalidating old reads (including pending write receipts)
      // before starting any reads for the new connection.
      phase = 'queued';
      queueMicrotask(() => {
        if (phase === 'closed') return;
        phase = 'idle';
        if (useStore.getState().machines[m]?.status !== 'ready') return;
        const current = session.current;
        if (current.kind === 'unavailable' && (current.status.kind === 'error' || current.status.kind === 'loading')) {
          send({ type: 'block', status: { kind: 'loading' } });
          setRetry((n) => n + 1);
        } else if (current.kind === 'editing' && paneShownRef.current) {
          void checkDiskRef.current().catch(() => {});
        }
      });
    });
    return () => {
      phase = 'closed';
      off();
    };
  }, [m, path, send, session, cancelRead]);

  // Only visible editors follow changes. A hidden tab revalidates on return.
  useEffect(() => {
    if (!paneShown || !isTextReady) return;
    let live = true;
    const unfollow = followFile(
      m,
      path,
      (s) => {
        const v = copyRef.current?.fileVersion;
        const same = matchesDisk(v, s);
        const current = session.current;
        if (live && (!same || (current.kind === 'editing' && current.notice.kind === 'conflict'))) void checkDisk().catch(() => {});
      },
      { immediateOnPoll: true, notifyGone: true },
    );
    return () => {
      live = false;
      unfollow();
    };
  }, [paneShown, isTextReady, checkDisk, m, path, session]);

  /** Transitions a cold 404 (`missing`) pane into an empty editable buffer so
   * the user can write and save a new file on disk. */
  const createMissing = useCallback(() => {
    if (locked || loadKeyRef.current !== currentKey) return false;
    const copy = copyRef.current;
    if (!copy || session.current.kind !== 'unavailable' || session.current.status.kind !== 'missing') return false;
    cancelRead();
    return copy.initializeFileText('', undefined, Date.now());
  }, [currentKey, locked, session, cancelRead]);

  return {
    status,
    onEditorError: (message: string) => send({ type: 'block', status: { kind: 'error', message } }),
    content,
    setContent,
    mixed,
    dirty,
    saving,
    locked,
    isTextReady,
    copyRef,
    loadKeyRef,
    contentRef,
    paneShownRef,
    reload,
    createMissing,
    save,
    saveKeys,
    dismissConflict: (disk?: string) => send({ type: 'dismiss', disk }),
  };
}
