// @vitest-environment jsdom
//
// What a panel acts on (workbench/panelScope.ts usePanelScope) and the kit's
// scope selector that shows it (ui/ScopeSelector.tsx): following the pane
// (the machine shown for the sidebar's panel, its own pane's for a panel in
// a pane) unless pinned, each instance pinned on its own and kept in this
// browser, a pin whose machine is gone following again; the selector's
// first option follows and shows what, the others pin, the wheel steps.

import { beforeEach, describe, expect, it } from 'vitest';
import { act, createElement, useState } from 'react';
import { withTestRoot } from '@test/teardown';

import { storage } from '@workspace/client-core/brand';
import { loadIds, loadPanelScopes, loadPref, useStore } from '../../state/store';
import { FakeHub, readyMachine, seedMachines, settle } from '../fakeTerms';
import { layoutOf, termTab, viewTab, workspaceOf } from '../layoutFixtures';
import {
  panelScopeKey,
  SIDEBAR,
  usePanelScope,
  useWorkbenchTarget,
  type PanelScope,
  type WorkbenchTargetScope,
} from '../../workbench/panelScope';
import { FOLLOW, ScopeSelector } from '@workspace/ui/ScopeSelector';
import { t } from '../../i18n';

const ui = withTestRoot();
let hub: FakeHub;

const machine = (id: string, home?: string) => readyMachine(id, { label: id.toUpperCase(), ...(home ? { home } : { info: null }) });

beforeEach(async () => {
  localStorage.clear();
  useStore.setState({ panelScopes: {} });
  hub = new FakeHub();
  hub.machine(
    'm',
    [FakeHub.term('t1')],
    layoutOf([workspaceOf([termTab('t1')], { id: 'mw1mw1mw', name: 'one' }), workspaceOf([], { id: 'mw2mw2mw', name: 'two' })], 1),
  );
  hub.machine(
    'n',
    [],
    layoutOf(workspaceOf([viewTab({ id: 'tm', plugin: 'monitor', kind: 'panel', panel: 'monitor' })], { id: 'nw1nw1nw', name: 'there' })),
  );
  hub.install();
  seedMachines([machine('m'), machine('n')], 'm');
  hub.model.subscribe('m');
  hub.model.subscribe('n');
  await settle();
});

it('restores independent panel pins and list preferences without broadening invalid targets', () => {
  storage.set('panelScopes', 'null');
  expect(loadPanelScopes()).toEqual({});
  storage.set(
    'panelScopes',
    JSON.stringify({
      'files#sidebar': { m: 'm', ws: 1 },
      'git#sidebar': { m: 'n', repo: ['/repo'] },
      'monitor#sidebar': { m: 'n' },
      'other#sidebar': { m: 'pending', ws: 'w' },
    }),
  );
  expect(loadPanelScopes()).toEqual({ 'monitor#sidebar': { m: 'n' }, 'other#sidebar': { m: 'pending', ws: 'w' } });
  storage.set('railOrder', '{}');
  expect(loadIds('railOrder')).toEqual([]);
  storage.set('railOrder', JSON.stringify(['files', 3, '', 'files', 'other']));
  expect(loadIds('railOrder')).toEqual(['files', 'other']);
});

/** Draws usePanelScope of a panel's instance; the latest result. */
function probe(panel: string, instance?: string) {
  const seen: { current?: PanelScope } = {};
  function Probe() {
    seen.current = usePanelScope(panel, instance);
    return null;
  }
  ui.render(createElement(Probe));
  return seen;
}

describe('usePanelScope', () => {
  it('follows the machine shown and its workspace in the sidebar, until pinned', async () => {
    const s = probe('monitor');
    expect(s.current).toMatchObject({ following: true, m: 'm', ws: 'mw2mw2mw', followed: { m: 'm', ws: 'mw2mw2mw' }, pinned: undefined });
    await act(async () => hub.model.navigate('m', { workspace: 'mw1mw1mw' }));
    expect(s.current).toMatchObject({ m: 'm', ws: 'mw1mw1mw' });
    await act(async () => s.current!.pin({ m: 'n' }));
    expect(s.current).toMatchObject({ following: false, m: 'n', ws: undefined, followed: { m: 'm' } });
    // The machine shown changes; the pinned panel stays.
    await act(async () => useStore.getState().selectMachine('n'));
    expect(s.current).toMatchObject({ following: false, m: 'n' });
    await act(async () => s.current!.pin(undefined));
    expect(s.current).toMatchObject({ following: true, m: 'n' });
  });

  it('keeps each instance’s pin in this browser, and follows again when the machine pinned is gone', async () => {
    const s = probe('monitor', SIDEBAR);
    await act(async () => s.current!.pin({ m: 'n', repo: '/src' }));
    expect(loadPref('panelScopes', {})).toEqual({ [panelScopeKey('monitor', SIDEBAR)]: { m: 'n', repo: '/src' } });
    expect(s.current).toMatchObject({ m: 'n', repo: '/src' });
    // Another instance of the same panel is its own.
    const other = probe('monitor', 'view:elsewhere');
    expect(other.current).toMatchObject({ following: true, pinned: undefined });
    await act(async () => useStore.getState().setMachines([machine('m')]));
    const again = probe('monitor', SIDEBAR);
    expect(again.current).toMatchObject({ following: true, m: 'm', pinned: { m: 'n', repo: '/src' } });
  });

  it('follows its own pane’s machine and workspace when opened in a pane', () => {
    const s = probe('monitor', 'view:tm');
    expect(s.current).toMatchObject({ following: true, m: 'n', ws: 'nw1nw1nw', followed: { m: 'n', ws: 'nw1nw1nw' } });
  });

  it('useWorkbenchTarget resolves the locked background machine’s active workspace and terminal directory instead of falling back to home', async () => {
    hub.machine(
      'bg',
      [FakeHub.term('bg1', { cwd: '/srv/train/exp1' })],
      layoutOf(workspaceOf([termTab('bg1')], { id: 'bgw1bgw1', name: 'train', cwd: '/srv/train' })),
    );
    seedMachines([machine('m', '/home/m'), machine('bg', '/home/bg')], 'm');
    hub.model.subscribe('bg');
    await settle();

    const seen: { current?: WorkbenchTargetScope } = {};
    function TargetProbe() {
      seen.current = useWorkbenchTarget('search', { instance: SIDEBAR });
      return null;
    }
    await ui.renderAsync(createElement(TargetProbe));
    // Lock search panel to background machine 'bg' while 'm' remains shown.
    await act(async () => seen.current!.pin({ m: 'bg' }));
    expect(seen.current).toMatchObject({
      following: false,
      m: 'bg',
      wsId: 'bgw1bgw1',
      focusedDir: '/srv/train/exp1',
      cwd: '/srv/train/exp1',
    });
  });

  it('freezes store subscriptions and suppresses hidden re-renders when enabled is false, reconciling on show', async () => {
    hub.machine(
      'bg',
      [FakeHub.term('bg1', { cwd: '/srv/bg' })],
      layoutOf(workspaceOf([termTab('bg1')], { id: 'bgw1bgw1', name: 'bg', cwd: '/srv/bg' })),
    );
    seedMachines([machine('m', '/home/m'), machine('bg', '/home/bg')], 'm');
    hub.model.subscribe('bg');
    await settle();

    let scopeRenders = 0;
    let targetRenders = 0;
    let latestScope: PanelScope | undefined;
    let latestTarget: WorkbenchTargetScope | undefined;
    const targetSnapshots: Array<string | undefined> = [];

    function ScopeProbe({ enabled }: { enabled: boolean }) {
      scopeRenders++;
      latestScope = usePanelScope('monitor', enabled);
      return null;
    }
    function TargetProbe({ enabled }: { enabled: boolean }) {
      targetRenders++;
      latestTarget = useWorkbenchTarget('files', { instance: SIDEBAR, enabled });
      targetSnapshots.push(latestTarget.cwd);
      return null;
    }
    const draw = (enabled: boolean) =>
      createElement('div', null, createElement(ScopeProbe, { enabled }), createElement(TargetProbe, { enabled }));

    await ui.renderAsync(draw(true));
    expect(latestScope?.m).toBe('m');
    expect(latestTarget?.m).toBe('m');

    // Hide both hooks.
    await ui.renderAsync(draw(false));
    scopeRenders = 0;
    targetRenders = 0;
    targetSnapshots.length = 0;

    // Switching machines and changing workspaces while disabled causes 0 re-renders.
    await act(async () => {
      useStore.getState().selectMachine('bg');
      hub.model.navigate('m', { workspace: 'mw1mw1mw' });
    });
    expect(scopeRenders).toBe(0);
    expect(targetRenders).toBe(0);

    // Re-enabling reconciles synchronously on the first render.
    await ui.renderAsync(draw(true));
    expect(scopeRenders).toBe(1);
    expect(targetSnapshots[0]).toBe('/srv/bg');
    expect(latestScope?.m).toBe('bg');
    expect(latestTarget).toMatchObject({ m: 'bg', wsId: 'bgw1bgw1', focusedDir: '/srv/bg', cwd: '/srv/bg' });
  });
});

describe('the scope selector', () => {
  const options = [
    { value: 'm', label: 'M' },
    { value: 'n', label: 'N' },
  ];
  function Selector({ changes }: { changes: Array<string | undefined> }) {
    const [pinned, setPinned] = useState<string>();
    return createElement(ScopeSelector<string>, {
      options,
      pinned,
      followed: 'm',
      label: 'Machine',
      onChange: (v: string | undefined) => {
        changes.push(v);
        setPinned(v);
      },
    });
  }
  const button = () => ui.host.querySelector<HTMLButtonElement>('.ui-scope')!;
  const rows = () => [...document.body.querySelectorAll<HTMLElement>('.picker-row')].map((r) => r.textContent);

  it('shows what it follows, pins to an option and follows again', async () => {
    const changes: Array<string | undefined> = [];
    await ui.renderAsync(createElement(Selector, { changes }));
    expect(button().textContent).toBe('M');
    expect(button().getAttribute('aria-label')).toBe('Machine');
    await act(async () => button().click());
    expect(rows()).toEqual([`${t('ui.scope.follow')}M`, 'M', 'N']);
    await act(async () => document.body.querySelector<HTMLElement>('[data-value="n"]')!.click());
    expect(changes).toEqual(['n']);
    expect(button().textContent).toBe('N');
    await act(async () => button().click());
    await act(async () => document.body.querySelector<HTMLElement>(`[data-value="${FOLLOW}"]`)!.click());
    expect(changes).toEqual(['n', undefined]);
    expect(button().textContent).toBe('M');
  });

  it('steps with the wheel from following to each option', async () => {
    const changes: Array<string | undefined> = [];
    await ui.renderAsync(createElement(Selector, { changes }));
    const wheel = () =>
      act(() => void button().dispatchEvent(new WheelEvent('wheel', { deltaY: 3, deltaMode: 1, bubbles: true, cancelable: true })));
    await wheel();
    await wheel();
    await wheel();
    expect(changes).toEqual(['m', 'n']);
  });

  it('toggles between Follow Mode and Locked Mode in one click via its lock button', async () => {
    const changes: Array<string | undefined> = [];
    await ui.renderAsync(createElement(Selector, { changes }));
    const group = () => ui.host.querySelector<HTMLElement>('.ui-scope-group')!;
    const lockBtn = () => ui.host.querySelector<HTMLButtonElement>('[data-scope-lock]')!;
    expect(group().dataset.scopeMode).toBe('follow');
    expect(button().classList.contains('ui-scope-locked')).toBe(false);
    expect(lockBtn().getAttribute('aria-pressed')).toBe('false');

    // One click locks to the currently followed target ('m').
    await act(async () => lockBtn().click());
    expect(changes).toEqual(['m']);
    expect(group().dataset.scopeMode).toBe('locked');
    expect(button().classList.contains('ui-scope-locked')).toBe(true);
    expect(lockBtn().getAttribute('aria-pressed')).toBe('true');

    // Clicking the lock button again returns to Follow Mode.
    await act(async () => lockBtn().click());
    expect(changes).toEqual(['m', undefined]);
    expect(group().dataset.scopeMode).toBe('follow');
    expect(button().classList.contains('ui-scope-locked')).toBe(false);
  });
});
