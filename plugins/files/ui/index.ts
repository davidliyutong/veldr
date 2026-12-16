// The file explorer (docs/features/28-file-explorer.md): lightweight eager
// shell providing frame-0 FileOpenerService while keeping heavy UI (Monaco,
// FilesPanel, EditorPane, ComparePane, ScratchPane, PropertiesDialog), file
// watching (gone.ts), and explorer/decorations/quickDiff services strictly lazy.
import { createElement, lazy, Suspense, useCallback, useEffect, useSyncExternalStore } from 'react';
import { FileDiff, FilePen, Files, StickyNote } from 'lucide-react';
import { setClipboard } from './clipboard';
import { storage } from '@workspace/client-core/brand';
import { t } from '@host/i18n';
import type { PluginView } from '@host/layout';
import { avExt } from '@workspace/terminal/links';
import { isStandalonePage } from '@host/windowMode';
import { NewTabGroup, type PaneViewProps, type PluginDef } from '@host/contributions';
import {
  activateByEvent,
  FileDecorationsService,
  FileEditorService,
  FileExplorerService,
  FileOpenerService,
  FileWatchService,
  QuickDiffService,
  useService,
  type PluginContext,
} from '@host/services';
import { startFileCache } from './fileCache';
import { startEditorService } from './editorService';
import { onStartupFinished } from '@host/registry';
import { attachExplorerOps, fallbackOpenFileMenu, fileOpenerApi, getExplorerOps, bindExplorer } from './opener';
// Register local browser overrides for files.followFocus / files.showHidden before FilesPanel loads.
import { registerExplorerOverrides } from './overrides';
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

// Every activation owns its imports, queue and scratch subscription.
// Publication can synchronously retire an activation via service listeners.
let active: ReturnType<typeof createRuntime> | undefined;
const explorerListeners = new Set<() => void>();

function notifyExplorer() {
  for (const fn of [...explorerListeners]) if (explorerListeners.has(fn)) fn();
}

function subscribeExplorerLoaded(fn: () => void) {
  explorerListeners.add(fn);
  return () => {
    explorerListeners.delete(fn);
  };
}

function createRuntime(ctx: PluginContext) {
  let watchLoading: Promise<void> | undefined;
  let explorerLoading: Promise<void> | undefined;
  let deliver: ((m: string, data: unknown) => void) | undefined;
  const queue: Array<{ m: string; data: unknown }> = [];
  let missed = false;
  let following = false;
  const live = () => !ctx.signal.aborted && !ctx.disposables.isDisposed;

  function loadWatch(): Promise<void> {
    if (!live() || deliver) return Promise.resolve();
    return (watchLoading ??= import('./gone')
      .then((gone) => {
        if (!live()) return;
        ctx.services.provide(FileWatchService, gone.createFileWatchApi(ctx));
        // A subscriber can enqueue another change while the first batch
        // is delivered. Keep the same ordering and limit during replay.
        for (const msg of queue) {
          if (!live()) return;
          gone.watchMessage(msg.m, msg.data);
        }
        if (!live()) return;
        queue.length = 0;
        deliver = gone.watchMessage;
        if (missed) void gone.recheckGone().catch(() => {});
      })
      .catch((error) => {
        watchLoading = undefined;
        if (live()) console.warn('plugin files: failed to load watch service', error);
      }));
  }

  function message(m: string, data: unknown) {
    if (!live()) return;
    if (deliver) return deliver(m, data);
    if (queue.length < 64) queue.push({ m, data });
    else missed = true;
    void loadWatch();
  }

  function loadExplorer(): Promise<void> {
    if (!live()) return Promise.resolve();
    return (explorerLoading ??= Promise.all([
      import('./ops'),
      import('./decorations'),
      import('./quickDiff'),
      import('./tree'),
      loadWatch(),
    ])
      .then(([ops, dec, qd, tree]) => {
        if (!live()) return;
        tree.startExplorerSettings(ctx);
        if (!live()) return;
        ctx.services.provide(FileExplorerService, ops.fileExplorerApi);
        if (!live()) return;
        ctx.services.provide(FileDecorationsService, dec.fileDecorationsApi);
        if (!live()) return;
        ctx.services.provide(QuickDiffService, qd.quickDiffApi);
        if (!live()) return;
        attachExplorerOps(ops.explorerOpHooks);
        notifyExplorer();
        if (live()) void activateByEvent('onView:files');
      })
      .catch((error) => {
        explorerLoading = undefined;
        if (live()) console.warn('plugin files: failed to load explorer services', error);
      }));
  }

  function follow(sc: typeof import('./scratch')) {
    if (!live() || following) return;
    following = true;
    ctx.onDeactivate(sc.followScratches());
  }

  function ensureScratch() {
    if (live() && !following)
      void import('./scratch').then(follow).catch((err) => console.warn('plugin files: failed to load scratch module', err));
  }

  async function openScratch(m: string) {
    const sc = await import('./scratch');
    follow(sc);
    if (live()) await sc.openScratchpad(m);
  }

  ctx.onDeactivate(() => {
    queue.length = 0;
  });
  return { loadWatch, loadExplorer, message, ensureScratch, openScratch, follow };
}

const LazyFilesPanel = lazy(async () => {
  await active?.loadExplorer();
  const mod = await import('./FilesPanel');
  return { default: mod.FilesPanel };
});

const LazyEditorPane = lazy(async () => {
  const owner = active;
  void owner?.loadWatch();
  const mod = await import('./EditorPane');
  if (owner && active === owner) {
    void owner.loadExplorer();
    void activateByEvent('onPane:files.editor');
  }
  return { default: mod.EditorPane };
});

const LazyComparePane = lazy(() => import('./ComparePane').then((m) => ({ default: m.ComparePane })));

const LazyScratchPane = lazy(async () => {
  const owner = active;
  const [mod, sc] = await Promise.all([import('./ScratchPane'), import('./scratch')]);
  owner?.follow(sc);
  return { default: mod.ScratchPane };
});

const LazyFileProperties = lazy(() => import('./PropertiesDialog').then((m) => ({ default: m.FileProperties })));

function FilesPanelShell() {
  useEffect(() => {
    void active?.loadExplorer();
  }, []);
  return createElement(Suspense, { fallback: null }, createElement(LazyFilesPanel));
}

function EditorPaneShell(props: PaneViewProps) {
  useEffect(() => {
    void active?.loadWatch();
    void active?.loadExplorer();
    void activateByEvent('onPane:files.editor');
  }, []);
  return createElement(Suspense, { fallback: null }, createElement(LazyEditorPane, props));
}

function ComparePaneShell(props: PaneViewProps) {
  return createElement(Suspense, { fallback: null }, createElement(LazyComparePane, props));
}

function ScratchPaneShell(props: PaneViewProps) {
  useEffect(() => {
    active?.ensureScratch();
  }, []);
  return createElement(Suspense, { fallback: null }, createElement(LazyScratchPane, props));
}

/** Dormant until the explorer chunk actually loads so PropertiesDialog never
 * enters the startup path when filesPlugin mounts eagerly. */
function FilesPropertiesOverlay() {
  const ready = useSyncExternalStore(subscribeExplorerLoaded, getExplorerOps, getExplorerOps);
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
    const owner = createRuntime(ctx);
    active = owner;
    ctx.onDeactivate(() => {
      if (active !== owner) return;
      active = undefined;
      setClipboard(undefined);
      notifyExplorer();
    });
    startFileCache(ctx);
    registerExplorerOverrides(ctx);
    if (active !== owner || ctx.signal.aborted) return;
    ctx.onDeactivate(bindExplorer(owner.loadExplorer, ctx.signal));
    // Tier 1: synchronous frame-0 file opening & reveal service.
    ctx.services.provide(FileOpenerService, { ...fileOpenerApi });
    if (active !== owner || ctx.signal.aborted) return;
    const editors = startEditorService();
    ctx.services.provide(FileEditorService, editors.api);
    ctx.onDeactivate(editors.dispose);
    if (active !== owner || ctx.signal.aborted) return;

    // Tier 2: lazy watch-only service (loads only gone.ts).
    ctx.services.onServiceRequest(FileWatchService, owner.loadWatch);

    // Tier 3: lazy explorer, decorations, and quick-diff services.
    ctx.services.onServiceRequest(FileExplorerService, owner.loadExplorer);
    ctx.services.onServiceRequest(FileDecorationsService, owner.loadExplorer);
    ctx.services.onServiceRequest(QuickDiffService, owner.loadExplorer);

    // Follow persisted scratchpads only after startup finishes (once /api/settings
    // confirms files is enabled), never at module import time or in standalone windows.
    ctx.onDeactivate(
      onStartupFinished(() => {
        if (storage.get(SCRATCH_STORAGE)) owner.ensureScratch();
      }),
    );
  },
  onMessage(m, data) {
    active?.message(m, data);
  },
  panels: [{ id: 'files', title: 'files.title', icon: Files, component: FilesPanelShell, command: 'view.panel.files' }],
  newTabItems: () => [
    {
      id: SCRATCH_KIND,
      title: 'files.scratch.title',
      icon: StickyNote,
      group: NewTabGroup.Notes,
      run: (m) => active?.openScratch(m),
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
        if (!ops) void active?.loadExplorer();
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
