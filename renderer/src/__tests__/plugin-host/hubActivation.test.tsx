// @vitest-environment jsdom

import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { withTestRoot } from '@test/teardown';
import { restartRequest, type PluginsDocument } from '@workspace/client-core/plugins';
import { activation, pluginFeed, refreshPlugins, useHubPlugins } from '../../core/hubPlugins';
import { uiFeed } from '../../core/uiCapabilities';
import { pluginName } from '../../plugin-host/registry';
import { PluginRestart } from '../../components/settings/PluginRestart';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import { answerConfirm } from '../answerDialog';

const ui = withTestRoot();
const initial = useHubPlugins.getInitialState();
afterEach(async () => {
  await ui.unmount();
  useHubPlugins.setState(initial, true);
  vi.unstubAllGlobals();
});

function pendingResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function snapshot(revision: number, bootId = 'process'): PluginsDocument {
  return {
    hubId: 'remote',
    bootId,
    revision,
    generation: 1,
    catalogRevision: 1,
    capabilities: [],
    hubRestartRequired: false,
    plugins: [
      {
        id: 'ai',
        desired: true,
        applied: true,
        reload: false,
        state: { kind: 'active', activation: { plugin: 'ai', generation: 1, seq: revision } },
      },
      { id: 'gui', desired: true, applied: true, reload: true, state: { kind: 'failed', code: 'activate_failed' } },
    ],
  };
}

it('a remote snapshot cannot enable dictation or outrun pushes on either connection', async () => {
  const initialRead = pendingResponse();
  const localRead = pendingResponse();
  vi.stubGlobal('fetch', (path: string) => (path === '/api/plugins' ? initialRead.promise : localRead.promise));
  const remote = pluginFeed();
  const local = uiFeed();
  remote.receive(snapshot(4));
  expect(activation('speech')).toBeUndefined();
  local.receive({ bootId: 'local', revision: 5, available: { speech: 20 } });
  expect(activation('speech')).toBe('local/20');
  remote.receive(snapshot(5, 'foreign'));
  remote.receive({ ...snapshot(5), hubId: 'other' });
  await act(async () => {
    initialRead.resolve(Response.json(snapshot(1)));
    localRead.resolve(Response.json({ bootId: 'local', revision: 1, available: {} }));
  });
  expect(activation('ai')).toBe('process/4');
  expect(activation('speech')).toBe('local/20');
  remote.close();
  local.close();
  const reconnect = pluginFeed();
  reconnect.receive(snapshot(1, 'new'));
  remote.receive(snapshot(6));
  local.receive({ bootId: 'local', revision: 6, available: { speech: 21 } });
  expect(activation('ai')).toBe('new/1');
  expect(activation('speech')).toBeUndefined();
  reconnect.close();
});

it('a late acceptance never rolls back progress and a changed selection requires a fresh confirmation', async () => {
  const requests: unknown[] = [];
  const reply = pendingResponse();
  vi.stubGlobal('fetch', (_path: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return reply.promise.then((r) => r.clone());
  });
  const doc = snapshot(1);
  const prior = restartRequest(doc);
  useStore.getState().setConnected(true);
  useHubPlugins.setState({ document: doc });
  await ui.renderAsync(<PluginRestart />);
  const button = () => ui.host.querySelector('button')!;
  await act(async () => button().click());
  await act(async () => {
    await answerConfirm();
  });
  expect(requests).toEqual([prior]);
  const result: PluginsDocument = {
    ...doc,
    revision: 4,
    generation: 2,
    plugins: doc.plugins.map((p) => ({ ...p, state: { kind: 'failed', code: 'activate_failed' } })),
    restart: { id: 'r', phase: 'finished', request: prior },
  };
  await act(async () => refreshPlugins(result));
  await act(async () => reply.resolve(Response.json({ restart: 'r' }, { status: 202 })));
  expect(button().textContent).toBe(t('plugins.restart.retry'));
  const changed = { ...result, revision: 5, plugins: result.plugins.map((p) => (p.reload ? { ...p, desired: false } : p)) };
  await act(async () => refreshPlugins(changed));
  expect(button().textContent).toBe(t('plugins.restart.action'));
  expect(requests).toHaveLength(1);
  await act(async () => button().click());
  await act(async () => {
    await answerConfirm();
  });
  expect(requests).toEqual([prior, restartRequest(changed)]);
  await act(async () => refreshPlugins({ ...changed, revision: 6, hubRestartRequired: true }));
  expect(button()).toBeNull();
});

it('a pending replacement needs confirmation even without a switch change, and a new version invalidates the dialog', async () => {
  const post = vi.fn(async () => Response.json({ restart: 'new' }, { status: 202 }));
  vi.stubGlobal('fetch', post);
  const base = snapshot(1);
  const row = { ...base.plugins[0]!, reload: true, pending: 'replace' as const };
  const doc = { ...base, plugins: [row] };
  useStore.getState().setConnected(true);
  useHubPlugins.setState({ document: doc });
  await ui.renderAsync(<PluginRestart />);
  const open = () => act(async () => ui.host.querySelector('button')!.click());
  const names = pluginName(row.id);
  await open();
  await act(async () => refreshPlugins({ ...doc, revision: 2, catalogRevision: 2 }));
  await act(async () => {
    const dialog = await answerConfirm();
    expect(dialog.message).toContain(t('plugins.restart.replace', { names }));
  });
  expect(post).not.toHaveBeenCalled();
  expect(ui.host.textContent).toContain(t('error.plugins_changed'));

  const removal: PluginsDocument = { ...doc, revision: 3, catalogRevision: 3, plugins: [{ ...row, pending: 'remove', desired: false }] };
  await act(async () => refreshPlugins(removal));
  await open();
  await act(async () => {
    const dialog = await answerConfirm();
    expect(dialog.message).toContain(t('plugins.restart.remove', { names, n: 0 }));
    expect(dialog.message).not.toContain(t('plugins.restart.turnOff', { names, n: 0 }));
  });
  expect(post).toHaveBeenCalledWith('/api/plugins/restart', expect.objectContaining({ body: JSON.stringify(restartRequest(removal)) }));
});

it('a failed hot plugin alone cannot start a generation change', async () => {
  const doc = snapshot(1);
  useHubPlugins.setState({
    document: { ...doc, plugins: [{ ...doc.plugins[0]!, state: { kind: 'failed', code: 'activate_failed' } }] },
  });
  await ui.renderAsync(<PluginRestart />);
  expect(ui.host.childElementCount).toBe(0);
});
