// @vitest-environment jsdom
//
// Monitor TaskManagerPanel wires activeFindTarget inside its sidebar panel
// to focus and seed its filter input.

import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { withTestRoot } from '@test/teardown';
import { machineState, seedMachines } from '@test/hub';
import { activeFindTarget, resetFindTargets } from '@host/findTarget';
import { useStore } from '@host/windowState';
import { TaskManagerPanel } from '../TaskManagerPanel';

const ui = withTestRoot();

afterEach(() => {
  ui.unmount();
  resetFindTargets();
  useStore.getState().setPanel(undefined);
});

describe('Monitor TaskManagerPanel findTarget', () => {
  it('focuses and seeds its filter input via activeFindTarget', async () => {
    seedMachines([machineState('local', { kind: 'local', status: 'error', error: 'offline', updated_at: 1 })], 'local');
    useStore.getState().setPanel('monitor');
    await ui.renderAsync(
      createElement(
        'aside',
        { className: 'panel', 'data-panel': 'monitor' },
        createElement('button', { type: 'button', 'data-header': '' }),
        createElement('div', null, createElement(TaskManagerPanel)),
      ),
    );
    ui.host.querySelector<HTMLButtonElement>('[data-header]')!.focus();
    const monTarget = activeFindTarget();
    expect(monTarget).toBeDefined();
    act(() => monTarget!.open('node'));
    const monInput = ui.host.querySelector<HTMLInputElement>('.monitor-search-input')!;
    expect(document.activeElement).toBe(monInput);
    expect(monInput.value).toBe('node');
  });
});
