// @vitest-environment jsdom
// Scratchpads (plugins/files/scratch.ts): the text kept in this browser by
// machine and pane, asked about when the pane closes but not when the page
// goes, forgotten with the pane; Save asks where, asks before replacing, and
// turns the pane into the file's editor.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useDialog } from '@workspace/ui/dialogState';
import { storage } from '@workspace/client-core/brand';
import { SCRATCH_STORAGE } from '../view';
import { allUnsaved, anyUnsaved, onUnsavedChange, unsavedPanes } from '../../../../renderer/src/state/panes';
import { useStore } from '../../../../renderer/src/state/store';
import * as L from '@host/layout';
import {
  editScratch,
  followScratches,
  keepScratch,
  openScratchpad,
  saveScratch,
  saveScratchTo,
  scratchName,
  scratchText,
} from '../scratch';
import { FakeHub, readyMachine, settle } from '@test/hub';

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

function recordWrites(answer?: (query: URLSearchParams) => Response | void) {
  const writes: { m: string; path: string; mode: string; text: string }[] = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const { pathname, searchParams: q } = new URL(input, 'http://test');
    const body = init.body as Uint8Array;
    const path = q.get('path')!;
    const mode = q.has('new') ? 'new' : q.has('force') ? 'force' : '';
    writes.push({ m: pathname.split('/')[3], path, mode, text: new TextDecoder().decode(body) });
    return answer?.(q) ?? Response.json({ entry: { path, exists: true, size: body.length, mtime: 1000 } });
  });
  return writes;
}

function askToSave() {
  const saved = saveScratch('m', 's1');
  const ask = useDialog.getState().current;
  if (ask?.kind !== 'saveAs') throw new Error('Missing Save As dialog');
  useDialog.setState({ current: undefined });
  return { ask, saved };
}

let hub: FakeHub;
let off: () => void;
beforeEach(async () => {
  localStorage.clear();
  hub = new FakeHub();
  hub.machine('m', [], layout('s1', 's2'));
  await hub.mount(readyMachine('m'));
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

  it('keeps guards per pane and preserves edits made while another pane closes', async ({ onTestFinished }) => {
    keepScratch('m', 's1', 'notes');
    const flush = editScratch('m', 's2', () => 'more');
    expect(scratchText('m', 's1')).toBe('notes');
    expect(unsavedPanes('m', ['view:s1']).map((g) => g.kept)).toEqual([true]);
    expect(anyUnsaved()).toBe(false);
    expect(allUnsaved()).toEqual([]);
    // Emptying it retires the earlier write.
    keepScratch('m', 's2', '');
    flush?.();
    expect(scratchText('m', 's2')).toBe('');
    expect(unsavedPanes('m', ['view:s2'])).toEqual([]);
    // The pane closed: the text goes.
    keepScratch('m', 's2', 'more');
    const stop = onUnsavedChange(() => {
      stop();
      keepScratch('m', 's1', 'newer');
    });
    onTestFinished(stop);
    hub.model.mutate('m', () => L.parseLayout(layout('s1')));
    expect(scratchText('m', 's2')).toBe('more');
    await settle();
    expect(scratchText('m', 's2')).toBe('');
    expect(unsavedPanes('m', ['view:s2'])).toEqual([]);
    expect(scratchText('m', 's1')).toBe('newer');
  });

  it('retains text and its guard through rejected writes, offline layouts and partial documents', async () => {
    keepScratch('m', 's2', 'draft');
    hub.refuse.add('doc.set');
    hub.model.mutate('m', () => L.parseLayout(layout('s1')));
    await settle();
    hub.push({ t: 'backend', m: 'm', state: 'error', code: 'machine_offline' });
    const fm = hub.machines.get('m')!;
    fm.layout = { ...layout('s1'), version: 3 };
    hub.handle({ t: 'sub', m: 'm' });
    await settle();
    expect(scratchText('m', 's2')).toBe('draft');
    expect(unsavedPanes('m', ['view:s2'])).toHaveLength(1);
    fm.layout = layout('s1');
    hub.event('m', 'doc', '', { name: 'layout', version: ++fm.version });
    await settle();
    expect(scratchText('m', 's2')).toBe('');
  });

  it('recovers typing before the first layout acknowledgement when the user opens a scratchpad again', async () => {
    const writing = hub.holdLayoutWrite();
    const opening = openScratchpad('m');
    const late = await writing;
    const { view, key } = L.pluginViews(hub.model.layout('m')!.workspaces[0], 'files', 'scratch').at(-1)!;
    const flush = editScratch('m', view.id, () => 'just typed');
    hub.push({ t: 'backend', m: 'm', state: 'error', code: 'machine_offline' });
    hub.machines.get('m')!.version++;
    hub.handle({ t: 'sub', m: 'm' });
    late();
    await opening;
    await settle();
    flush?.();
    expect(storage.read(SCRATCH_STORAGE, {})).toEqual({ ['m\n' + view.id]: { unplaced: 'just typed' } });
    off();
    off = followScratches();
    expect(L.locate(hub.layout('m')!, key)).toBeNull();
    expect(await openScratchpad('m')).toBe(key);
    expect(scratchText('m', view.id)).toBe('just typed');
    expect(storage.read(SCRATCH_STORAGE, {})).toEqual({ ['m\n' + view.id]: 'just typed' });
    hub.model.mutate('m', (l) => L.closePane(l, key));
    await settle();
    expect(scratchText('m', view.id)).toBe('');
  });

  it('waits for a complete machine list, even an empty one, and stops following on disposal', () => {
    useStore.setState({ machinesLoaded: false });
    keepScratch('other', 's1', 'kept');
    useStore.getState().upsertMachine(useStore.getState().machines.m);
    expect(scratchText('other', 's1')).toBe('kept');
    off();
    useStore.getState().setMachines([]);
    expect(scratchText('other', 's1')).toBe('kept');
    off = followScratches();
    expect(scratchText('other', 's1')).toBe('');
    keepScratch('m', 's1', 'kept');
    useStore.getState().setMachines([]);
    expect(scratchText('m', 's1')).toBe('');
  });

  it('preserves unknown rows and recovers only valid drafts written after startup', async () => {
    for (const raw of ['{', 'null', '[]', JSON.stringify({ version: 2, records: {} }), JSON.stringify({ 'gone\nid': 42, bad: 'opaque' })]) {
      off();
      storage.set(SCRATCH_STORAGE, raw);
      off = followScratches();
      keepScratch('m', 's1', '');
      expect(storage.get(SCRATCH_STORAGE)).toBe(raw);
      expect(unsavedPanes('gone', ['view:id'])).toEqual([]);
    }
    const unknown = { 'm\nfuture': { unplaced: 'leave', version: 2 } };
    storage.write(SCRATCH_STORAGE, { ...unknown, 'm\nlate': { unplaced: 'recover' } });
    expect(await openScratchpad('m')).toBe('view:late');
    expect(unsavedPanes('m', ['view:late'])).toHaveLength(1);
    keepScratch('m', 'late', '');
    expect(storage.read(SCRATCH_STORAGE, {})).toEqual(unknown);
  });

  it.each(['QuotaExceededError', 'SecurityError', 'future'])('keeps an unsaved draft available for Save after %s', async (failure) => {
    const original = failure === 'future' ? JSON.stringify({ version: 2, records: [] }) : null;
    if (original) storage.set(SCRATCH_STORAGE, original);
    const blocked = original
      ? undefined
      : vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
          throw new DOMException('', failure);
        });
    try {
      let input = 'draft';
      const flush = editScratch('m', 's1', () => input);
      flush?.();
      input = '';
      expect(scratchText('m', 's1')).toBe('draft');
      expect(anyUnsaved()).toBe(true);
      const writes = recordWrites();
      expect(await saveScratchTo('m', 's1', { m: 'm', path: '/tmp/notes' })).toBe(true);
      expect(writes).toHaveLength(1);
      expect(anyUnsaved()).toBe(false);
      expect(storage.get(SCRATCH_STORAGE)).toBe(original);
    } finally {
      blocked?.mockRestore();
    }
  });

  it('save as a file where the user says, asking before replacing one, and become its editor', async () => {
    const flush = editScratch('m', 's1', () => '# Plan\nship it');
    const writes = recordWrites((q) => {
      if (q.has('new'))
        return Response.json({ error: 'conflict', current: { path: q.get('path'), exists: true, size: 1, mtime: 1 } }, { status: 409 });
    });
    const { ask, saved } = askToSave();
    expect([ask.dir, ask.name]).toEqual(['/srv/app', 'Plan.md']);
    ask.resolve('/srv/app/Plan.md');
    // The file is there: asked first.
    await vi.waitFor(() => expect(useDialog.getState().current?.kind).toBe('confirm'));
    const confirm = useDialog.getState().current;
    if (confirm?.kind !== 'confirm') throw new Error('Missing replacement confirmation');
    useDialog.setState({ current: undefined });
    const writing = hub.holdLayoutWrite();
    confirm.resolve(true);
    const commit = await writing;
    expect(scratchText('m', 's1')).toBe('# Plan\nship it');
    expect(unsavedPanes('m', ['view:s1'])).toHaveLength(1);
    commit();
    expect(await saved).toBe(true);
    flush?.();
    expect(writes).toEqual(['new', 'force'].map((mode) => ({ m: 'm', mode, path: '/srv/app/Plan.md', text: '# Plan\nship it' })));
    await settle();
    const leaf = L.findLeaf(hub.layout('m')!, 'view:s1');
    expect(leaf && L.isPluginLeaf(leaf) && leaf.view).toEqual({ id: 's1', plugin: 'files', kind: 'editor', path: '/srv/app/Plan.md' });
    expect(scratchText('m', 's1')).toBe('');
    expect(unsavedPanes('m', ['view:s1'])).toEqual([]);
  });

  it('waits for the destination tab before closing a scratchpad saved to another machine', async () => {
    hub.machine('n', [], layout());
    useStore.getState().upsertMachine(readyMachine('n', { home: '/home/v' }));
    expect(hub.model.isSubscribed('n')).toBe(false);
    keepScratch('m', 's1', 'notes');
    const writes = recordWrites();
    const opening = hub.holdLayoutWrite();
    const saved = saveScratchTo('m', 's1', { m: 'n', path: '/home/v/notes.md' });
    const open = await opening;
    expect(L.findLeaf(hub.model.layout('m')!, 'view:s1')).toBeTruthy();
    const closing = hub.holdLayoutWrite();
    open();
    const close = await closing;
    expect(scratchText('m', 's1')).toBe('notes');
    close();
    expect(await saved).toBe(true);
    expect(writes).toEqual([{ m: 'n', mode: 'new', path: '/home/v/notes.md', text: 'notes' }]);
    expect(L.findLeaf(hub.layout('m')!, 'view:s1')).toBeFalsy();
    const opened = hub.layout('n')!.workspaces.flatMap((w) => L.pluginViews(w, 'files', 'editor'));
    expect(opened.map((v) => v.view.path)).toEqual(['/home/v/notes.md']);
    expect(scratchText('m', 's1')).toBe('');
  });

  it.each(['edited', 'unconfirmed'])('keeps an %s scratchpad after saving', async (kind) => {
    keepScratch('m', 's1', 'first');
    const writes = recordWrites(() => {
      if (kind === 'unconfirmed') return Response.json({});
      editScratch('m', 's1', () => 'later');
    });
    expect(await saveScratchTo('m', 's1', { m: 'm', path: '/srv/app/test' })).toBe(false);
    expect(scratchText('m', 's1')).toBe(kind === 'edited' ? 'later' : 'first');
    expect(unsavedPanes('m', ['view:s1'])).toHaveLength(1);
    expect(writes).toHaveLength(1);
  });

  it('keeps the draft when its editor layout is refused or the session retires before acknowledgement', async () => {
    keepScratch('m', 's1', 'draft');
    const to = { m: 'm', path: '/srv/app/test' };
    const writes = recordWrites();
    hub.refuse.add('doc.set');
    expect(await saveScratchTo('m', 's1', to)).toBe(false);
    await settle();
    expect(L.findLeaf(hub.model.layout('m')!, 'view:s1')).toMatchObject({ view: { kind: 'scratch' } });
    expect(scratchText('m', 's1')).toBe('draft');
    hub.refuse.clear();
    const writing = hub.holdLayoutWrite();
    const saved = saveScratchTo('m', 's1', to);
    const late = await writing;
    hub.push({ t: 'backend', m: 'm', state: 'error', code: 'machine_offline' });
    hub.machine('m');
    hub.handle({ t: 'sub', m: 'm' });
    late();
    expect(await saved).toBe(false);
    await settle();
    expect(L.findLeaf(hub.layout('m')!, 'view:s1')).toMatchObject({ view: { kind: 'scratch' } });
    expect(scratchText('m', 's1')).toBe('draft');
    expect(unsavedPanes('m', ['view:s1'])).toHaveLength(1);
    expect(writes).toHaveLength(2);
  });

  it('keep the text when the user cancels', async () => {
    keepScratch('m', 's1', 'draft');
    const { ask, saved } = askToSave();
    ask.resolve(undefined);
    expect(await saved).toBe(false);
    expect(scratchText('m', 's1')).toBe('draft');
  });
});
