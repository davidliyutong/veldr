// @vitest-environment jsdom
//
// MachinesLinks navigates between all-machines, per-machine, and
// machine-differences settings pages.

import { afterEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { readyMachine, seedMachines } from '@test/hub';
import { useSettings } from '@host/settings';
import { useStore } from '@host/windowState';
import { MachinesLinks } from '../MachinesArea';

const ui = withTestRoot();

afterEach(async () => {
  await ui.unmount();
});

describe('the machines’ area', () => {
  it('links each of its pages to the others', async () => {
    seedMachines([readyMachine('a', { label: 'ws-0' }), readyMachine('b', { label: 'ws-1' })]);
    useSettings.setState({
      defs: [{ owner: 'backend', key: 'history.capture', type: 'bool', default: false, scope: 'machine', section: 'history', order: 1 }],
    });
    const links = () => [...ui.host.querySelectorAll<HTMLButtonElement>('[data-machines-links] button')].map((b) => b.dataset.link);
    await ui.renderAsync(createElement(MachinesLinks, { here: 'all' }));
    expect(links()).toEqual(['one', 'diff']);
    await ui.renderAsync(createElement(MachinesLinks, { here: 'diff' }));
    expect(links()).toEqual(['all', 'one']);
    await ui.renderAsync(createElement(MachinesLinks, { here: 'one', machine: 'a' }));
    expect(links()).toEqual(['all', 'one', 'diff']);
    await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-link="all"]')!.click());
    expect(useStore.getState().settingsTab?.view).toMatchObject({ page: 'machines' });
    expect(useStore.getState().settingsTab?.view.machine).toBeUndefined();
  });
});
