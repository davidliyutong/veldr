// @vitest-environment jsdom
import { afterEach, expect, it } from 'vitest';
import { withPlugins } from '@test/plugins';
import { useDetachedTabs } from '@host/detachedWindow';
import { FakeHub, readyMachine, settle } from '@test/hub';
import { layoutOf, workspaceOf, viewTab, splitTab } from '@test/layout';
import { filesPlugin } from '../index';
import { followMove } from '../followMove';
import { fileCopyUri, workingCopies, changeFiles } from '@host/documents';
import * as L from '@host/layout';
import { answerConfirm } from '../../../../renderer/src/__tests__/answerDialog';
import { unsavedPanes } from '../../../../renderer/src/state/panes';

withPlugins([filesPlugin]);
const tab = (id: string, path: string) => viewTab({ id, plugin: 'files', kind: 'editor', path });
const layout = (path = '/from/a') => layoutOf(workspaceOf([tab('source', path), tab('target', '/to/a')]));
async function setup(dirtyTarget = false) {
  const hub = new FakeHub();
  const fm = hub.machine('m', [], layout());
  await hub.mount(readyMachine('m'));
  const model = hub.model;
  const before = model.presented('m')!;
  function mount(path: string, pane: string, dirty: boolean) {
    const { copy } = workingCopies.acquire({ uri: fileCopyUri('m', path), m: 'm', path, name: 'a' }, pane);
    if (dirty) copy.updateContent({ dirty: true, hydrated: true });
    return copy;
  }
  const source = mount('/from/a', 'view:source', true);
  const target = mount('/to/a', 'view:target', dirtyTarget);
  const move = (again = false) =>
    changeFiles('m', ['/from'], ['/to'], async (change) => {
      if (again) target.updateContent({ dirty: true, hydrated: true });
      change.replaced('/to');
      followMove('m', [['/from', '/to']], before);
    });
  const views = () => L.layoutViews(model.presented('m')!);
  const publish = async (l: L.Layout) => {
    fm.layout = l;
    hub.event('m', 'doc', '', { name: 'layout', version: ++fm.version });
    await settle();
  };
  return { source, target, model, hub, move, views, publish };
}
afterEach(() => workingCopies.reset());
it.each(['clean', 'reviewed', 'edited'] as const)('preserves the right instances on move to a %s target', async (kind) => {
  const { source, target, move, views } = await setup(kind !== 'clean');
  const writing = move(kind === 'edited');
  if (kind !== 'clean') await answerConfirm();
  await writing;
  await settle();
  const preserve = kind === 'edited';
  expect(target.disposed).toBe(!preserve);
  expect(workingCopies.get(fileCopyUri('m', '/to/a'))).toBe(preserve ? target : source);
  expect(source.dirty).toBe(true);
  expect(views().map((v) => v.view.path)).toEqual([preserve ? '/from/a' : '/to/a', '/to/a']);
  expect(unsavedPanes('m', ['view:source'])).toHaveLength(preserve ? 1 : 0);
});
it('a refusal keeps an operation-local binding through rollback until the shared view changes again', async () => {
  const { model, source, hub, move, publish, views } = await setup();
  hub.refuse.add('doc.set');
  await move();
  await settle();
  expect(L.layoutViews(model.layout('m')!)[0].view.path).toBe('/from/a');
  expect(views()[0].view.path).toBe('/to/a');
  const saved: string[] = [];
  const stop = workingCopies.registerSave('file', async (copy) => {
    saved.push(copy.path);
    return true;
  });
  try {
    await source.save();
  } finally {
    stop();
  }
  expect(saved).toEqual(['/to/a']);
  await publish(layout('/else'));
  const held = views().find((v) => v.key.startsWith('held:'));
  expect(held?.view.path).toBe('/to/a');
  expect(L.layoutViews(model.layout('m')!)[0].view.path).toBe('/else');
});
it('a retarget during the operation moves only the held source and leaves a new view of the old path alone', async () => {
  const { publish, move, views, model } = await setup();
  await publish(layoutOf(workspaceOf([tab('source', '/else'), tab('new', '/from/a')])));
  await move();
  await settle();
  expect(views().find((v) => v.key.startsWith('held:'))?.view.path).toBe('/to/a');
  expect(L.layoutViews(model.layout('m')!).map((v) => v.view.path)).toEqual(['/else', '/from/a']);
});

it('an intermediate acknowledgement of consecutive moves keeps the remaining binding on both panes', async () => {
  const { move, model, hub, views, source, publish } = await setup();
  const first = hub.holdLayoutWrite();
  await move();
  const ack = await first;
  const second = hub.holdLayoutWrite();
  followMove('m', [['/to', '/last']], model.presented('m'));
  ack();
  const reject = await second;
  hub.refuse.add('doc.set');
  reject();
  await settle();
  expect(L.layoutViews(model.layout('m')!).map((v) => v.view.path)).toEqual(['/to/a', '/to/a']);
  expect(views().map((v) => [v.key, v.view.path])).toEqual([
    ['view:source', '/last/a'],
    ['view:target', '/last/a'],
  ]);
  expect(workingCopies.get(fileCopyUri('m', '/last/a'))).toBe(source);
  await publish(layoutOf(workspaceOf([tab('source', '/last/a'), tab('target', '/last/a')])));
  await publish(layoutOf(workspaceOf([tab('source', '/from/a')])));
  expect(L.layoutViews(model.layout('m')!)[0].view.path).toBe('/from/a');
  expect(views().filter((v) => v.key.startsWith('held:'))).toHaveLength(2);
});

it('a move follows the original draft when another window receives its shared key', async ({ onTestFinished }) => {
  const { move, publish, views } = await setup();
  const previous = useDetachedTabs.getState();
  onTestFinished(() => useDetachedTabs.setState(previous));
  useDetachedTabs.setState({ records: { win: { m: 'm', winId: 'win', panes: ['view:target'] } } });
  const view = (id: string, path: string) => ({ view: { id, path, plugin: 'files', kind: 'editor' } });
  await publish(layoutOf(workspaceOf([splitTab(view('target', '/to/a'), view('source', '/other'))])));
  const held = views().find((v) => L.isHeld(v.key))!;
  expect(held.view.path).toBe('/from/a');
  await move();
  await settle();
  expect(views().find((v) => v.key === 'view:source')?.view.path).toBe('/other');
  expect(views().find((v) => v.key === held.key)?.view.path).toBe('/to/a');
});
