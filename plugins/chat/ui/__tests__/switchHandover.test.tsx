// @vitest-environment jsdom
// Switch Agent vs Switch & Handover menu & state transitions.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { actions } from '../../../../renderer/src/actions';
import { isItem } from '@workspace/ui/contextMenu';
import { t } from '@host/i18n';
import { useStore } from '../../../../renderer/src/state/store';
import { chatApi } from '../api';
import { switchAgentMenu, switchChatAgent } from '../ops';
import { applyMessage, applyStates, chatHandedOverTo, markHandedOver, rememberAgents, resetChats, useChats } from '../state';
import { stateLabel } from '../ChatHeader';

const A = 'c1111111111111111';
const A2 = 'c2222222222222222';

beforeEach(() => {
  resetChats();
  useStore.setState({ connected: true, toasts: [] });
  useStore.getState().setMachines([{ id: 'm', kind: 'local', label: 'box', status: 'ready', enabled: true, updated_at: 1 }]);
  rememberAgents('m', [
    { kind: 'codex', available: true },
    { kind: 'claude', available: true },
    { kind: 'kimi', available: true },
  ]);
  applyStates(
    'm',
    [
      {
        id: A,
        kind: 'codex',
        title: 'Orch',
        cwd: '/repo',
        state: 'idle',
        status: 'idle',
        updated: '2026-01-01T00:00:00Z',
        seq: 1,
        sessionId: 's1',
      },
    ],
    true,
  );
});

afterEach(() => {
  resetChats();
  vi.restoreAllMocks();
});

describe('Switch Agent vs Switch & Handover', () => {
  it('hydrates the link without a switch reply and rejects stale, malformed and self links', () => {
    const state = useChats.getState().states.m[A];
    const publish = (rev: number, target?: string, full = false) =>
      applyMessage('m', { t: 'states', rev, full, states: [{ ...state, handedOverTo: target }] });
    publish(1, A, true);
    expect(chatHandedOverTo(useChats.getState(), 'm', A)).toBeUndefined();
    publish(2, 'bad');
    expect(chatHandedOverTo(useChats.getState(), 'm', A)).toBeUndefined();
    publish(3, A2);
    publish(2, undefined, true);
    expect(chatHandedOverTo(useChats.getState(), 'm', A)).toBe(A2);
    markHandedOver('m', A, A2);
    applyStates('m', [], true);
    applyStates('m', [state], true);
    expect(chatHandedOverTo(useChats.getState(), 'm', A)).toBeUndefined();
  });

  it('retires an agent switch when the connection changes while options load', async () => {
    const switcher = vi.spyOn(chatApi, 'switchChatWithVault');
    vi.spyOn(chatApi, 'models').mockRejectedValue(new Error('skip'));
    const pending = switchChatAgent('m', A, 'claude', { handover: true });
    useStore.setState({ connected: false });
    useStore.setState({ connected: true });
    await pending;
    expect(switcher).not.toHaveBeenCalled();
  });

  it('offers both ordinary Switch and Switch & Handover, placing Switch & Handover first when source failed', () => {
    const idleItems = switchAgentMenu('m', A, 'codex').filter(isItem);
    expect(idleItems[0]?.label).toBe('Claude Code');
    const handoverEntry = idleItems.find((e) => e.label === t('chat.switchAndHandover'));
    expect(handoverEntry?.submenu?.filter(isItem).map((e) => e.label)).toEqual(['Claude Code', 'Kimi Code']);

    // When the source agent failed (e.g. quota exhausted), Switch & Handover moves to the top.
    applyStates(
      'm',
      [
        {
          id: A,
          kind: 'codex',
          title: 'Orch',
          cwd: '/repo',
          state: 'failed',
          status: 'idle',
          updated: '2026-01-01T00:00:01Z',
          seq: 2,
          sessionId: 's1',
        },
      ],
      false,
    );
    const failedItems = switchAgentMenu('m', A, 'codex').filter(isItem);
    expect(failedItems[0]?.label).toBe(t('chat.switchAndHandover'));
  });

  it('hides Switch & Handover once handed over while keeping ordinary Switch allowed', () => {
    markHandedOver('m', A, A2);
    expect(chatHandedOverTo(useChats.getState(), 'm', A)).toBe(A2);
    expect(stateLabel('closed', { handedOver: true })).toBe(t('chat.state.handedOver'));

    const items = switchAgentMenu('m', A, 'codex').filter(isItem);
    expect(items.some((e) => e.label === t('chat.switchAndHandover'))).toBe(false);
    expect(items.some((e) => e.label === 'Claude Code')).toBe(true);
  });

  it('switchChatAgent passes handover: true and marks source handed over only when handover is requested', async () => {
    const spy = vi.spyOn(chatApi, 'switchChatWithVault').mockResolvedValue({
      chat: {
        id: A2,
        kind: 'claude',
        title: 'Orch (Claude)',
        cwd: '/repo',
        state: 'idle',
        status: 'idle',
        updated: '2026-01-01T00:00:02Z',
        seq: 1,
        sessionId: 's2',
      },
      handover: { redirectedMessages: 1, reparentedChildren: [] },
    });
    vi.spyOn(chatApi, 'models').mockRejectedValue(new Error('skip'));
    vi.spyOn(actions, 'openView').mockResolvedValue('view:a2');

    await switchChatAgent('m', A, 'claude', { workspace: 'ws1' });
    expect(spy).toHaveBeenLastCalledWith('m', expect.objectContaining({ chat: A, targetKind: 'claude', workspace: 'ws1' }));
    expect(spy.mock.calls.at(-1)?.[1].handover).toBeUndefined();
    expect(chatHandedOverTo(useChats.getState(), 'm', A)).toBeUndefined();

    await switchChatAgent('m', A, 'claude', { workspace: 'ws1', handover: true });
    expect(spy).toHaveBeenLastCalledWith('m', expect.objectContaining({ chat: A, targetKind: 'claude', workspace: 'ws1', handover: true }));
    expect(chatHandedOverTo(useChats.getState(), 'm', A)).toBe(A2);
  });
});
