// @vitest-environment jsdom
//
// Remote host disable -> re-enable recovery for chat live source retries.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { machineState, seedMachines } from '@test/hub';
import { useStore } from '@host/windowState';
import { dropSources, holdSource } from '../source';
import { liveKey, resetChats, useChats } from '../state';
import { FakeChatHub } from './chatFake';

beforeEach(() => {
  resetChats();
  dropSources();
});

afterEach(() => {
  dropSources();
  vi.useRealTimers();
});

describe('chat remote recovery', () => {
  it('pauses chat retries while disabled, shows no_terminal_core as offline during startup, and wakes immediately on reconnect', async () => {
    vi.useFakeTimers();
    const chats = new FakeChatHub();
    chats.auto = false;
    chats.install();

    seedMachines([machineState('box', { status: 'ready', target: 'box.example', hc: { state: 'starting' }, updated_at: 1 })]);
    const cid = 'c00000000000000a1';
    const { release } = holdSource('box', cid);
    try {
      chats.open();
      expect(chats.ops('attach')).toHaveLength(1);
      // Core is still starting right after reboot: no_terminal_core shows as offline, not failed.
      chats.push({
        t: 'detached',
        sub: chats.ops('attach')[0].sub,
        error: { code: 'no_terminal_core', message: 'terminal core starting' },
      });
      expect(useChats.getState().live[liveKey('box', cid)]?.link).toBe('offline');

      // User disables the machine -> detach pauses retry timers instead of spamming attach while disabled.
      useStore.getState().upsertMachine(machineState('box', { status: 'disabled', target: 'box.example', updated_at: 1 }));
      await vi.advanceTimersByTimeAsync(2000);
      const countAtDisable = chats.ops('attach').length;
      if (countAtDisable > 1) {
        chats.push({
          t: 'detached',
          sub: chats.ops('attach').at(-1)!.sub,
          error: { code: 'offline', message: 'machine disabled' },
        });
      }
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(chats.ops('attach')).toHaveLength(countAtDisable);

      // Machine re-enables and becomes ready -> source wakes immediately without waiting for backoff.
      const socketsBefore = chats.sockets.length;
      useStore
        .getState()
        .upsertMachine(machineState('box', { status: 'ready', target: 'box.example', hc: { state: 'ready' }, updated_at: 1 }));
      if (chats.sockets.length > socketsBefore) chats.open();
      expect(chats.ops('attach')).toHaveLength(countAtDisable + 1);
    } finally {
      release();
    }
  });
});
