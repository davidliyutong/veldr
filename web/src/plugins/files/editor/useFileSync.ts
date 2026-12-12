// File data lifecycle, caching/hydration, save/reload/conflict handling,
// hidden-tab revalidation, machine recovery, and file-watch/polling sync
// for the file explorer's editor pane (EditorPane.tsx).

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { fileCopyUri, workingCopies, type WorkingCopy } from '../../../editor/workingCopy';
import { isMixed, restoreEols, type MixedLineEndings } from '../../../eol';
import { t } from '../../../i18n';
import { REVALIDATE_MS } from '../../../lib/files';
import { useStore } from '../../../state/store';
import type { PaneViewProps } from '../../api';
import { setLanguage, type TextModel } from '../../monaco';
import { saveHandlers } from '../../saveKey';
import { ConflictError, errorText, FilesError, filesApi } from '../api';
import { dropCachedFile, dropInflightFile, getCachedFile, putCachedFile, touchCachedFile } from '../fileCache';
import { followFile, noteFile, notifyFileActivity } from '../gone';
import { movedTo } from '../moved';
import { keepEditor } from '../ops';
import {
  acquireLoad,
  applyText,
  BOM,
  diskKey,
  loadText,
  noteLoaded,
  type EditorInstance,
  type EditorStatus,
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
  initialCopy: WorkingCopy | undefined;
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
  initialCopy,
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
  const copyRef = useRef<WorkingCopy | undefined>(undefined);

  // Hydrate synchronously from live/retained WorkingCopy or fileCache so switching
  // back to an opened file tab NEVER flashes "Loading..." even if remounted.
  const initialHydrated = initialCopy?.hydrated ? initialCopy : undefined;
  const initialCached = initialHydrated ? undefined : getCachedFile(m, path);
  const [status, setStatus] = useState<EditorStatus>(() => (initialHydrated || initialCached ? { kind: 'ready' } : { kind: 'loading' }));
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
  const [saving, setSaving] = useState(false);
  const statusRef = useRef(status);
  const dirtyRef = useRef(dirty);
  const savingRef = useRef(false);
  const eolModeRef = useRef(eolMode);
  const contentRef = useRef(content);
  const paneShownRef = useRef(paneShown);

  /** The (m, pane, path) key whose text and mdMode are synced and ready for Effect 2. */
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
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

  const showText = useCallback(
    (text: string, v: Version | undefined) => {
      const copy = copyRef.current;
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
        applyText(c.monaco, model, text, shownRef.current === model || !!copy?.hydrated);
        setLanguage(c.monaco, model, path);
      }
      shownRef.current = model;
      const nextSavedAt = model?.getAlternativeVersionId() ?? copy?.model?.getAlternativeVersionId() ?? 0;
      savedAtRef.current = nextSavedAt;
      setDirty(false);
      copy?.markLoaded({ raw: text, fileVersion: v, savedAt: nextSavedAt, checkedAt: lastCheckedRef.current });
      setStatus({ kind: 'ready' });
      setLoadedKey(currentKey);
    },
    [m, path, currentKey, edRef],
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
          const copy = copyRef.current;
          edited = dirtyRef.current || !!copy?.dirty || (!!nowModel && nowModel.getAlternativeVersionId() !== savedAtRef.current);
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
      const copy = copyRef.current;
      const e = edRef.current?.editor;
      const model = e?.getModel() ?? copy?.model;
      if (!model) return false;
      const currentValue = model.getValue();
      const baseRaw = copy?.raw ?? rawRef.current;
      const baseVersion = copy?.fileVersion ?? versionRef.current;
      const body = eolMode === 'keep' ? restoreEols(baseRaw, currentValue) : currentValue;
      const wroteBom = !!(baseVersion?.bom ?? bomRef.current);
      const text = (wroteBom ? BOM : '') + body;
      const at = model.getAlternativeVersionId();
      savingRef.current = true;
      setSaving(true);
      try {
        const r = await filesApi.write(m, path, text, force ? 'force' : (baseVersion ?? 'new'));
        noteFile(m, path, true);
        notifyFileActivity(m, path, true);
        const nextVersion = r.entry ? { size: r.entry.size, mtime: r.entry.mtime, bom: wroteBom } : baseVersion;
        const now = Date.now();
        if (nextVersion) putCachedFile(m, path, body, nextVersion, now);
        copy?.markSaved({ raw: body, savedAt: at, fileVersion: nextVersion, checkedAt: now });
        if (loadKeyRef.current !== currentKey) return true;
        if (nextVersion) versionRef.current = nextVersion;
        rawRef.current = body;
        lastCheckedRef.current = now;
        setMixed(isMixed(body));
        dismissedRef.current = undefined;
        savedAtRef.current = at;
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

  // Effect 1: Resource-level WorkingCopy lifecycle per (m, pane, path).
  // Split EditorPanes and worktree DiffPanes share one file:// WorkingCopy
  // (one ITextModel, baseline and dirty state), avoiding 409 self-conflicts.
  useEffect(() => {
    let disposed = false;
    loadKeyRef.current = currentKey;
    savingRef.current = false;
    setSaving(false);
    shownRef.current = undefined;

    const fileName = path.slice(path.lastIndexOf('/') + 1) || path;
    const copy = workingCopies.acquire({ uri: fileCopyUri(m, path), kind: 'file', m, path, name: fileName }, pane);
    copyRef.current = copy;
    const keepEol = () => eolModeRef.current === 'keep';
    const backgroundSave = async (force = false): Promise<boolean> => {
      const model = copy.model;
      if (!model) return false;
      const at = model.getAlternativeVersionId();
      const base = copy.fileVersion;
      const loaded = copy.raw;
      const currentValue = model.getValue();
      const body = keepEol() ? restoreEols(loaded, currentValue) : currentValue;
      const wroteBom = !!base?.bom;
      const atPath = movedTo(m, copy.path) ?? copy.path;
      try {
        const r = await filesApi.write(m, atPath, (wroteBom ? BOM : '') + body, force ? 'force' : (base ?? 'new'));
        noteFile(m, atPath, true);
        notifyFileActivity(m, atPath, true);
        const nextVer = r.entry ? { size: r.entry.size, mtime: r.entry.mtime, bom: wroteBom } : base;
        const now = Date.now();
        if (nextVer) putCachedFile(m, atPath, body, nextVer, now);
        copy.markSaved({ raw: body, savedAt: at, fileVersion: nextVer, checkedAt: now });
        return true;
      } catch (err) {
        useStore.getState().toast(t('files.saveFailed', { error: errorText(err) }), undefined, undefined, 'error');
        return false;
      }
    };
    copy.setSaveAdapter((force) => saveRef.current(force));

    const offCopy = copy.subscribe((ev) => {
      if (disposed || loadKeyRef.current !== currentKey) return;
      if (ev.type === 'content') {
        setDirty(copy.dirty);
        if (isMarkdown && copy.model) setContent(copy.model.getValue());
        return;
      }
      if (ev.type === 'saved' || ev.type === 'loaded' || ev.type === 'synced') {
        versionRef.current = copy.fileVersion;
        bomRef.current = !!copy.fileVersion?.bom;
        rawRef.current = copy.raw;
        savedAtRef.current = copy.savedAt;
        lastCheckedRef.current = copy.lastCheckedAt || Date.now();
        dismissedRef.current = undefined;
        setMixed(isMixed(copy.raw));
        setDirty(copy.dirty);
        if (isMarkdown) setContent(copy.model ? copy.model.getValue() : copy.raw);
        if (statusRef.current.kind === 'conflict' || ev.type === 'saved' || ev.type === 'synced') {
          setStatus({ kind: 'ready' });
        }
        return;
      }
      if (ev.type === 'external-changed') {
        if (paneShownRef.current) void checkDiskRef.current().catch(() => {});
        else lastCheckedRef.current = 0;
      }
    });

    const hadDirtyCopy = copy.hydrated && copy.dirty;
    lifecycleRef.current.onBeforeLoad?.(m, pane, path, isMarkdown, hadDirtyCopy);

    const finishHydrated = (text: string, v: Version | undefined, isDirty: boolean, savedVer: number, revalidate: boolean) => {
      versionRef.current = v;
      bomRef.current = !!v?.bom;
      rawRef.current = text;
      savedAtRef.current = savedVer;
      dismissedRef.current = undefined;
      setMixed(isMixed(text));
      setContent(copy.model ? copy.model.getValue() : text);
      setDirty(isDirty);
      setStatus({ kind: 'ready' });
      setLoadedKey(currentKey);
      if (revalidate) {
        void checkDisk().catch(() => {});
      }
    };

    let releaseLoad: (() => void) | undefined;
    if (copy.hydrated) {
      lastCheckedRef.current = copy.dirty ? 0 : copy.lastCheckedAt;
      const stale = copy.dirty || Date.now() - copy.lastCheckedAt >= REVALIDATE_MS;
      finishHydrated(copy.raw, copy.fileVersion, copy.dirty, copy.savedAt, stale);
    } else {
      const cached = getCachedFile(m, path);
      if (cached) {
        noteFile(m, path, true);
        lastCheckedRef.current = cached.verifiedAt;
        copy.markLoaded({ raw: cached.text, fileVersion: cached.version, checkedAt: cached.verifiedAt });
        const stale = Date.now() - cached.verifiedAt >= REVALIDATE_MS;
        finishHydrated(cached.text, cached.version, false, copy.savedAt, stale);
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
              const now = Date.now();
              lastCheckedRef.current = now;
              putCachedFile(m, path, first.text, first.version, now);
              if (!copy.dirty) copy.markLoaded({ raw: first.text, fileVersion: first.version, checkedAt: now });
              finishHydrated(copy.raw, copy.fileVersion, copy.dirty, copy.savedAt, false);
            } else if (first.kind === 'missing') {
              dropCachedFile(m, path);
              const now = Date.now();
              lastCheckedRef.current = now;
              if (!copy.dirty) copy.markLoaded({ raw: '', fileVersion: undefined, checkedAt: now });
              finishHydrated(copy.raw, copy.fileVersion, copy.dirty, copy.savedAt, false);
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
      offCopy();
      lifecycleRef.current.onBeforeCleanup?.(m, pane, path, isMarkdown);
      // Dispose this pane's Monaco view (preserving viewState; WorkingCopy owns the shared model).
      editorCleanupRef.current?.();
      editorCleanupRef.current = undefined;
      if (copy.holders.size <= 1) copy.setSaveAdapter(backgroundSave);
      if (copyRef.current === copy) copyRef.current = undefined;
      workingCopies.release(copy.uri, m, pane);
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
  // watch of the file once it settled (gone.ts followFile), and where the hub
  // does not watch it (an older node, a network file system, or over limit),
  // checked by gone.ts's single shared batched fallback poller without a
  // duplicate per-pane stat timer.
  useEffect(() => {
    if (!paneShown || !isTextReady) return;
    let live = true;
    const unfollow = followFile(
      m,
      path,
      (s) => {
        const v = versionRef.current;
        const same = v ? s.exists && s.size === v.size && s.mtime === v.mtime : !s.exists;
        if (live && (!same || statusRef.current.kind === 'conflict')) void checkDisk().catch(() => {});
      },
      { immediateOnPoll: true, notifyGone: true },
    );
    return () => {
      live = false;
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
    copyRef,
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
