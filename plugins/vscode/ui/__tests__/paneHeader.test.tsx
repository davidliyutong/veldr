// @vitest-environment jsdom
//
// VS Code's pane header contributions: terminal header buttons open changes
// in VS Code beside the pane, and a VS Code pane header names its folder and
// closes without ending a terminal.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { FakeHub, readyMachine, settle } from '@test/hub';
import { splitLayout } from '@test/layout';
import { vscodeOn } from '@test/settings';
import { withPlugins } from '@test/plugins';
import { tooltipText } from '@workspace/ui/testing';
import * as L from '@host/layout';

const command = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock('../bridge', () => ({
  bridge: { command: (...a: unknown[]) => command(...a) },
  hasFrame: () => false,
  noteFocusedTerminal: () => {},
  resetBridgeState: () => {},
  sendTarget: () => undefined,
}));

import { PaneHeader } from '../../../../renderer/src/components/PaneHeader';
import { vscodePlugin } from '..';

describe('VS Code PaneHeader contributions', () => {
  const vscodeButtons = ['Open in VS Code', 'Show Changes in VS Code', 'Open Git Graph'];
  const paneButtons = ['Split Right', 'Split Down', 'Maximize Pane', 'More Pane Actions', 'Close Pane'];
  let hub: FakeHub;
  const ui = withTestRoot();
  const buttons = () => [...ui.host.querySelectorAll('button')];
  const render = (pane = 'p1', leaf: L.Leaf = { terminal: 'p1' }) =>
    ui.render(createElement(PaneHeader, { m: 'm', pane, leaf, ws: 'w1w1w1w1', focused: false, zoomed: false }));

  withPlugins([vscodePlugin]);

  beforeEach(async () => {
    vscodeOn();
    command.mockClear();
    hub = new FakeHub();
    hub.machine(
      'm',
      [FakeHub.term('p1', { cwd: '/home/u/src', labels: { name: 'build' } }), FakeHub.term('p2', { cwd: '/tmp' })],
      splitLayout({ terminal: 'p1' }, { terminal: 'p2' }, { id: 'w1w1w1w1', name: 'one', focused: 'p2' }),
    );
    await hub.mount(readyMachine('m', { kind: 'local' }));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('adds VS Code header buttons to terminal panes and opens diff beside the pane', async () => {
    await render();
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual([...vscodeButtons, ...paneButtons]);
    await act(async () => buttons()[1].click());
    await act(settle);
    expect(command).toHaveBeenLastCalledWith('m', expect.any(String), '/home/u/src', { cmd: 'openDiff', repo: '/home/u/src' }, true);
    const [view] = L.codeViews(L.parseLayout(hub.layout('m')).workspaces[0]);
    expect(L.parseLayout(hub.layout('m')).workspaces[0].tabs[0].root).toMatchObject({
      children: [{ split: 'horizontal', children: [{ terminal: 'p1' }, { code: view.view }] }, { terminal: 'p2' }],
    });
  });

  it("names a VS Code pane by its folder and has VS Code's buttons", async () => {
    hub.model.mutate('m', (l) => L.splitPane(l, 'p2', 'vertical', { code: { id: 'c1', folder: '/home/u/src/app' } }));
    await render('code:c1', { code: { id: 'c1', folder: '/home/u/src/app' } });
    expect(ui.host.querySelector('.pane-title')?.textContent).toBe('app');
    expect(tooltipText(ui.host.querySelector<HTMLElement>('.pane-title')!)).toBe('VS Code · /home/u/src/app');
    expect(ui.host.querySelector('.pane-cwd')?.textContent).toBe('~/src/app');
    expect(ui.host.querySelector('.code-icon')).not.toBeNull();
    expect(buttons().map((b) => b.getAttribute('aria-label'))).toEqual(paneButtons);
    await act(async () => buttons()[4].click());
    await act(settle);
    expect(L.findLeaf(L.parseLayout(hub.layout('m')), 'code:c1')).toBeNull();
    expect(hub.calls.filter((c) => c.method === 'terminal.kill')).toEqual([]);
  });
});
