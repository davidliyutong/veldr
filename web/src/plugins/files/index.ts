// The file explorer (docs/features/28-file-explorer.md): lightweight eager
// shell providing frame-0 FileOpenerService while keeping heavy UI (Monaco,
// FilesPanel, EditorPane, ComparePane, ScratchPane, PropertiesDialog), file
// watching (gone.ts), and explorer/decorations/quickDiff services strictly lazy.
import { createElement, lazy, Suspense, useCallback, useEffect, useSyncExternalStore } from 'react';
import { FileDiff, FilePen, Files, StickyNote } from 'lucide-react';
import { storage } from '../../brand';
import { t } from '../../i18n';
import type { PluginView } from '../../workbench/layout';
import { avExt } from '../../terminal/links';
import { isStandalonePage } from '../../windowMode';
import { NewTabGroup, type PaneViewProps, type PluginDef } from '../api';
import {
  activateByEvent,
  FileDecorationsService,
  FileExplorerService,
  FileOpenerService,
  FileWatchService,
  QuickDiffService,
  toDisposable,
  useService,
  type PluginContext,
} from '../platform';
import { onStartupFinished } from '../registry';
import { attachExplorerOps, fallbackOpenFileMenu, fileOpenerApi, getExplorerOps, setExplorerLoader, setExplorerReady } from './opener';
// Register local browser overrides for files.followFocus / files.showHidden before FilesPanel loads.
import './overrides';
import { COMPARE_VIEW, compareTitle, EDITOR_VIEW, FILES_PLUGIN, SCRATCH_KIND, SCRATCH_STORAGE } from './view';

const baseName = (p: string): string => {
  const s = p.replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i < 0 ? s : s.slice(i + 1) || '/';
};

const parentOf = (p: string): string => {
  const s = p.replace(/\/+$/, '');
  const i = s.lastIndexOf('/');
  return i <= 0 ? '/' : s.slice(0, i);
};

const pathOf = (v: PluginView) => (typeof v.path === 'string' ? v.path : '');

// Runtime state scoped to the active PluginContext so deactivation resets cleanly.
let activeCtx: PluginContext | undefined;
let watchLoading: Promise<void> | undefined;
let explorerLoading: Promise<void> | undefined;
let activeWatchMessage: ((m: string, data: unknown) => void) | undefined;
let bufferedWatch: Array<{ m: string; data: unknown }> = [];
let explorerLoaded = false;
let scratchFollower: (() => void) | undefined;
const explorerListeners = new Set<() => void>();

function setExplorerLoaded(next: boolean) {
  if (explorerLoaded === next) return;
  explorerLoaded = next;
  for (const fn of [...explorerListeners]) fn();
}

function subscribeExplorerLoaded(fn: () => void): () => void {
  explorerListeners.add(fn);
  return () => {
    explorerListeners.delete(fn);
  };
}

function ensureScratchFollow(sc: { followScratches(): () => void }) {
  if (scratchFollower) return;
  scratchFollower = sc.followScratches();
}

function loadWatch(ctx: PluginContext): Promise<void> {
  if (activeCtx !== ctx) return Promise.resolve();
  if (activeWatchMessage) return Promise.resolve();
  watchLoading ??= import('./gone')
    .then((gone) => {
      if (activeCtx !== ctx) return;
      activeWatchMessage = gone.watchMessage;
      ctx.services.provide(FileWatchService, gone.fileWatchApi);
      const queued = bufferedWatch;
      bufferedWatch = [];
      for (const msg of queued) gone.watchMessage(msg.m, msg.data);
    })
    .catch((err) => {
      if (activeCtx === ctx) watchLoading = undefined;
      console.warn('plugin files: failed to load watch service', err);
    });
  return watchLoading;
}

function loadExplorer(ctx: PluginContext): Promise<void> {
  if (activeCtx !== ctx) return Promise.resolve();
  if (explorerLoaded) return Promise.resolve();
  explorerLoading ??= Promise.all([import('./ops'), import('./decorations'), import('./quickDiff'), loadWatch(ctx)])
    .then(([ops, dec, qd]) => {
      if (activeCtx !== ctx) return;
      attachExplorerOps(ops.explorerOpHooks);
      ctx.services.provide(FileExplorerService, ops.fileExplorerApi);
      ctx.services.provide(FileDecorationsService, dec.fileDecorationsApi);
      ctx.services.provide(QuickDiffService, qd.quickDiffApi);
      setExplorerReady(true);
      setExplorerLoaded(true);
      // Wake plugins contributing explorer decorations or editor quick-diff
      // (e.g. Git declaring activationEvents: ['onView:files']) only once the
      // explorer actually loads.
      void activateByEvent('onView:files');
    })
    .catch((err) => {
      if (activeCtx === ctx) explorerLoading = undefined;
      console.warn('plugin files: failed to load explorer services', err);
    });
  return explorerLoading;
}

function ensureWatch(): void {
  if (activeCtx) void loadWatch(activeCtx);
}

function ensureExplorer(): void {
  if (activeCtx) void loadExplorer(activeCtx);
}

function ensureScratch(): void {
  const ctx = activeCtx;
  if (!ctx || scratchFollower) return;
  void import('./scratch')
    .then((sc) => {
      if (activeCtx === ctx) ensureScratchFollow(sc);
    })
    .catch((err) => console.warn('plugin files: failed to load scratch module', err));
}

const LazyFilesPanel = lazy(async () => {
  if (activeCtx) await loadExplorer(activeCtx);
  const mod = await import('./FilesPanel');
  return { default: mod.FilesPanel };
});

const LazyEditorPane = lazy(async () => {
  const ctx = activeCtx;
  if (ctx) void loadWatch(ctx);
  const mod = await import('./EditorPane');
  if (ctx) {
    void loadExplorer(ctx);
    void activateByEvent('onPane:files.editor');
  }
  return { default: mod.EditorPane };
});

const LazyComparePane = lazy(() => import('./ComparePane').then((m) => ({ default: m.ComparePane })));

const LazyScratchPane = lazy(async () => {
  const ctx = activeCtx;
  const [mod, sc] = await Promise.all([import('./ScratchPane'), import('./scratch')]);
  if (ctx && activeCtx === ctx) ensureScratchFollow(sc);
  return { default: mod.ScratchPane };
});

const LazyFileProperties = lazy(() => import('./PropertiesDialog').then((m) => ({ default: m.FileProperties })));

function FilesPanelShell() {
  useEffect(() => {
    ensureExplorer();
  }, []);
  return createElement(Suspense, { fallback: null }, createElement(LazyFilesPanel));
}

function EditorPaneShell(props: PaneViewProps) {
  useEffect(() => {
    ensureWatch();
    ensureExplorer();
    void activateByEvent('onPane:files.editor');
  }, []);
  return createElement(Suspense, { fallback: null }, createElement(LazyEditorPane, props));
}

function ComparePaneShell(props: PaneViewProps) {
  return createElement(Suspense, { fallback: null }, createElement(LazyComparePane, props));
}

function ScratchPaneShell(props: PaneViewProps) {
  useEffect(() => {
    ensureScratch();
  }, []);
  return createElement(Suspense, { fallback: null }, createElement(LazyScratchPane, props));
}

/** Dormant until the explorer chunk actually loads so PropertiesDialog never
 * enters the startup path when filesPlugin mounts eagerly. */
function FilesPropertiesOverlay() {
  const ready = useSyncExternalStore(
    subscribeExplorerLoaded,
    () => explorerLoaded,
    () => explorerLoaded,
  );
  if (!ready) return null;
  return createElement(Suspense, { fallback: null }, createElement(LazyFileProperties));
}

/** Hook-safe gone-file annotation powered by lazy FileWatchService. */
function useEditorGone(m: string, view: PluginView): string | undefined {
  const path = pathOf(view);
  const watch = useService(FileWatchService);
  const subscribe = useCallback(
    (onStoreChange: () => void) => (watch?.subscribeFileGone && path ? watch.subscribeFileGone(m, path, onStoreChange) : () => {}),
    [watch, m, path],
  );
  const getSnapshot = useCallback(() => (watch?.getFileGoneLabel && path ? watch.getFileGoneLabel(m, path) : undefined), [watch, m, path]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export const filesPlugin: PluginDef = {
  id: FILES_PLUGIN,
  title: 'files.title',
  description: 'files.description',
  icon: Files,
  settings: { section: 'files' },
  activationEvents: [
    'onService:files.opener',
    'onService:files.watch',
    'onService:files.explorer',
    'onService:files.decorations',
    'onService:files.quickDiff',
  ],
  activate(ctx) {
    if (isStandalonePage()) return;
    activeCtx = ctx;
    // Tier 1: synchronous frame-0 file opening & reveal service.
    ctx.services.provide(FileOpenerService, fileOpenerApi);
    setExplorerLoader(() => loadExplorer(ctx));
    ctx.disposables.add(toDisposable(() => setExplorerLoader(undefined)));

    // Tier 2: lazy watch-only service (loads only gone.ts).
    ctx.services.onServiceRequest(FileWatchService, () => loadWatch(ctx));

    // Tier 3: lazy explorer, decorations, and quick-diff services.
    ctx.services.onServiceRequest(FileExplorerService, () => loadExplorer(ctx));
    ctx.services.onServiceRequest(FileDecorationsService, () => loadExplorer(ctx));
    ctx.services.onServiceRequest(QuickDiffService, () => loadExplorer(ctx));

    // Follow persisted scratchpads only after startup finishes (once /api/settings
    // confirms files is enabled), never at module import time or in standalone windows.
    ctx.onDeactivate(
      onStartupFinished(() => {
        if (activeCtx === ctx && storage.get(SCRATCH_STORAGE)) ensureScratch();
      }),
    );

    ctx.onDeactivate(() => {
      if (activeCtx !== ctx) return;
      activeCtx = undefined;
      watchLoading = undefined;
      explorerLoading = undefined;
      activeWatchMessage = undefined;
      bufferedWatch = [];
      setExplorerReady(false);
      scratchFollower?.();
      scratchFollower = undefined;
      setExplorerLoaded(false);
    });
  },
  onMessage(m, data) {
    if (activeWatchMessage) {
      activeWatchMessage(m, data);
      return;
    }
    if (bufferedWatch.length < 64) bufferedWatch.push({ m, data });
    if (activeCtx) void loadWatch(activeCtx);
  },
  panels: [{ id: 'files', title: 'files.title', icon: Files, component: FilesPanelShell, command: 'view.panel.files' }],
  newTabItems: () => [
    {
      id: SCRATCH_KIND,
      title: 'files.scratch.title',
      icon: StickyNote,
      group: NewTabGroup.Notes,
      run: async (m) => {
        const ctx = activeCtx;
        const sc = await import('./scratch');
        if (ctx && activeCtx === ctx) ensureScratchFollow(sc);
        await sc.openScratchpad(m);
      },
    },
  ],
  overlays: [{ id: 'files.properties', component: FilesPropertiesOverlay }],
  paneViews: {
    [EDITOR_VIEW]: {
      icon: FilePen,
      title: (_m, v) => baseName(pathOf(v)) || 'editor',
      path: (_m, v) => pathOf(v) || undefined,
      directory: (_m, v) => (pathOf(v) ? parentOf(pathOf(v)) : undefined),
      preview: (_m, v) => v.preview === true,
      useGone: useEditorGone,
      menu: (m, v) => {
        const path = pathOf(v);
        const ops = getExplorerOps();
        if (!explorerLoaded && activeCtx) void loadExplorer(activeCtx);
        if (ops) return ops.openFileMenu(m, path);
        return path ? fallbackOpenFileMenu(m, path) : [];
      },
      keepMounted: (v) => (avExt.test(String(v.path ?? '')) ? undefined : 'document'),
      component: EditorPaneShell,
    },
    [SCRATCH_KIND]: {
      icon: StickyNote,
      title: () => t('files.scratch.title'),
      component: ScratchPaneShell,
    },
    [COMPARE_VIEW]: {
      icon: FileDiff,
      title: (_m, v) => compareTitle(v),
      path: (_m, v) => (typeof v.right === 'string' && v.right) || undefined,
      directory: (_m, v) => (typeof v.right === 'string' && v.right ? parentOf(v.right) : undefined),
      component: ComparePaneShell,
    },
  },
};
