// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { Files } from 'lucide-react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { storage } from '@workspace/client-core/brand';
import { isItem } from '@workspace/ui/contextMenu';
import { FakeHub, settle } from '@test/hub';
import { flushMicrotasks } from '@test/plugins';
import { pluginViews } from '@host/layout';
import { useSettings } from '@host/settings';
import { t } from '@host/i18n';
import { registerStandaloneRoute } from '@host/windowMode';
import type { PluginDef } from '@host/contributions';
import {
  activateByEvent,
  FileDecorationsService,
  FileExplorerService,
  FileOpenerService,
  FileWatchService,
  pluginHost,
  QuickDiffService,
  resolveService,
  serviceRegistry,
} from '../../../../renderer/src/plugin-host/platform';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { useStore } from '../../../../renderer/src/state/store';
import { filesPlugin } from '../index';
import { SCRATCH_STORAGE } from '../view';

beforeEach(() => {
  const { values } = useSettings.getState();
  useSettings.setState({ values: {} });
  return () => {
    definePlugins([]);
    useSettings.setState({ values });
  };
});

const setEnabled = (value: boolean) => useSettings.setState({ values: { 'plugins.files.enabled': { value, source: 'global' } } });

it('keeps heavy editor/explorer/watch modules and CSS out of the static import closure of plugins/files/ui/index.ts', async () => {
  const fsModule = 'node:fs';
  const fs = (await import(/* @vite-ignore */ fsModule)) as {
    readFileSync(p: string, enc: 'utf8'): string;
    realpathSync(p: string): string;
  };
  const graph = (await import(/* @vite-ignore */ fs.realpathSync('scripts/imports.mjs'))) as {
    analyzeSource(text: string, file: string): { imports: Array<{ spec: string; dynamic: boolean }> };
    resolveModule(file: string, spec: string): string | null;
    resolveStylesheet(file: string, spec: string): string | null;
  };

  const srcRoot = fs.realpathSync('..');
  const entry = fs.realpathSync('../plugins/files/ui/index.ts');
  const paths = new Set<string>();
  const queue = [entry];
  while (queue.length) {
    const file = queue.pop()!;
    if (paths.has(file)) continue;
    paths.add(file);
    for (const { spec, dynamic } of graph.analyzeSource(fs.readFileSync(file, 'utf8'), file).imports) {
      if (dynamic) continue;
      const mod = graph.resolveModule(file, spec);
      if (mod) queue.push(mod);
      else paths.add(graph.resolveStylesheet(file, spec) ?? spec);
    }
  }
  const allStatic = [...paths].map((p) => (p.startsWith(srcRoot) ? p.slice(srcRoot.length + 1).replace(/\\/g, '/') : p));
  const forbidden =
    /monaco|FilesPanel|EditorPane|ComparePane|ScratchPane|PropertiesDialog|MarkdownBody|^plugins\/files\/ui\/(?:(?:ops|tree|upload|gone)\.ts|files\.css)$/i;
  expect(allStatic.filter((p) => forbidden.test(p))).toEqual([]);
});

describe('the file opener before loading the explorer', () => {
  let hub: FakeHub;
  beforeEach(async () => {
    const { panel } = useStore.getState();
    hub = new FakeHub();
    hub.machine('a', [FakeHub.term('t1', { cwd: '/work' })], {
      version: 2,
      workspaces: [{ id: 'w1', name: '', cwd: '/work', tabs: [{ root: { terminal: 't1' }, focused: 't1' }], selected: 0 }],
      selected: 0,
    });
    await hub.mount({ id: 'a', label: 'a', kind: 'local', status: 'ready', enabled: true, updated_at: 0 });
    useStore.setState({ panel: undefined });
    return () => useStore.setState({ panel });
  });

  const editors = () => pluginViews(hub.model.layout('a')!.workspaces[0], 'files', 'editor');

  it('offers path actions and opens the editor synchronously without loading the explorer', async () => {
    definePlugins([filesPlugin]);
    const opener = serviceRegistry.peek(FileOpenerService)!;
    const menu = opener.fileMenuEntries!('a', ['/work/foo.ts'], { root: '/work', omitOpen: true });
    expect(menu.filter(isItem).map((e) => e.label)).toEqual(
      expect.arrayContaining([t('files.openToSide'), t('files.openInTerminal'), t('files.revealInExplorer')]),
    );
    expect(serviceRegistry.has(FileExplorerService)).toBe(false);
    const opening = opener.openEditor('a', '/work/foo.ts', { preview: true });
    expect(editors().map((v) => v.view.path)).toEqual(['/work/foo.ts']);
    expect(serviceRegistry.has(FileExplorerService)).toBe(false);
    await opening;
    expect(serviceRegistry.has(FileExplorerService)).toBe(false);
  });

  it('keeps companion choices local, explicit, and bound to the active editor and machine', async () => {
    const key = 'files.companion.tex';
    const panel = (id: string): PluginDef => ({
      id,
      title: 'plugins.gui.title',
      icon: Files,
      panels: [
        {
          id,
          title: id === 'alpha' ? 'plugins.gui.title' : 'plugins.transfers.title',
          icon: Files,
          component: () => null,
          editorExtensions: ['tex'],
        },
      ],
    });
    const alpha = panel('alpha'),
      beta = panel('beta');
    definePlugins([filesPlugin, alpha, beta]);
    let opener = serviceRegistry.peek(FileOpenerService)!;
    const menu = () => opener.fileMenuEntries!('a', ['/work/doc.TeX']).filter(isItem);
    const defaults = () =>
      menu()
        .find((item) => item.label === t('files.defaultForExtension', { ext: 'tex' }))!
        .submenu!.filter(isItem);
    const option = (label: string) => defaults().find((x) => x.label === label)!;
    // Even if the next registration reuses the panel object, an old
    // menu and an outstanding picker cannot act on its behalf.
    const previousChoice = option(t('plugins.transfers.title'));
    await act(async () => {
      await opener.openEditor('a', '/work/doc.TeX');
    });
    const rows = () => [...document.body.querySelectorAll<HTMLElement>('.picker-row')];
    expect(rows()).toHaveLength(3);
    await act(async () => {
      definePlugins([filesPlugin, alpha]);
      definePlugins([filesPlugin, alpha, beta]);
    });
    expect(rows()).toHaveLength(0);
    opener = serviceRegistry.peek(FileOpenerService)!;
    previousChoice.run!();
    expect(storage.get(key)).toBeNull();
    expect(defaults()).toHaveLength(4);
    await act(async () => {
      await opener.openEditor('a', '/work/doc.TeX');
    });
    expect(useStore.getState().panel).toBeUndefined();
    expect(rows()).toHaveLength(3);
    await act(async () =>
      rows()
        .find((row) => row.textContent === t('plugins.gui.title'))!
        .click(),
    );
    expect(useStore.getState().panel).toBe('alpha');
    expect(storage.get(key)).toBeNull();
    useStore.getState().setPanel(undefined);
    const choose = option(t('plugins.transfers.title'));
    choose.run!();
    await opener.openEditor('a', '/work/doc.TeX', { line: 17, col: 3 });
    expect(useStore.getState().panel).toBe('beta');
    const views = editors();
    expect(views.map((v) => v.view.path)).toEqual(['/work/doc.TeX']);
    expect(views[0].view.line).toBe(17);
    useStore.getState().setPanel(undefined);
    menu().find((item) => item.label === t('files.editorOnly'))!.run!();
    await settle();
    expect(useStore.getState().panel).toBeUndefined();
    await opener.openEditor('a', '/work/quiet.tex', { focus: false });
    await opener.openEditor('a', '/work/behind.tex', { select: false });
    const stale = opener.openEditor('a', '/work/a.tex', { preview: true });
    await opener.openEditor('a', '/work/new.txt', { preview: true });
    await stale;
    expect(useStore.getState().panel).toBeUndefined();
    useSettings.setState({ values: { 'plugins.beta.enabled': { value: true, source: 'global', machines: { a: false } } } });
    await opener.openEditor('a', '/work/doc.tex');
    expect(useStore.getState().panel).toBeUndefined();
    expect(option(t('files.missingPanel')).disabled).toBe(true);
    option(t('files.automaticPanel')).run!();
    await opener.openEditor('a', '/work/doc.tex');
    expect(useStore.getState().panel).toBe('alpha');
    useStore.getState().setPanel(undefined);
    option(t('files.editorOnly')).run!();
    await opener.openEditor('a', '/work/doc.tex');
    expect(useStore.getState().panel).toBeUndefined();
    choose.run!();
    useSettings.setState({ values: {} });
    await opener.openEditor('a', '/work/doc.tex');
    expect(useStore.getState().panel).toBeUndefined();
    expect(serviceRegistry.peek(FileExplorerService)).toBeUndefined();
  });
});

it('releases the explorer services on disable and restores them when the panel remounts', async () => {
  definePlugins([filesPlugin]);
  const services = [FileExplorerService, FileDecorationsService, QuickDiffService, FileWatchService];
  const active = () => services.filter((token) => serviceRegistry.has<unknown>(token));
  await resolveService(FileExplorerService);
  expect(active()).toEqual(services);
  setEnabled(false);
  expect(serviceRegistry.has(FileOpenerService)).toBe(false);
  expect(active()).toEqual([]);
  setEnabled(true);
  expect(serviceRegistry.has(FileOpenerService)).toBe(true);
  expect(active()).toEqual([]);

  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(createElement(filesPlugin.panels![0].component));
      await flushMicrotasks();
    });
    await settle();
    expect(active()).toEqual(services);
  } finally {
    act(() => root.unmount());
    host.remove();
  }
});

it('skips standalone routes and cancels the deferred scratchpad lookup if disabled during startup', async () => {
  const read = vi.spyOn(storage, 'get');
  const off = registerStandaloneRoute({
    id: 'test-standalone',
    match: () => ({ ok: '1' }),
    load: async () => () => null,
  });
  try {
    definePlugins([filesPlugin]);
    expect(pluginHost.getState('files')).toBe('registered');
    expect(serviceRegistry.has(FileOpenerService)).toBe(false);
    off();
    definePlugins([filesPlugin]);
    expect(serviceRegistry.has(FileOpenerService)).toBe(true);
    setEnabled(false);
    await activateByEvent('onStartupFinished');
    expect(serviceRegistry.has(FileOpenerService)).toBe(false);
    expect(read).not.toHaveBeenCalledWith(SCRATCH_STORAGE);
    setEnabled(true);
    expect(read).toHaveBeenCalledWith(SCRATCH_STORAGE);
  } finally {
    off();
    read.mockRestore();
  }
});
