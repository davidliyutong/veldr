// @vitest-environment jsdom
//
// VS Code frames in detached windows: CodeLayer drops a hidden VS Code frame
// as soon as its pane moves to a detached window.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { FakeHub, readyMachine, settle } from '@test/hub';
import { layoutOf, workspaceOf } from '@test/layout';
import { stubPlugin, withPlugins } from '@test/plugins';
import { useDetachedTabs } from '@host/detachedWindow';
import { useSettings } from '@host/settings';
import { CodeLayer } from '../CodeLayer';
import { useFrames as useCodeFrames } from '../frames';

const ui = withTestRoot();

describe('VS Code detached window frames', () => {
  withPlugins([stubPlugin('vscode')]);

  beforeEach(() => {
    useSettings.setState({
      client: 'desktop',
      values: { 'plugins.vscode.enabled': { value: true, source: 'global' } },
    });
    useDetachedTabs.setState({ records: {} });
    useCodeFrames.setState({ frames: {}, shown: {}, stopped: {}, windows: {} });
  });

  afterEach(async () => {
    await ui.unmount();
    useDetachedTabs.setState({ records: {} });
    useCodeFrames.setState({ frames: {}, shown: {}, stopped: {}, windows: {} });
    vi.restoreAllMocks();
  });

  it('retains the shared VS Code frame once its pane moves to a detached window', async () => {
    const hub = new FakeHub();
    const codeLayout = layoutOf(
      workspaceOf([{ id: 'c1', root: { code: { id: 'c1', folder: '/tmp' } }, focused: 'code:c1' }], {
        id: 'ws1',
        name: 'demo',
        cwd: '/tmp',
      }),
    );
    hub.machine('local', [], codeLayout);
    await hub.mount(readyMachine('local', { kind: 'local', label: 'Local' }));
    await settle();

    await act(async () => {
      useCodeFrames.setState({ frames: { 'local|c1': { m: 'local', id: 'c1', folder: '/tmp', hidden: Date.now(), load: 0 } }, shown: {} });
      ui.draw(createElement(CodeLayer));
    });
    expect(useCodeFrames.getState().frames['local|c1']).toBeDefined();

    await act(async () => {
      useDetachedTabs.setState({ records: { wc: { winId: 'wc', m: 'local', panes: ['code:c1'] } } });
    });
    expect(useCodeFrames.getState().frames['local|c1']).toBeDefined();
  });
});
