// @vitest-environment jsdom
// Scratchpads (plugins/files/scratch.ts): the text kept in this browser by
// machine and pane, asked about when the pane closes but not when the page
// goes, forgotten with the pane; Save asks where, asks before replacing, and
// turns the pane into the file's editor.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {}, retry: () => {} } }));

import { useDialog } from '../../../dialog';
import { allUnsaved, anyUnsaved, unsavedPanes } from '../../../state/panes';
import { useStore } from '../../../state/store';
import type { MachineState } from '../../../lib/machine';
import * as L from '../../../workbench/layout';
import { dropGoneScratches, followScratches, keepScratch, saveScratch, saveScratchTo, scratchName, scratchText } from '../scratch';
import { FakeHub, settle } from '../../../__tests__/fakeTerms';

const layout = (...views: string[]) => ({
  version: 2,
  selected: 0,
  workspaces: [
    {
      id: 'wwwwwwww',
      name: 'w',
      cwd: '/srv/app',
      selected: 0,
      tabs: views.map((id) => ({ root: { view: { id, plugin: 'files', kind: 'scratch' } }, focused: `view:${id}` })),
    },
  ],
});

let hub: FakeHub;
let off: () => void;
beforeEach(async () => {
  localStorage.clear();
  hub = new FakeHub();
  hub.machine('m', [], layout('s1', 's2'));
  hub.install();
  useStore
    .getState()
    .setMachines([{ id: 'm', label: 'gpu', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState]);
  hub.model.subscribe('m');
  await settle();
  off = followScratches();
});
afterEach(() => {
  off();
  keepScratch('m', 's1', '');
  keepScratch('m', 's2', '');
  useDialog.setState({ current: undefined });
  vi.unstubAllGlobals();
});

describe('scratchpads', () => {
  it('offer a name from the first line, else untitled', () => {
    expect(scratchName('\n# Release plan\nbody')).toBe('Release plan.md');
    expect(scratchName('a/b: c?\n')).toBe('a b c.md');
    expect(scratchName('...hidden')).toBe('hidden.md');
    expect(scratchName('  \n')).toBe('untitled.md');
  });

  it('keep the text by pane, ask when closing but not when the page goes, and forget it with the pane', async () => {
    keepScratch('m', 's1', 'notes');
    keepScratch('m', 's2', 'more');
    expect(scratchText('m', 's1')).toBe('notes');
    expect(unsavedPanes('m', ['view:s1']).map((g) => g.kept)).toEqual([true]);
    expect(anyUnsaved()).toBe(false);
    expect(allUnsaved()).toEqual([]);
    // Emptied, nothing is kept or asked.
    keepScratch('m', 's2', '');
    expect(scratchText('m', 's2')).toBe('');
    expect(unsavedPanes('m', ['view:s2'])).toEqual([]);
    // The pane closed: the text goes.
    keepScratch('m', 's2', 'more');
    hub.model.mutate('m', () => L.parseLayout(layout('s1')));
    await settle();
    dropGoneScratches();
    expect(scratchText('m', 's2')).toBe('');
    expect(unsavedPanes('m', ['view:s2'])).toEqual([]);
    expect(scratchText('m', 's1')).toBe('notes');
  });

  it('save as a file where the user says, asking before replacing one, and become its editor', async () => {
    keepScratch('m', 's1', '# Plan\nship it');
    const writes: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const q = new URLSearchParams(url.split('?')[1]);
        writes.push(
          `${q.get('path')} ${q.get('new') ? 'new' : q.get('force') ? 'force' : '?'} ${new TextDecoder().decode(init?.body as Uint8Array)}`,
        );
        if (q.get('new'))
          return new Response(JSON.stringify({ error: 'conflict', current: { path: q.get('path'), exists: true, size: 1, mtime: 1 } }), {
            status: 409,
          });
        return new Response('{}', { status: 200 });
      }),
    );
    const saved = saveScratch('m', 's1');
    await vi.waitFor(() => expect(useDialog.getState().current?.kind).toBe('saveAs'));
    const ask = useDialog.getState().current as Extract<ReturnType<typeof useDialog.getState>['current'], { kind: 'saveAs' }>;
    expect([ask.dir, ask.name]).toEqual(['/srv/app', 'Plan.md']);
    useDialog.setState({ current: undefined });
    ask.resolve('/srv/app/Plan.md');
    // The file is there: asked first.
    await vi.waitFor(() => expect(useDialog.getState().current?.kind).toBe('confirm'));
    const confirm = useDialog.getState().current as Extract<ReturnType<typeof useDialog.getState>['current'], { kind: 'confirm' }>;
    useDialog.setState({ current: undefined });
    confirm.resolve(true);
    expect(await saved).toBe(true);
    expect(writes).toEqual(['/srv/app/Plan.md new # Plan\nship it', '/srv/app/Plan.md force # Plan\nship it']);
    await settle();
    const leaf = L.findLeaf(hub.layout('m')!, 'view:s1');
    expect(leaf && L.isPluginLeaf(leaf) && leaf.view).toEqual({ id: 's1', plugin: 'files', kind: 'editor', path: '/srv/app/Plan.md' });
    expect(scratchText('m', 's1')).toBe('');
    expect(unsavedPanes('m', ['view:s1'])).toEqual([]);
  });

  // Save To (the pane's own, in place) may choose another machine: a pane
  // is of its machine's layout, so the file opens there in a tab of its
  // own, and the scratchpad's pane goes.
  it('save to another machine: the file opens there, and the scratchpad’s pane goes', async () => {
    hub.machine('n', [], layout());
    useStore
      .getState()
      .setMachines([
        { id: 'm', label: 'gpu', kind: 'ssh', status: 'ready', info: { home: '/home/u' } } as unknown as MachineState,
        { id: 'n', label: 'lab', kind: 'ssh', status: 'ready', info: { home: '/home/v' } } as unknown as MachineState,
      ]);
    hub.model.subscribe('n');
    await settle();
    keepScratch('m', 's1', 'notes');
    const writes: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const q = new URLSearchParams(url.split('?')[1]);
        writes.push(`${q.get('m') ?? url.split('/api/m/')[1]?.split('/')[0]} ${q.get('path')}`);
        return new Response('{}', { status: 200 });
      }),
    );
    expect(await saveScratchTo('m', 's1', { m: 'n', path: '/home/v/notes.md' })).toBe(true);
    await settle();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain('/home/v/notes.md');
    expect(writes[0].startsWith('n ')).toBe(true);
    expect(L.findLeaf(hub.layout('m')!, 'view:s1')).toBeFalsy();
    const opened = hub.layout('n')!.workspaces.flatMap((w) => L.pluginViews(w, 'files', 'editor'));
    expect(opened.map((v) => v.view.path)).toEqual(['/home/v/notes.md']);
    expect(scratchText('m', 's1')).toBe('');
  });

  it('keep the text when the user cancels', async () => {
    keepScratch('m', 's1', 'draft');
    const saved = saveScratch('m', 's1');
    await vi.waitFor(() => expect(useDialog.getState().current?.kind).toBe('saveAs'));
    const ask = useDialog.getState().current as Extract<ReturnType<typeof useDialog.getState>['current'], { kind: 'saveAs' }>;
    ask.resolve(undefined);
    expect(await saved).toBe(false);
    expect(scratchText('m', 's1')).toBe('draft');
  });
});
