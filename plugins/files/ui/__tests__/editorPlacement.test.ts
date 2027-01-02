// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useStore } from '@host/windowState';
import * as L from '@host/layout';
import { actions } from '@host/workspace';
import { type FakeHub, settle, terminalWorkspace } from '@test/hub';
import { definePlugins } from '../../../../renderer/src/plugin-host/registry';
import { fileCopyUri, workingCopies } from '../../../../renderer/src/editor/workingCopy';
import { useTree } from '../tree';
import { openEditor, openToSide } from '../ops';
import { filesApi } from '../api';
import { filesPlugin } from '..';

let hub: FakeHub;
const layout = () => hub.model.layout('a')!;
const ws = () => layout().workspaces[0];
const editorTabs = () =>
  ws().tabs.map((tab) =>
    L.leavesOf(tab.root).map((l) => (L.isTerminalLeaf(l) ? l.terminal : L.isPluginLeaf(l) ? `${l.view.kind}:${String(l.view.path)}` : '?')),
  );

beforeEach(async () => {
  definePlugins([filesPlugin]);
  hub = await terminalWorkspace('a', 's1', 'w1', '/home/u/w1');
});

describe('opening files', () => {
  it('opens editors in tabs of their own, never splitting the tab shown', async () => {
    await openEditor('a', '/home/u/w1/a.go', { preview: true });
    expect(editorTabs()).toEqual([['s1'], ['editor:/home/u/w1/a.go']]);
    expect(ws().selected).toBe(1);
    // The next preview takes the preview's tab.
    hub.model.mutate('a', (l) => L.selectTab(l, 'w1', 0));
    await openEditor('a', '/home/u/w1/b.go', { preview: true });
    expect(editorTabs()).toEqual([['s1'], ['editor:/home/u/w1/b.go']]);
    expect(ws().selected).toBe(1);
    // Kept (a double click): the same tab, no longer a preview.
    await openEditor('a', '/home/u/w1/b.go');
    expect(L.pluginViews(ws(), 'files', 'editor')[0].view.preview).toBe(false);
    // Another file to keep: a tab of its own; the next preview too.
    await openEditor('a', '/home/u/w1/c.go');
    await openEditor('a', '/home/u/w1/d.go', { preview: true });
    expect(editorTabs()).toEqual([['s1'], ['editor:/home/u/w1/b.go'], ['editor:/home/u/w1/c.go'], ['editor:/home/u/w1/d.go']]);
    // A file open already: its tab is shown, nothing opens.
    await openEditor('a', '/home/u/w1/b.go');
    expect(editorTabs()).toHaveLength(4);
    expect(ws().selected).toBe(1);
  });

  it('keeps a preview with unsaved edits when another split holds the same file', async ({ onTestFinished }) => {
    await openEditor('a', '/home/u/w1/a.go', { preview: true });
    const preview = L.pluginViews(ws(), 'files', 'editor')[0].view;
    hub.model.mutate('a', (l) =>
      L.splitPane(l, L.viewKey(preview.id), 'horizontal', { view: { id: 'kept', plugin: 'files', kind: 'editor', path: preview.path } }),
    );
    const uri = fileCopyUri('a', '/home/u/w1/a.go');
    for (const pane of [L.viewKey(preview.id), 'view:kept']) {
      const { copy, release } = workingCopies.acquire({ uri, m: 'a', path: '/home/u/w1/a.go', name: 'a.go' }, pane);
      copy.updateContent({ dirty: true, hydrated: true });
      onTestFinished(() => {
        release();
        workingCopies.retire(copy);
      });
    }
    await openEditor('a', '/home/u/w1/b.go', { preview: true });
    expect(editorTabs()).toEqual([['s1'], ['editor:/home/u/w1/a.go', 'editor:/home/u/w1/a.go'], ['editor:/home/u/w1/b.go']]);
  });

  it("opens what a terminal's command asks for in editors to keep, in that terminal's workspace", async () => {
    hub.model.mutate('a', (l) => L.openTerminal(L.createWorkspace(l, 'w2', 'two', '/srv'), 's2', 'w2'));
    hub.model.mutate('a', (l) => L.selectWorkspace(l, 'w1'));
    const off = hub.model.onOpen((m, terminal, files) => void actions.openFromTerminal(m, terminal, files));
    expect(hub.sent).toContainEqual({ t: 'opens' });
    hub.push({ t: 'open', m: 'a', terminal: 's2', files: [{ path: '/srv/a.go', line: 7, col: 2 }, { path: '/srv/b.go' }] });
    await vi.waitFor(() => expect(L.pluginViews(layout().workspaces[1], 'files', 'editor')).toHaveLength(2));
    const views = L.pluginViews(layout().workspaces[1], 'files', 'editor').map((v) => v.view);
    expect(views.map((v) => [v.path, v.preview, v.line, v.col])).toEqual([
      ['/srv/a.go', false, 7, 2],
      ['/srv/b.go', false, undefined, undefined],
    ]);
    expect(L.pluginViews(ws(), 'files', 'editor')).toEqual([]);
    // A message of another form opens nothing.
    hub.push({ t: 'open', m: 'a', terminal: 's2', files: [{ path: 'relative.go' }] });
    hub.push({ t: 'open', m: 'a', terminal: 's2', files: [] });
    await settle();
    expect(L.pluginViews(layout().workspaces[1], 'files', 'editor')).toHaveLength(2);
    off();
  });

  it('opens a folder a terminal asks for as a workspace, the one it has already', async () => {
    const off = hub.model.onOpen((m, terminal, files) => void actions.openFromTerminal(m, terminal, files));
    const shown = () => {
      const l = hub.model.presented('a')!;
      return [l.workspaces.map((w) => w.cwd), L.selectedWorkspace(l)!.cwd];
    };
    const first = ws().cwd;
    const files = [{ path: '/srv/app', dir: true }, { path: '/srv/b.go' }];
    hub.push({ t: 'open', m: 'a', terminal: 's1', files });
    await vi.waitFor(() => expect(shown()).toEqual([[first, '/srv/app'], '/srv/app']));
    // The file beside it opened where the command ran.
    expect(L.pluginViews(ws(), 'files', 'editor').map((v) => v.view.path)).toEqual(['/srv/b.go']);

    actions.selectWorkspace('a', 'w1');
    await vi.waitFor(() => expect(shown()[1]).toBe(first));
    hub.push({ t: 'open', m: 'a', terminal: 's1', files: [{ path: '/srv/app', dir: true }] });
    await vi.waitFor(() => expect(shown()).toEqual([[first, '/srv/app'], '/srv/app']));
    off();
  });

  it('replaces the side preview for subsequent terminal links and expands directories in the tree', async ({ onTestFinished }) => {
    const { panel } = useStore.getState();
    const before = useTree.getState();
    onTestFinished(() => {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      useStore.getState().setPanel(panel);
      useTree.setState(before, true);
    });
    vi.stubGlobal('fetch', async () => Response.json({ entries: [] }));
    const stat = vi.spyOn(filesApi, 'stat').mockResolvedValue([]);
    const open = (path: string) => actions.openPath('a', path, { from: 's1', side: true });
    const folder = '/home/u/w1/configs';
    stat.mockResolvedValueOnce([{ path: folder, exists: true, is_dir: true, size: 0, mtime: 0 }]);
    await open(folder);
    expect(editorTabs()).toEqual([['s1']]);
    expect(useTree.getState()).toMatchObject({ m: 'a', selection: [folder], expanded: { [folder]: true } });
    await open('/home/u/w1/a.ts');
    expect(ws().tabs[0].root).toMatchObject({ split: 'horizontal', children: [{ terminal: 's1' }, {}] });
    await open('/home/u/w1/b.ts');
    expect(editorTabs()).toEqual([['s1', 'editor:/home/u/w1/b.ts']]);
  });

  it('drops a directory probe when the connection or source terminal goes away', async () => {
    const stat = vi.spyOn(filesApi, 'stat').mockResolvedValue([]);
    try {
      const opening = actions.openPath('a', '/work/old.go');
      expect(stat).toHaveBeenCalledOnce();
      const connected = useStore.getState().connected;
      useStore.getState().setConnected(!connected);
      useStore.getState().setConnected(connected);
      await opening;
      expect(editorTabs()).toEqual([['s1']]);
      await actions.openPath('a', '/work/new.go');
      expect(editorTabs()).toEqual([['s1'], ['editor:/work/new.go']]);
      const pending = actions.openPath('a', '/work/stale.go', { from: 's1', side: true });
      hub.model.mutate('a', (layout) => L.closePane(layout, 's1'));
      await pending;
      expect(editorTabs()).toEqual([['editor:/work/new.go']]);
    } finally {
      stat.mockRestore();
    }
  });

  it('drops a cold open when the machine is removed and subscribed again', async () => {
    hub.model.forget('a');
    const opening = actions.openView('a', { plugin: 'files', kind: 'editor', path: '/old.tex' }, { tab: true });
    hub.model.forget('a');
    hub.model.subscribe('a');
    await settle();
    expect(await opening).toBe('');
    expect(L.pluginViews(ws(), 'files', 'editor')).toEqual([]);
  });

  it('opens to the side split beside the focused pane', async () => {
    await openToSide('a', '/home/u/w1/a.go');
    expect(editorTabs()).toEqual([['s1', 'editor:/home/u/w1/a.go']]);
    expect(L.pluginViews(ws(), 'files', 'editor')[0].view.preview).toBe(false);
    // Its tab shows it already: that editor is focused.
    hub.model.mutate('a', (l) => L.focusPane(l, 's1'));
    await openToSide('a', '/home/u/w1/a.go');
    expect(editorTabs()).toEqual([['s1', 'editor:/home/u/w1/a.go']]);
  });
});
