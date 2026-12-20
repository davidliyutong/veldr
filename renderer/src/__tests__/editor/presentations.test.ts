// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { File } from 'lucide-react';
import * as L from '../../core/layout';
import { workingCopies, fileCopyUri } from '../../editor/workingCopy';
import { useDialog } from '@workspace/ui/dialogState';
import { actions } from '../../actions';
import { resetClosed, takeClosed } from '../../workbench/closedPanes';
import { wsKey } from '../../workbench/multiSelect';
import { capturePlacement, guardClose } from '../../actions/context';
import { unsavedPanes, allUnsaved } from '../../state/panes';
import { FakeHub, readyMachine, settle } from '../fakeTerms';
import { stubPlugin, withPlugins } from '../fixtures';
import { layoutOf, viewTab, workspaceOf, splitTab } from '../layoutFixtures';

withPlugins([
  stubPlugin('sample', {
    paneViews: {
      text: {
        title: () => '',
        icon: File,
        component: () => null,
        doc: (m, v) => fileCopyUri(m, String(v.path)),
      },
    },
  }),
]);
const view = (id: string, path = '/a', base = 'base') => ({ id, plugin: 'sample', kind: 'text', path, base });
const tabs = (...views: L.PluginView[]) => layoutOf(workspaceOf(views.map((v) => viewTab(v))));
afterEach(() => workingCopies.reset());

async function setup(layout = tabs(view('one')), terminals: string[] = []) {
  const hub = new FakeHub();
  const fm = hub.machine(
    'm',
    terminals.map((t) => FakeHub.term(t)),
    L.sharedLayout(layout),
  );
  await hub.mount(readyMachine('m'));
  const { copy, release } = workingCopies.acquire({ uri: fileCopyUri('m', '/a'), path: '/a', m: 'm', name: 'a' }, 'view:one');
  const edit = () => copy.updateContent({ dirty: true, hydrated: true });
  edit();
  release();
  const model = hub.model;
  const update = async (next: unknown) => {
    const parsed = L.readLayoutDocument(next);
    fm.layout = parsed.kind === 'complete' ? L.sharedLayout(parsed.layout) : next;
    hub.event('m', 'doc', '', { name: 'layout', version: ++fm.version });
    await settle();
  };
  const shown = () => model.presented('m')!;
  const held = () => L.layoutViews(shown()).filter((v) => v.key.startsWith('held:'));
  return { hub, model, copy, edit, update, shown, held };
}

it('holds the old document through replacement, a partial snapshot, deletion of all workspaces and offline close', async () => {
  const { hub, model, copy, update, held } = await setup();
  await update(tabs(view('one', '/b')));
  const record = held()[0];
  expect(record).toMatchObject({ view: { path: '/a' } });
  expect(L.layoutViews(model.layout('m')!)[0].view.path).toBe('/b');
  await update(tabs(view('one', '/b'), view('two')));
  expect(held()[0].key).toBe(record.key);
  expect(unsavedPanes('m', [record.key])).toHaveLength(0);
  expect(unsavedPanes('m', [record.key, 'view:two'])).toHaveLength(1);
  await update({ version: 2, workspaces: [{ id: 'other', tabs: [null] }] });
  expect(held()[0].key).toBe(record.key);
  await update(layoutOf([]));
  expect(held()[0].key).toBe(record.key);
  model.connection.close();
  expect(held()[0].key).toBe(record.key);
  expect(guardClose('m', [record.key])([record.key])).toBe(true);
  expect(await model.closePresentations('m', [record.key])).toBeTruthy();
  expect(copy.disposed).toBe(false);
  expect(held()).toHaveLength(1);
  expect(await model.closePresentations('m', [held()[0].key])).toBeTruthy();
  expect(copy.disposed).toBe(true);
  expect(hub.calls.filter((c) => c.method === 'doc.set')).toHaveLength(0);
});
it('a local bulk close leaves the covered shared view untouched', async () => {
  const pair = (path: string) => layoutOf(workspaceOf([splitTab({ view: view('one', path) }, { view: view('two', '/other') })]));
  const { hub, model, update, held, shown } = await setup(pair('/a'));
  await update(pair('/b'));
  const keys = L.tabPanes(shown().workspaces[0].tabs[0]);
  expect(keys).toEqual([held()[0].key, 'view:two']);
  expect(await model.closePresentations('m', keys, ['wwwwwwww'])).toBeTruthy();
  expect(L.layoutViews(hub.layout('m')!)).toEqual([{ key: 'view:one', view: view('one', '/b') }]);
  expect(allUnsaved()).toEqual([]);
});
it('invalidates a question after only the baseline of its view changes', async () => {
  const { update, held } = await setup();
  const valid = guardClose('m', ['view:one']);
  const placed = capturePlacement('m', 'view:one');
  expect(placed()).toBe(true);
  expect(valid(['view:one'])).toBe(true);
  await update(tabs(view('one', '/a', 'new')));
  expect(valid(['view:one'])).toBe(false);
  expect(placed()).toBe(false);
  expect(held()).toHaveLength(0);
});
it.each(['edit', 'refuse', 'disconnect'] as const)('retains an unacknowledged revision at its position after %s', async (event) => {
  const { model, hub, copy, edit, held } = await setup();
  const release = hub.holdLayoutWrite();
  const close = model.closePresentations('m', ['view:one']);
  const reply = await release;
  expect(held()).toHaveLength(0);
  if (event === 'edit') edit();
  if (event === 'refuse') hub.refuse.add('doc.set');
  if (event === 'disconnect') model.connection.close();
  else reply();
  expect(!!(await close)).toBe(event === 'edit');
  expect(copy.disposed).toBe(false);
  expect(held()).toHaveLength(1);
  expect(unsavedPanes('m', [held()[0].key])).toHaveLength(1);
});
it('keeps a draft opened again while its last close awaits a receipt', async () => {
  const { hub, model, copy, held } = await setup();
  const sent = hub.holdLayoutWrite();
  const close = model.closePresentations('m', ['view:one']);
  const reply = await sent;
  model.mutate('m', (l) => L.openPane(l, { view: view('later') }));
  reply();
  expect(await close).toBeTruthy();
  expect(held()).toHaveLength(0);
  expect(copy.disposed).toBe(false);
  expect(unsavedPanes('m', ['view:later'])).toHaveLength(1);
});

it('settles the submitted close even when the next write in its batch fails', async () => {
  const { hub, model, copy } = await setup(tabs(view('one'), view('two', '/b')));
  const sent = hub.holdLayoutWrite();
  const first = model.closePresentations('m', ['view:one']);
  const release = await sent;
  const next = hub.holdLayoutWrite();
  const second = model.closePresentations('m', ['view:two']);
  release();
  const reject = await next;
  expect(await first).toBeTruthy();
  expect(copy.disposed).toBe(true);
  hub.refuse.add('doc.set');
  reject();
  expect(await second).toBe(false);
});
it('does not authorize discard from a close coalesced away before dispatch', async () => {
  const { hub, model, copy, held } = await setup(tabs(view('one'), view('two', '/b')));
  const sent = hub.holdLayoutWrite();
  model.mutate('m', (l) => L.renameTab(l, 'wwwwwwww', 1, 'second'));
  const reply = await sent;
  const close = model.closePresentations('m', ['view:one']);
  model.mutate('m', (l) => L.openPane(l, { view: view('one') }));
  reply();
  expect(await close).toBe(false);
  expect(copy.dirty).toBe(true);
  expect(held()).toHaveLength(1);
});
it('preserves a split when its dirty panes disappear together or in sequence', async () => {
  const both = layoutOf(workspaceOf([splitTab({ view: view('one') }, { view: view('two') })]));
  const { update, shown, held, model } = await setup(both);
  await update(tabs(view('two')));
  const first = held()[0].key;
  expect(L.tabPanes(shown().workspaces[0].tabs[0])).toEqual([first, 'view:two']);
  await update(layoutOf([]));
  expect(shown().workspaces[0].tabs).toHaveLength(1);
  expect(L.tabPanes(shown().workspaces[0].tabs[0])).toEqual([first, held()[1].key]);
  expect(await model.closePresentations('m', [first])).toBeTruthy();
  expect(held()).toHaveLength(1);
});
it('does not remove a reviewed local revision changed during a mixed close', async () => {
  const { update, model, hub, held, edit, copy } = await setup(tabs(view('one'), view('two', '/b')));
  await update(tabs(view('two', '/b')));
  const id = held()[0].key;
  const sent = hub.holdLayoutWrite();
  const close = model.closePresentations('m', [id, 'view:two']);
  const reply = await sent;
  edit();
  reply();
  expect(await close).toBeTruthy();
  expect(held()[0].key).toBe(id);
  expect(copy.dirty).toBe(true);
});
function dismiss(discard = false) {
  const question = useDialog.getState().current;
  if (question?.kind !== 'confirm') throw new Error('missing question');
  useDialog.setState({ current: undefined });
  question.resolve(false, undefined, discard);
}
it('asks again before discarding a later revision and honors cancellation', async () => {
  const { edit, model, copy, hub } = await setup();
  const close = actions.closePane('m', 'view:one');
  edit();
  dismiss(true);
  await settle();
  dismiss();
  await close;
  expect(copy.dirty).toBe(true);
  expect(L.layoutViews(model.presented('m')!)).toHaveLength(1);
  expect(hub.calls.some((c) => c.method === 'doc.set')).toBe(false);
});
it('two concurrent closes cannot skip the last presentation question', async () => {
  const { model, copy } = await setup(tabs(view('one'), view('two')));
  const both = Promise.all([actions.closePane('m', 'view:one'), actions.closePane('m', 'view:two')]);
  await settle();
  dismiss();
  await both;
  expect(L.layoutViews(model.presented('m')!)).toHaveLength(1);
  expect(copy.dirty).toBe(true);
});

it('a workspace closed over a hidden replacement records only the visible terminal for undo', async () => {
  const pair = (path: string) => layoutOf(workspaceOf([splitTab({ view: view('one', path) }, { terminal: 't1' })]));
  const { hub, update, held } = await setup(pair('/a'), ['t1']);
  resetClosed(30000);
  try {
    await update(pair('/b'));
    const closing = actions.closeWorkspaces('m', ['wwwwwwww']);
    dismiss(true);
    await closing;
    const { tabs, workspaces } = takeClosed();
    expect(held()).toHaveLength(0);
    expect(workspaces).toHaveLength(0);
    expect(tabs.map((t) => t.closed)).toEqual([['t1']]);
    expect(tabs[0].terminals).toEqual(['t1']);
    expect(L.hasHeld(tabs[0].tab)).toBe(false);
    expect(L.layoutViews(hub.layout('m')!)).toEqual([{ key: 'view:one', view: view('one', '/b') }]);
    expect(L.layoutTerminals(hub.layout('m')!)).toEqual([]);
  } finally {
    resetClosed();
  }
});
it('closing only the local document leaves even an empty shared workspace alone', async () => {
  const { update, hub } = await setup();
  await update(tabs());
  const closing = actions.closeWorkspaces('m', ['wwwwwwww']);
  dismiss(true);
  await closing;
  expect(allUnsaved()).toEqual([]);
  expect(hub.layout('m')).toEqual(tabs());
  expect(hub.calls.filter((c) => c.method === 'doc.set')).toHaveLength(0);
});
it('two different baselines of one editable file count as two presentations', async () => {
  const { model, copy } = await setup(tabs(view('one', '/a', 'head'), view('two', '/a', 'index')));
  await actions.closePane('m', 'view:one');
  expect(copy.dirty).toBe(true);
  expect(L.layoutViews(model.presented('m')!).map((v) => v.view.base)).toEqual(['index']);
  const last = actions.closePane('m', 'view:two');
  dismiss(true);
  await last;
  expect(copy.disposed).toBe(true);
});

it('closing across machines discards only the draft whose machine accepted the close', async () => {
  const hub = new FakeHub();
  const machines = ['a', 'b'];
  for (const m of machines) hub.machine(m, [], tabs(view('one')));
  await hub.mount(...machines.map((m) => readyMachine(m)));
  const [accepted, refused] = machines.map((m) => {
    const { copy, release } = workingCopies.acquire({ m, uri: fileCopyUri(m, '/a'), path: '/a', name: 'a' }, 'view:one');
    copy.updateContent({ dirty: true, hydrated: true });
    release();
    return copy;
  });
  resetClosed(30000);
  try {
    const closing = actions.closeWorkspacesOf(machines.map((m) => wsKey(m, 'wwwwwwww')));
    // The second machine has already advanced past the revision reviewed.
    hub.machines.get('b')!.version++;
    dismiss(true);
    await closing;
    await settle();
    expect(accepted.disposed).toBe(true);
    expect(refused.dirty && !refused.disposed).toBe(true);
    expect(hub.layout('a')?.workspaces).toHaveLength(0);
    expect(hub.layout('b')?.workspaces).toHaveLength(1);
    expect(L.layoutViews(hub.model.presented('b')!)[0]?.key).toMatch(/^held:/);
    expect(takeClosed().workspaces.map((w) => w.m)).toEqual(['a']);
  } finally {
    resetClosed();
  }
});
