// @vitest-environment jsdom
//
// Remote host disable -> re-enable recovery for PreviewPane text loads.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { machineState, seedMachines, settle } from '@test/hub';
import { t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { PreviewPane } from '../PreviewPane';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true, retry: () => {} } }));

const ui = withTestRoot();
const flush = async () => {
  for (let i = 0; i < 4; i++) await act(async () => void (await settle()));
};

afterEach(() => {
  ui.unmount();
  vi.unstubAllGlobals();
});

describe('PreviewPane remote recovery', () => {
  it('reloads PreviewPane text when a disabled machine returns to ready', async () => {
    let online = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) => {
        const url = new URL(input, 'http://x');
        if (url.pathname === '/api/m/box/list')
          return new Response(JSON.stringify({ error: online ? 'not_dir' : 'offline' }), { status: online ? 400 : 409 });
        if (url.pathname === '/api/m/box/file') {
          if (!online) return new Response('machine not connected', { status: 409, headers: { 'X-Error-Code': 'offline' } });
          return new Response('hello after reboot', { status: 200 });
        }
        return new Response('{}', { status: 200 });
      }),
    );

    seedMachines([machineState('box', { status: 'disabled', target: 'box.example', updated_at: 1 })]);
    await ui.renderAsync(createElement(PreviewPane, { m: 'box', pane: 'preview:p1', path: '/srv/app/notes.txt' }));
    await flush();
    expect(ui.host.querySelector('.error')?.textContent).toContain(t('error.offline'));

    online = true;
    await act(async () =>
      useStore
        .getState()
        .upsertMachine(machineState('box', { status: 'ready', target: 'box.example', hc: { state: 'ready' }, updated_at: 1 })),
    );
    await flush();
    expect(ui.host.querySelector('.error')).toBeNull();
    expect(ui.host.textContent).toContain('hello after reboot');
  });
});
