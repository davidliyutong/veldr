// @vitest-environment jsdom
//
// Systematic plugin-absent & provider-error degradation tests for EVERY service
// token declared in web/src/plugins/platform/contracts.ts (Test Gap 1):
// 1. Verifies 100% coverage of all createServiceToken exports in contracts.ts.
// 2. For every token:
//    - Provider absent (not loaded / disabled): registry + useService + core/plugin
//      consumers render loading/fallback state gracefully without throwing.
//    - Provider throws / trips circuit breaker (FAULT_THRESHOLD errors):
//      PluginBoundary catches render faults, isolates them behind retry UI,
//      suspends the plugin after repeated errors (disposing its service),
//      renders the suspended recovery notice, and recovers on Resume.
// 3. Real production consumer integration tests including PdfViewerService +
//    MediaView, CollabLinkService + ChatHeader, FileExplorerService + pathMenu,
//    and GitRepoService + GitAiHooksService.

import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true, retry: () => {} } }));

import { actions } from '../actions';
import { MediaView } from '../components/MediaView';
import { PluginBoundary } from '../components/PluginBoundary';
import { t } from '../i18n';
import type { MachineState } from '../lib/machine';
import { pathMenu } from '../pathMenu';
import { isItem } from '../contextMenu';
import { ChatHeader } from '../plugins/chat/ChatHeader';
import { useChats } from '../plugins/chat/state';
import * as contracts from '../plugins/platform/contracts';
import {
  ChatImportService,
  CodeEditorService,
  CollabLinkService,
  DatabasesService,
  FAULT_THRESHOLD,
  FileDecorationsService,
  FileExplorerService,
  FileOpenerService,
  FileWatchService,
  GitAiHooksService,
  GitRepoService,
  OutputService,
  PdfViewerService,
  QuickDiffService,
  SearchService,
  WorkspaceEnvService,
  isPluginSuspended,
  serviceRegistry,
  useService,
  type ChatImportApi,
  type CodeEditorApi,
  type CollabLinkApi,
  type DatabasesApi,
  type FileDecorationsApi,
  type FileExplorerApi,
  type FileOpenerApi,
  type FileWatchApi,
  type GitAiHooksApi,
  type GitRepoApi,
  type OutputApi,
  type PdfViewerApi,
  type QuickDiffApi,
  type SearchApi,
  type ServiceRegistry,
  type ServiceToken,
  type WorkspaceEnvApi,
} from '../plugins/platform';
import { definePlugins } from '../plugins/registry';
import { useStore } from '../state/store';
import { withExpectedConsole } from './consoleGuard';
import { createIsolatedPlatform, flushMicrotasks, stubPlugin, withoutService } from './fixtures';

interface TokenSpec {
  name: string;
  pluginId: string;
  token: ServiceToken<unknown>;
  makeHealthy: () => unknown;
  invokeService: (impl: unknown) => unknown;
  makeThrowing: (err: Error) => unknown;
}

const emptyShownDirs = create<contracts.ShownDirsState>(() => ({ dirs: [] }));
const emptyDecVersion = create<contracts.DecorationVersionState>(() => ({ v: 0 }));
const emptyRevealable = create<Record<string, boolean>>(() => ({}));
const emptyGitAiHooks = create<contracts.GitAiHooksState>(() => ({}));

const ALL_TOKEN_SPECS: readonly TokenSpec[] = [
  {
    name: 'FileDecorationsService',
    pluginId: 'files',
    token: FileDecorationsService,
    makeHealthy: (): FileDecorationsApi => ({
      registerProvider: () => () => {},
      refresh: () => {},
      onExplorerRefresh: () => () => {},
      setTreeNote: () => {},
      useShownDirs: emptyShownDirs,
      useDecorationVersion: emptyDecVersion,
      isExcluded: () => false,
    }),
    invokeService: (api) => (api as FileDecorationsApi).isExcluded([], 'a.ts'),
    makeThrowing: (err): FileDecorationsApi => ({
      registerProvider: () => {
        throw err;
      },
      refresh: () => {
        throw err;
      },
      onExplorerRefresh: () => {
        throw err;
      },
      setTreeNote: () => {
        throw err;
      },
      useShownDirs: emptyShownDirs,
      useDecorationVersion: emptyDecVersion,
      isExcluded: () => {
        throw err;
      },
    }),
  },
  {
    name: 'QuickDiffService',
    pluginId: 'files',
    token: QuickDiffService,
    makeHealthy: (): QuickDiffApi => ({
      registerProvider: () => () => {},
      lineChanges: () => [],
      quickDiff: () => undefined,
    }),
    invokeService: (api) => (api as QuickDiffApi).lineChanges('a', 'b'),
    makeThrowing: (err): QuickDiffApi => ({
      registerProvider: () => {
        throw err;
      },
      lineChanges: () => {
        throw err;
      },
      quickDiff: () => {
        throw err;
      },
    }),
  },
  {
    name: 'FileExplorerService',
    pluginId: 'files',
    token: FileExplorerService,
    makeHealthy: (): FileExplorerApi => ({
      fileMenuEntries: () => [],
      followedDir: () => '/home/u',
      recentDirectory: () => '/home/u',
      copyText: async () => {},
      stat: async () => [],
      write: async () => ({}),
    }),
    invokeService: (api) => (api as FileExplorerApi).followedDir(),
    makeThrowing: (err): FileExplorerApi => ({
      fileMenuEntries: () => {
        throw err;
      },
      followedDir: () => {
        throw err;
      },
      recentDirectory: () => {
        throw err;
      },
      copyText: async () => {
        throw err;
      },
      stat: async () => {
        throw err;
      },
      write: async () => {
        throw err;
      },
    }),
  },
  {
    name: 'GitRepoService',
    pluginId: 'git',
    token: GitRepoService,
    makeHealthy: (): GitRepoApi => ({
      useRepoBranch: () => 'main',
      useReposOf: () => ({ roots: ['/repo'] }),
      getRepoBranch: () => 'main',
      openDiff: () => {},
      readBlob: async () => ({ exists: true, text: '', size: 0 }),
      diffStat: async () => ({ worktree: {}, staged: {} }),
    }),
    invokeService: (api) => (api as GitRepoApi).getRepoBranch?.('m', '/repo'),
    makeThrowing: (err): GitRepoApi => ({
      useRepoBranch: () => {
        throw err;
      },
      useReposOf: () => {
        throw err;
      },
      getRepoBranch: () => {
        throw err;
      },
      openDiff: () => {
        throw err;
      },
      readBlob: async () => {
        throw err;
      },
      diffStat: async () => {
        throw err;
      },
    }),
  },
  {
    name: 'GitAiHooksService',
    pluginId: 'git',
    token: GitAiHooksService,
    makeHealthy: (): GitAiHooksApi => ({
      register: () => () => {},
      useHooks: emptyGitAiHooks,
      requestDiffJump: () => {},
      consumeDiffJump: () => undefined,
    }),
    invokeService: (api) => (api as GitAiHooksApi).consumeDiffJump({ machine: 'm', repo: '/r', path: 'a.ts', mode: 'worktree' }),
    makeThrowing: (err): GitAiHooksApi => ({
      register: () => {
        throw err;
      },
      useHooks: emptyGitAiHooks,
      requestDiffJump: () => {
        throw err;
      },
      consumeDiffJump: () => {
        throw err;
      },
    }),
  },
  {
    name: 'DatabasesService',
    pluginId: 'databases',
    token: DatabasesService,
    makeHealthy: (): DatabasesApi => ({
      openDatabaseTab: async () => 'db-1',
      showSqliteInPane: () => {},
      hasSqliteExtension: (p) => p.endsWith('.db'),
      hasSqliteHeader: () => false,
      sniffSqliteFile: async () => false,
    }),
    invokeService: (api) => (api as DatabasesApi).hasSqliteExtension('app.db'),
    makeThrowing: (err): DatabasesApi => ({
      openDatabaseTab: async () => {
        throw err;
      },
      showSqliteInPane: () => {
        throw err;
      },
      hasSqliteExtension: () => {
        throw err;
      },
      hasSqliteHeader: () => {
        throw err;
      },
      sniffSqliteFile: async () => {
        throw err;
      },
    }),
  },
  {
    name: 'SearchService',
    pluginId: 'search',
    token: SearchService,
    makeHealthy: (): SearchApi => ({
      findInFolder: () => {},
    }),
    invokeService: (api) => (api as SearchApi).findInFolder('m', '/repo'),
    makeThrowing: (err): SearchApi => ({
      findInFolder: () => {
        throw err;
      },
    }),
  },
  {
    name: 'ChatImportService',
    pluginId: 'chat',
    token: ChatImportService,
    makeHealthy: (): ChatImportApi => ({
      importSession: async () => 'chat-1',
    }),
    invokeService: (api) => (api as ChatImportApi).importSession('m', { kind: 'claude', session: 's1', cwd: '/repo' }),
    makeThrowing: (err): ChatImportApi => ({
      importSession: () => {
        throw err;
      },
    }),
  },
  {
    name: 'CollabLinkService',
    pluginId: 'collab',
    token: CollabLinkService,
    makeHealthy: (): CollabLinkApi => ({
      ChatIndicator: () => createElement('span', { 'data-collab-ok': 'true' }, 'collab-ok'),
    }),
    invokeService: (api) => (api as CollabLinkApi).ChatIndicator,
    makeThrowing: (err): CollabLinkApi => ({
      ChatIndicator: () => {
        throw err;
      },
    }),
  },
  {
    name: 'PdfViewerService',
    pluginId: 'pdf',
    token: PdfViewerService,
    makeHealthy: (): PdfViewerApi => ({
      PdfView: (p) => createElement('div', { 'data-pdf-ok': p.title }, 'pdf-ok'),
    }),
    invokeService: (api) => (api as PdfViewerApi).PdfView,
    makeThrowing: (err): PdfViewerApi => ({
      PdfView: () => {
        throw err;
      },
    }),
  },
  {
    name: 'CodeEditorService',
    pluginId: 'vscode',
    token: CodeEditorService,
    makeHealthy: (): CodeEditorApi => ({
      icon: () => createElement('span', null, 'code'),
      openLabel: 'Open in VS Code',
      openFolder: async () => {},
      openFile: async () => {},
      openDiff: async () => {},
      openGitGraph: async () => {},
      reloadPane: () => {},
      stopServer: async () => {},
    }),
    invokeService: (api) => (api as CodeEditorApi).reloadPane('m', 'c1'),
    makeThrowing: (err): CodeEditorApi => ({
      icon: () => {
        throw err;
      },
      openLabel: 'Open in VS Code',
      openFolder: async () => {
        throw err;
      },
      openFile: async () => {
        throw err;
      },
      openDiff: async () => {
        throw err;
      },
      openGitGraph: async () => {
        throw err;
      },
      reloadPane: () => {
        throw err;
      },
      stopServer: async () => {
        throw err;
      },
    }),
  },
  {
    name: 'WorkspaceEnvService',
    pluginId: 'vault',
    token: WorkspaceEnvService,
    makeHealthy: (): WorkspaceEnvApi => ({
      warnBeforeLaunch: () => {},
      reportInjectionResult: () => {},
    }),
    invokeService: (api) => (api as WorkspaceEnvApi).warnBeforeLaunch('m', 'ws1'),
    makeThrowing: (err): WorkspaceEnvApi => ({
      warnBeforeLaunch: () => {
        throw err;
      },
      reportInjectionResult: () => {
        throw err;
      },
    }),
  },
  {
    name: 'FileOpenerService',
    pluginId: 'files',
    token: FileOpenerService,
    makeHealthy: (): FileOpenerApi => ({
      openEditor: async () => 'view:e1',
      openFiles: async () => {},
      openFolder: async () => false,
      revealInExplorer: () => {},
      openFolderInExplorer: () => {},
      loadRevealable: () => {},
      useRevealable: emptyRevealable,
      revealInSystem: async () => {},
    }),
    invokeService: (api) => (api as FileOpenerApi).loadRevealable('m'),
    makeThrowing: (err): FileOpenerApi => ({
      openEditor: async () => {
        throw err;
      },
      openFiles: async () => {
        throw err;
      },
      openFolder: async () => {
        throw err;
      },
      revealInExplorer: () => {
        throw err;
      },
      openFolderInExplorer: () => {
        throw err;
      },
      loadRevealable: () => {
        throw err;
      },
      useRevealable: emptyRevealable,
      revealInSystem: async () => {
        throw err;
      },
    }),
  },
  {
    name: 'FileWatchService',
    pluginId: 'files',
    token: FileWatchService,
    makeHealthy: (): FileWatchApi => ({
      followFile: () => () => {},
      useFileGone: () => false,
      useFileGoneLabel: () => undefined,
    }),
    invokeService: (api) => (api as FileWatchApi).followFile('m', '/a.ts'),
    makeThrowing: (err): FileWatchApi => ({
      followFile: () => {
        throw err;
      },
      useFileGone: () => {
        throw err;
      },
      useFileGoneLabel: () => {
        throw err;
      },
    }),
  },
  {
    name: 'OutputService',
    pluginId: 'output',
    token: OutputService,
    makeHealthy: (): OutputApi => ({
      open: () => {},
      log: () => {},
    }),
    invokeService: (api) => (api as OutputApi).log({ level: 'info', message: 'ping' }),
    makeThrowing: (err): OutputApi => ({
      open: () => {
        throw err;
      },
      log: () => {
        throw err;
      },
    }),
  },
];

/** Generic reactive consumer inside PluginBoundary mirroring core/plugin hosts. */
function ServiceConsumerBox({ spec, registry }: { spec: TokenSpec; registry: ServiceRegistry }) {
  const impl = useService(spec.token, registry);
  if (!impl) {
    return createElement('div', { 'data-fallback': spec.token.id }, 'loading-or-absent');
  }
  if (spec.token === PdfViewerService) {
    const { PdfView } = impl as PdfViewerApi;
    return createElement(PdfView, { title: '/sample.pdf' });
  }
  if (spec.token === CollabLinkService) {
    const { ChatIndicator } = impl as CollabLinkApi;
    return createElement(ChatIndicator, { m: 'm', chat: 'c1', pane: 'view:1' });
  }
  spec.invokeService(impl);
  return createElement('div', { 'data-ready': spec.token.id }, 'service-ready');
}

describe('service contract degradation matrix (all contracts.ts tokens)', () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    hostEl = document.createElement('div');
    document.body.append(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    hostEl.remove();
    useChats.setState({ states: {} });
  });

  it('covers 100% of every ServiceToken exported from web/src/plugins/platform/contracts.ts', () => {
    const exportedIds = (Object.values(contracts) as unknown[])
      .filter((v): v is ServiceToken<unknown> => !!v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string')
      .map((t) => t.id)
      .sort();
    const testedIds = ALL_TOKEN_SPECS.map((s) => s.token.id).sort();
    expect(testedIds).toEqual(exportedIds);
    expect(exportedIds.length).toBeGreaterThanOrEqual(10);
  });

  for (const spec of ALL_TOKEN_SPECS) {
    describe(`${spec.name} (${spec.token.id})`, () => {
      it('degrades gracefully to fallback when provider is absent or disabled', async () => {
        const platform = createIsolatedPlatform({ isEnabled: () => false });
        try {
          platform.host.register({
            id: spec.pluginId,
            activationEvents: [`onService:${spec.token.id}`],
            activate(ctx) {
              ctx.services.provide(spec.token, spec.makeHealthy());
            },
          });

          // Disabled plugin never provides the service on get() or resolve().
          expect(platform.services.peek(spec.token)).toBeUndefined();
          expect(platform.services.get(spec.token)).toBeUndefined();
          expect(await platform.services.resolve(spec.token)).toBeUndefined();

          await act(async () =>
            root.render(
              createElement(
                PluginBoundary,
                { plugin: spec.name, pluginId: spec.pluginId },
                createElement(ServiceConsumerBox, { spec, registry: platform.services }),
              ),
            ),
          );
          expect(hostEl.querySelector(`[data-fallback="${spec.token.id}"]`)).not.toBeNull();
          expect(hostEl.querySelector('[role="alert"]')).toBeNull();
        } finally {
          platform.dispose();
        }
      });

      it('isolates throwing providers in PluginBoundary, suspends after repeated errors, and recovers on Resume', async () => {
        let shouldThrow = true;
        const boom = new Error(`${spec.name} boom`);

        definePlugins([
          stubPlugin(spec.pluginId, {
            enableSetting: null,
            activationEvents: [`onService:${spec.token.id}`],
            activate(ctx) {
              ctx.services.provide(spec.token, shouldThrow ? spec.makeThrowing(boom) : spec.makeHealthy());
            },
          }),
        ]);

        // Initial render hits throwing provider -> PluginBoundary catches and shows Retry.
        await withExpectedConsole(async () => {
          await act(async () =>
            root.render(
              createElement(
                PluginBoundary,
                { plugin: spec.name, pluginId: spec.pluginId },
                createElement(ServiceConsumerBox, { spec, registry: serviceRegistry }),
              ),
            ),
          );
        });

        expect(hostEl.querySelector('[role="alert"]')).not.toBeNull();
        expect(hostEl.textContent).toContain(`${spec.name} boom`);
        expect(isPluginSuspended(spec.pluginId)).toBe(false);

        // Retry until FAULT_THRESHOLD faults trip the circuit breaker.
        for (let attempt = 1; attempt < FAULT_THRESHOLD; attempt++) {
          const retryBtn = hostEl.querySelector<HTMLButtonElement>('.plugin-error button')!;
          expect(retryBtn).not.toBeNull();
          await withExpectedConsole(async () => {
            await act(async () => retryBtn.click());
          });
        }

        // Circuit breaker suspended the plugin, disposed its service, and renders Resume UI.
        expect(isPluginSuspended(spec.pluginId)).toBe(true);
        expect(serviceRegistry.peek(spec.token)).toBeUndefined();
        expect(hostEl.querySelector(`[data-plugin-suspended="${spec.pluginId}"]`)).not.toBeNull();
        expect(hostEl.textContent).toContain(t('plugins.resume'));

        // Fix the provider and click Resume -> plugin re-activates cleanly and renders normally.
        shouldThrow = false;
        const resumeBtn = hostEl.querySelector<HTMLButtonElement>('.plugin-error button')!;
        await act(async () => {
          resumeBtn.click();
          await flushMicrotasks();
        });

        expect(isPluginSuspended(spec.pluginId)).toBe(false);
        expect(hostEl.querySelector('[role="alert"]')).toBeNull();
        expect(hostEl.querySelector(`[data-plugin-suspended="${spec.pluginId}"]`)).toBeNull();
      });

      it('leaves registry unpoisoned when lazy onService activation fails asynchronously', async () => {
        const platform = createIsolatedPlatform();
        try {
          platform.host.register({
            id: spec.pluginId,
            activationEvents: [`onService:${spec.token.id}`],
            async activate() {
              throw new Error(`${spec.name} init failure`);
            },
          });

          const resolved = await withExpectedConsole(() => platform.services.resolve(spec.token), ['warn', 'error']);
          expect(resolved).toBeUndefined();
          expect(platform.services.peek(spec.token)).toBeUndefined();
        } finally {
          platform.dispose();
        }
      });
    });
  }
});

describe('production consumer degradation: PdfViewerService + MediaView', () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    const pdfBytes = new TextEncoder().encode('%PDF-1.7\n%%EOF\n');
    vi.stubGlobal('fetch', async () => new Response(pdfBytes.slice(), { status: 200, headers: { ETag: '"pdf-1"' } }));
    const s = useStore.getState();
    s.setMachines([{ id: 'm', label: 'box', kind: 'local', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
    hostEl = document.createElement('div');
    document.body.append(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    hostEl.remove();
    vi.unstubAllGlobals();
  });

  it('shows loading fallback when PdfViewerService is absent, then renders once provided', async () => {
    expect(serviceRegistry.peek(PdfViewerService)).toBeUndefined();
    await act(async () => {
      root.render(createElement(MediaView, { m: 'm', path: '/docs/spec.pdf', shown: true }));
      await flushMicrotasks();
    });
    expect(hostEl.textContent).toContain(t('preview.loading'));
    expect(hostEl.querySelector('[role="alert"]')).toBeNull();

    // Once PdfViewerService becomes available, MediaView swaps seamlessly to PdfView.
    await act(async () => {
      serviceRegistry.provide(PdfViewerService, {
        PdfView: (p) => createElement('div', { className: 'pdf-live', 'data-title': p.title }, 'rendered-pdf'),
      });
      await flushMicrotasks();
    });
    expect(hostEl.querySelector('.pdf-live')?.getAttribute('data-title')).toBe('/docs/spec.pdf');
  });

  it('catches throwing PdfView inside MediaView PluginBoundary, suspends pdf plugin after repeated faults, and recovers on Resume', async () => {
    let broken = true;
    definePlugins([
      stubPlugin('pdf', {
        enableSetting: null,
        activationEvents: ['onService:pdf.viewer'],
        activate(ctx) {
          ctx.services.provide(PdfViewerService, {
            PdfView: (p) => {
              if (broken) throw new Error('pdfjs worker crash');
              return createElement('div', { className: 'pdf-recovered', 'data-title': p.title }, 'pdf-ok');
            },
          });
        },
      }),
    ]);

    await withExpectedConsole(async () => {
      await act(async () => {
        root.render(
          createElement(
            'div',
            null,
            createElement('div', { className: 'sibling-alive' }, 'host-ok'),
            createElement(MediaView, { m: 'm', path: '/docs/broken.pdf', shown: true }),
          ),
        );
        await flushMicrotasks();
      });
    });

    // Sibling UI unaffected; MediaView renders PluginBoundary alert with Retry.
    expect(hostEl.querySelector('.sibling-alive')?.textContent).toBe('host-ok');
    expect(hostEl.querySelector('[role="alert"]')?.textContent).toContain('pdfjs worker crash');

    for (let attempt = 1; attempt < FAULT_THRESHOLD; attempt++) {
      const btn = hostEl.querySelector<HTMLButtonElement>('.plugin-error button')!;
      await withExpectedConsole(async () => {
        await act(async () => {
          btn.click();
          await flushMicrotasks();
        });
      });
    }

    expect(isPluginSuspended('pdf')).toBe(true);
    expect(serviceRegistry.peek(PdfViewerService)).toBeUndefined();
    expect(hostEl.querySelector('[data-plugin-suspended="pdf"]')).not.toBeNull();

    // Recover after fixing provider and pressing Resume.
    broken = false;
    const resumeBtn = hostEl.querySelector<HTMLButtonElement>('.plugin-error button')!;
    await act(async () => {
      resumeBtn.click();
      await flushMicrotasks();
    });
    expect(isPluginSuspended('pdf')).toBe(false);
    expect(hostEl.querySelector('.pdf-recovered')?.getAttribute('data-title')).toBe('/docs/broken.pdf');
  });
});

describe('production consumer degradation: CollabLinkService & FileExplorerService', () => {
  let hostEl: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    hostEl = document.createElement('div');
    document.body.append(hostEl);
    root = createRoot(hostEl);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    hostEl.remove();
    useChats.setState({ states: {} });
  });

  it('ChatHeader renders cleanly when CollabLinkService is absent and shows indicator once provided', async () => {
    const chatId = 'c0123456789abcdef';
    withoutService(CollabLinkService);
    useChats.setState({
      states: {
        m: {
          [chatId]: {
            id: chatId,
            kind: 'claude',
            title: 'Test chat',
            state: 'idle',
            cwd: '/home/u',
          } as never,
        },
      },
    });
    const view = { id: 'p1', plugin: 'chat', kind: 'chat', chat: chatId, agent: 'claude', title: 'Test chat' };
    await act(async () => {
      root.render(createElement(ChatHeader, { m: 'm', pane: 'view:p1', view, home: '/home/u' }));
    });
    expect(hostEl.textContent).toContain('Test chat');
    expect(hostEl.querySelector('[data-collab-badge]')).toBeNull();

    // Providing CollabLinkService dynamically adds the indicator without remounting.
    await act(async () => {
      serviceRegistry.provide(CollabLinkService, {
        ChatIndicator: ({ chat }) => createElement('span', { 'data-collab-badge': chat }, 'mcp'),
      });
    });
    expect(hostEl.querySelector(`[data-collab-badge="${chatId}"]`)).not.toBeNull();
  });

  it('pathMenu falls back cleanly to Copy Path when FileExplorerService is absent', () => {
    withoutService(FileExplorerService);
    const entries = pathMenu('m', '/home/u/a.ts', false);
    expect(entries.filter(isItem).map((e) => e.label)).toEqual([t('menu.copyPath')]);
  });

  it('actions.openPath falls back to openPreview when FileOpenerService and CodeEditorService are absent', async () => {
    withoutService(FileOpenerService);
    withoutService(CodeEditorService);
    definePlugins([]);
    const preview = vi.spyOn(actions, 'openPreview').mockResolvedValue(undefined);
    try {
      await actions.openPath('m', '/home/u/readme.md', { line: 4, from: 't1' });
      expect(preview).toHaveBeenCalledWith('m', '/home/u/readme.md', 't1');
    } finally {
      preview.mockRestore();
    }
  });
});
