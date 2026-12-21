// @vitest-environment jsdom
//
// Remote host disable -> re-enable recovery for host MediaView video errors.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { withTestRoot } from '@test/teardown';
import { machineState, seedMachines, settle } from '@test/hub';
import { useStore } from '../../state/store';
import { MediaView } from '../../components/MediaView';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {}, send: () => {}, connected: true, retry: () => {} } }));

const ui = withTestRoot();
const flush = async () => {
  for (let i = 0; i < 4; i++) await act(async () => void (await settle()));
};

beforeEach(() => {
  useStore.setState({ machines: {}, order: [] });
});

afterEach(() => {
  ui.unmount();
  vi.unstubAllGlobals();
});

describe('remote host recovery (MediaView)', () => {
  it('recovers MediaView video errors when a disabled machine returns to ready', async () => {
    seedMachines([machineState('box', { status: 'disabled', target: 'box.example', updated_at: 1 })]);
    await ui.renderAsync(createElement(MediaView, { m: 'box', path: '/srv/app/demo.mp4' }));
    await flush();

    // Simulate broken video while machine is disabled.
    const video = ui.host.querySelector('video')!;
    expect(video).not.toBeNull();
    await act(async () => void video.dispatchEvent(new Event('error')));
    expect(ui.host.querySelector('video')).toBeNull();

    // Machine re-enables and returns to ready: video remounts cleanly.
    await act(async () =>
      useStore
        .getState()
        .upsertMachine(machineState('box', { status: 'ready', target: 'box.example', hc: { state: 'ready' }, updated_at: 1 })),
    );
    await flush();
    expect(ui.host.querySelector('video')).not.toBeNull();
  });
});
