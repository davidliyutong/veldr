// File data lifecycle, caching/hydration, save/reload/conflict handling,
// hidden-tab revalidation, machine recovery, and file-watch/polling sync
// for the file explorer's editor pane (EditorPane.tsx).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { isMixed, restoreEols, type MixedLineEndings } from '../../../eol';
import { t } from '../../../i18n';
import { useStore } from '../../../state/store';
import { keepEdit, takeEdit, useUnsaved } from '../../../unsaved';
import type { PaneViewProps } from '../../api';
import { setLanguage, type TextModel } from '../../monaco';
import { saveHandlers } from '../../saveKey';
import { ConflictError, errorText, FilesError, filesApi } from '../api';
import { dropCachedFile, dropInflightFile, getCachedFile, putCachedFile, REVALIDATE_MS, touchCachedFile } from '../fileCache';
import { followFile, isPushed, noteFile, onPushChange } from '../gone';
import { sameFile } from '../moved';
import { keepEditor } from '../ops';
import { startPolling } from '../poller';
import {
  acquireLoad,
  applyText,
  BOM,
  CHECK_MS,
  diskKey,
  loadText,
  noteLoaded,
  type EditorInstance,
  type EditorStatus,
  type KeptText,
  type Loaded,
  type Version,
} from './model';

export interface FileLifecycleCallbacks {
  onBeforeLoad?: (m: string, pane: string, path: string, isMarkdown: boolean, hasKept: boolean) => void;
  onBeforeCleanup?: (m: string, pane: string, path: string, isMarkdown: boolean) => void;
}

export interface UseFileSyncOptions {
  m: string;
  pane: string;
  view: PaneViewProps['view'];
  path: string;
  currentKey: string;
  isMarkdown: boolean;
  paneShown: boolean;
  viewOnly: boolean;
  eolMode: MixedLineEndings;
  initialKept: KeptText | undefined;
  edRef: RefObject<EditorInstance | undefined>;
  editorCleanupRef: RefObject<(() => void) | undefined>;
  lifecycleRef: RefObject<FileLifecycleCallbacks>;
}

export function useFileSync({
  m,
  pane,
  view,
  path,
  currentKey,
  isMarkdown,
  paneShown,
  viewOnly,
  eolMode,
  initialKept,
  edRef,
  editorCleanupRef,
  lifecycleRef,
}: UseFileSyncOptions) {
  const [mixed, setMixed] = useState(false);
  /** The text as loaded or saved, whose line endings a save keeps. */
  const rawRef = useRef('');
  const locked = viewOnly || (mixed && eolMode === 'readOnly');
  /** The version on disk the text was loaded or saved as; undefined for a
   * file not there yet. */
  const versionRef = useRef<Version | undefined>(undefined);
  const savedAtRef = useRef(0);
  const lastCheckedRef = useRef(0);

  // Hydrate synchronously from kept unsaved edit or fileCache so switching back
  // to an opened file tab NEVER flashes "Loading..." even if the component remounted.
  const initialCached = initialKept ? undefined : getCachedFile(m, path);
  const [status, setStatus] = useState<EditorStatus>(() => (initialKept || initialCached ? { kind: 'ready' } : { kind: 'loading' }));
  const [content, setContent] = useState<string>(() =>
    initialKept ? initialKept.model.getValue() : initialCached ? initialCached.text : '',
  );
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const statusRef = useRef(status);
  const dirtyRef = useRef(dirty);
  const savingRef = useRef(false);
  const eolModeRef = useRef(eolMode);
  const contentRef = useRef(content);
  const paneShownRef = useRef(paneShown);

  /** The (m, pane, path) key whose text and mdMode are synced and ready for Effect 2. */
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const pendingKeptRef = useRef<KeptText | undefined>(undefined);
  const loadKeyRef = useRef('');
  const [retry, setRetry] = useState(0);
  const machineStatus = useStore((s) => s.machines[m]?.status);
  const prevMachineRef = useRef({ m, status: machineStatus });

  /** The model a text was shown in: the next text is an edit of it. */
  const shownRef = useRef<TextModel | undefined>(undefined);
  /** The file starts with a byte order mark, which a save writes back. */
  const bomRef = useRef(false);
  /** The state on disk Keep Editing dismissed (diskKey): the bar comes back
   * only for a newer change. */
  const dismissedRef = useRef<string | undefined>(undefined);
  const reloadAbortRef = useRef<AbortController | undefined>(undefined);

  useLayoutEffect(() => {
    statusRef.current = status;
    dirtyRef.current = dirty;
    eolModeRef.current = eolMode;
    contentRef.current = content;
    paneShownRef.current = paneShown;
  });

  const markClean = useCallback(() => {
    const e = edRef.current?.editor;
    savedAtRef.current = e?.getModel()?.getAlternativeVersionId() ?? 0;
    setDirty(false);
  }, [edRef]);

  const showText = useCallback(
    (text: string, v: Version | undefined) => {
      const droppedKept = pendingKeptRef.current;
      pendingKeptRef.current = undefined;
      droppedKept?.dispose();
      versionRef.current = v;
      bomRef.current = !!v?.bom;
      rawRef.current = text;
      lastCheckedRef.current = Date.now();
      setMixed(isMixed(text));
      setContent(text);
      dismissedRef.current = undefined;
      if (v) putCachedFile(m, path, text, v, lastCheckedRef.current);
      const c = edRef.current;
      const model = c?.editor.getModel() ?? undefined;
      if (c && model) {
        applyText(c.monaco, model, text, shownRef.current === model);
        setLanguage(c.monaco, model, path);
      }
      shownRef.current = model;
      markClean();
      setStatus({ kind: 'ready' });
      setLoadedKey(currentKey);
    },
    [m, path, currentKey, edRef, markClean],
  );

  /** Loads the file (again). In the background (the file changed on disk
   * while the text had no changes), typing meanwhile wins: the text stays
   * and the bar offers the change. */
  const reload = useCallback(
    async (background = false) => {
      reloadAbortRef.current?.abort();
      const ac = new AbortController();
      reloadAbortRef.current = ac;
      const model = background ? edRef.current?.editor.getModel() : undefined;
      const at = model?.getVersionId();
      const r = await loadText(m, path, ac.signal).catch((e): Loaded => ({ kind: 'error', message: errorText(e) }));
      if (reloadAbortRef.current === ac) reloadAbortRef.current = undefined;
      if (ac.signal.aborted || loadKeyRef.current !== currentKey) return r;
      noteLoaded(m, path, r);
      if (background) {
        if (savingRef.current) return r;
        const nowModel = edRef.current?.editor.getModel();
        let edited = false;
        if (model) {
          if (nowModel !== model) return r; // closed meanwhile
          edited = model.getVersionId() !== at;
        } else {
          edited =
            dirtyRef.current ||
            (!!nowModel && nowModel.getAlternativeVersionId() !== savedAtRef.current) ||
            (!!pendingKeptRef.current && pendingKeptRef.current.model.getAlternativeVersionId() !== pendingKeptRef.current.savedAt);
        }
        if (edited) {
          if (r.kind === 'text' || r.kind === 'missing') {
            const disk = r.kind === 'text' ? diskKey({ exists: true, ...r.version }) : 'gone';
            if (disk !== dismissedRef.current) setStatus({ kind: 'conflict', removed: r.kind === 'missing', disk });
          }
          return r;
        }
      }
      if (r.kind === 'text') showText(r.text, r.version);
      else if (r.kind === 'missing') {
        dropCachedFile(m, path);
        showText('', undefined);
      } else {
        dropCachedFile(m, path);
        setStatus(r);
      }
      return r;
    },
    [m, path, currentKey, edRef, showText],
  );

  const saveRef = useRef<(force?: boolean) => Promise<boolean>>(async () => false);
  const save = useCallback(
    async (force = false) => {
      if (savingRef.current || locked) return false;
      const e = edRef.current?.editor;
      const model = e?.getModel() ?? pendingKeptRef.current?.model;
      if (!model) return false;
      const currentValue = model.getValue();
      const body = eolMode === 'keep' ? restoreEols(rawRef.current, currentValue) : currentValue;
      const wroteBom = bomRef.current;
      const text = (wroteBom ? BOM : '') + body;
      const at = model.getAlternativeVersionId();
      savingRef.current = true;
      setSaving(true);
      try {
        const r = await filesApi.write(m, path, text, force ? 'force' : (versionRef.current ?? 'new'));
        noteFile(m, path, true);
        const nextVersion = r.entry ? { size: r.entry.size, mtime: r.entry.mtime, bom: wroteBom } : undefined;
        const now = Date.now();
        if (nextVersion) putCachedFile(m, path, body, nextVersion, now);
        if (loadKeyRef.current !== currentKey) return true;
        if (nextVersion) versionRef.current = nextVersion;
        rawRef.current = body;
        lastCheckedRef.current = now;
        if (!nextVersion && versionRef.current) putCachedFile(m, path, body, versionRef.current, now);
        setMixed(isMixed(body));
        dismissedRef.current = undefined;
        savedAtRef.current = at;
        if (pendingKeptRef.current?.model === model) {
          pendingKeptRef.current.savedAt = at;
          pendingKeptRef.current.version = versionRef.current;
          pendingKeptRef.current.raw = body;
        }
        setDirty(model.getAlternativeVersionId() !== at);
        setStatus({ kind: 'ready' });
        return true;
      } catch (err) {
        if (loadKeyRef.current !== currentKey) return false;
        if (err instanceof ConflictError) setStatus({ kind: 'conflict', removed: !err.current.exists, disk: diskKey(err.current) });
        else {
          // A write that stopped partway changed the file: saving again
          // overwrites it, whatever it holds now.
          const again =
            err instanceof FilesError && err.code === 'partial_write'
              ? { label: t('files.saveAgain'), run: () => void saveRef.current(true) }
              : undefined;
          useStore.getState().toast(t('files.saveFailed', { error: errorText(err) }), again, undefined, 'error');
        }
        return false;
      } finally {
        if (loadKeyRef.current === currentKey) {
          savingRef.current = false;
          setSaving(false);
        }
      }
    },
    [m, path, currentKey, locked, eolMode, edRef],
  );
  useLayoutEffect(() => {
    saveRef.current = save;
  });
  const saveKeys = useMemo(() => saveHandlers(() => saveRef.current()), []);

  // The first edit keeps a preview open, as in VS Code.
  useEffect(() => {
    if (dirty && view.preview === true) keepEditor(m, pane);
  }, [dirty, view.preview, m, pane]);
  // Closing the pane with changes not saved asks first (unsaved.ts).
  useUnsaved(m, pane, dirty, path.slice(path.lastIndexOf('/') + 1) || path, () => saveRef.current());

  /** Lightweight stat check against disk: reloads silently if clean and changed,
   * shows conflict bar if dirty and changed, never flashes "Loading...". */
  const checkDisk = useCallback(async () => {
    if (savingRef.current) return;
    const ms = useStore.getState().machines[m]?.status;
    if (ms && ms !== 'ready') return;
    const [e] = await filesApi.stat(m, [path]);
    if (loadKeyRef.current !== currentKey) return;
    if (!e || e.error) return;
    lastCheckedRef.current = Date.now();
    noteFile(m, path, e.exists);
    const v = versionRef.current;
    const same = v ? e.exists && e.size === v.size && e.mtime === v.mtime : !e.exists;
    const now = statusRef.current;
    const disk = diskKey(e);
    if (now.kind === 'conflict') {
      if (same) {
        touchCachedFile(m, path, lastCheckedRef.current);
        setStatus({ kind: 'ready' });
      } else if (now.disk !== disk) setStatus({ kind: 'conflict', removed: !e.exists, disk });
      return;
    }
    if (same) {
      touchCachedFile(m, path, lastCheckedRef.current);
      return;
    }
    if (dirtyRef.current) {
      if (disk !== dismissedRef.current) setStatus({ kind: 'conflict', removed: !e.exists, disk });
    } else if (e.exists) {
      await reload(true);
    } else {
      dropCachedFile(m, path);
    }
  }, [m, path, currentKey, reload]);

  // Effect 1: File data lifecycle per (m, pane, path).
  // Hydrates instantaneously from kept unsaved edit or fileCache (no repeated
  // "Loading..."), and falls back to a single-RTT loadText only on cold open.
  useEffect(() => {
    let disposed = false;
    loadKeyRef.current = currentKey;
    savingRef.current = false;
    setSaving(false);
    pendingKeptRef.current = undefined;
    shownRef.current = undefined;

    // Text kept for the file before the explorer renamed or moved it is its own.
    const kept = takeEdit<KeptText>(m, pane, (k) => sameFile(m, k.path, path));
    lifecycleRef.current.onBeforeLoad?.(m, pane, path, isMarkdown, !!kept);

    const finishHydrated = (text: string, v: Version | undefined, isDirty: boolean, savedVer: number, revalidate: boolean) => {
      versionRef.current = v;
      bomRef.current = !!v?.bom;
      rawRef.current = text;
      savedAtRef.current = savedVer;
      dismissedRef.current = undefined;
      setMixed(isMixed(text));
      setContent(kept ? kept.model.getValue() : text);
      setDirty(isDirty);
      setStatus({ kind: 'ready' });
      setLoadedKey(currentKey);
      if (revalidate) {
        void checkDisk().catch(() => {});
      }
    };

    let releaseLoad: (() => void) | undefined;
    if (kept) {
      pendingKeptRef.current = kept;
      lastCheckedRef.current = 0;
      finishHydrated(kept.raw, kept.version, kept.model.getAlternativeVersionId() !== kept.savedAt, kept.savedAt, true);
    } else {
      const cached = getCachedFile(m, path);
      if (cached) {
        noteFile(m, path, true);
        lastCheckedRef.current = cached.verifiedAt;
        const stale = Date.now() - cached.verifiedAt >= REVALIDATE_MS;
        finishHydrated(cached.text, cached.version, false, 0, stale);
      } else {
        rawRef.current = '';
        setLoadedKey(null);
        setStatus({ kind: 'loading' });
        setDirty(false);
        setContent('');
        const acquired = acquireLoad(m, path);
        releaseLoad = acquired.release;
        void acquired.promise
          .catch((e): Loaded => ({ kind: 'error', message: errorText(e) }))
          .then((first) => {
            if (disposed) return;
            noteLoaded(m, path, first);
            if (first.kind === 'text') {
              lastCheckedRef.current = Date.now();
              putCachedFile(m, path, first.text, first.version, lastCheckedRef.current);
              finishHydrated(first.text, first.version, false, 0, false);
            } else if (first.kind === 'missing') {
              dropCachedFile(m, path);
              lastCheckedRef.current = Date.now();
              finishHydrated('', undefined, false, 0, false);
            } else {
              dropCachedFile(m, path);
              setLoadedKey(null);
              setStatus(first);
            }
          });
      }
    }

    return () => {
      disposed = true;
      releaseLoad?.();
      reloadAbortRef.current?.abort();
      reloadAbortRef.current = undefined;
      loadKeyRef.current = '';
      savingRef.current = false;
      lifecycleRef.current.onBeforeCleanup?.(m, pane, path, isMarkdown);
      // Dispose Monaco if mounted, preserving viewState and any unsaved model.
      editorCleanupRef.current?.();
      editorCleanupRef.current = undefined;
      // If a kept edit was taken but Monaco had not mounted yet (e.g. quick unmount),
      // put it back so unsaved text is never lost (or dispose if already saved clean).
      const unmountedKept = pendingKeptRef.current;
      pendingKeptRef.current = undefined;
      if (unmountedKept) {
        if (unmountedKept.model.getAlternativeVersionId() === unmountedKept.savedAt) unmountedKept.dispose();
        else keepEdit<KeptText>(m, pane, unmountedKept);
      }
    };
  }, [m, pane, path, currentKey, isMarkdown, checkDisk, retry, editorCleanupRef, lifecycleRef]);

  const isCurrentLoaded = loadedKey === currentKey;
  const isTextReady = isCurrentLoaded && (status.kind === 'ready' || status.kind === 'conflict');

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
  const checkDiskRef = useRef(checkDisk);
  useLayoutEffect(() => {
    checkDiskRef.current = checkDisk;
  });
  useEffect(() => {
    const prev = prevMachineRef.current;
    prevMachineRef.current = { m, status: machineStatus };
    if (prev.m !== m || prev.status === 'ready' || machineStatus !== 'ready') return;
    if (statusRef.current.kind === 'error' || statusRef.current.kind === 'loading') {
      dropInflightFile(m, path);
      setStatus({ kind: 'loading' });
      setRetry((n) => n + 1);
    } else if (statusRef.current.kind === 'ready' || statusRef.current.kind === 'conflict') {
      if (paneShownRef.current) void checkDiskRef.current().catch(() => {});
      else lastCheckedRef.current = 0;
    }
  }, [m, path, machineStatus]);

  // A change on disk, followed only while this pane is visible on screen
  // (hidden kept tabs revalidate once when shown again): told by the hub's
  // watch of the file once it settled (gone.ts followFile), which then
  // takes the place of the pane's own polling; polled where the hub does
  // not watch it (a node of an earlier release, a network file system).
  useEffect(() => {
    if (!paneShown || !isTextReady) return;
    let live = true;
    let stopPoll: (() => void) | undefined;
    const syncFallback = () => {
      const pushed = isPushed(m, path);
      if (pushed && stopPoll) {
        stopPoll();
        stopPoll = undefined;
      } else if (!pushed && !stopPoll && live) {
        stopPoll = startPolling(CHECK_MS, async () => {
          if (live && !isPushed(m, path)) await checkDisk();
        });
      }
    };
    const unfollow = followFile(m, path, (s) => {
      const v = versionRef.current;
      const same = v ? s.exists && s.size === v.size && s.mtime === v.mtime : !s.exists;
      if (live && !same) void checkDisk().catch(() => {});
    });
    const unsubPush = onPushChange(syncFallback);
    syncFallback();
    return () => {
      live = false;
      unsubPush();
      stopPoll?.();
      stopPoll = undefined;
      unfollow();
    };
  }, [paneShown, isTextReady, checkDisk, m, path]);

  const dismissConflict = useCallback((disk: string | undefined) => {
    dismissedRef.current = disk;
    setStatus({ kind: 'ready' });
  }, []);

  return {
    status,
    setStatus,
    content,
    setContent,
    mixed,
    dirty,
    setDirty,
    saving,
    locked,
    loadedKey,
    isCurrentLoaded,
    isTextReady,
    versionRef,
    savedAtRef,
    rawRef,
    shownRef,
    pendingKeptRef,
    loadKeyRef,
    eolModeRef,
    contentRef,
    paneShownRef,
    reload,
    save,
    saveKeys,
    dismissConflict,
  };
}
