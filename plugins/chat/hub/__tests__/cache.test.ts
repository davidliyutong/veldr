import { describe, expect, test } from 'bun:test';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { overlaySessionChats } from '../cache.ts';

describe('overlaySessionChats', () => {
  test('reflects newly imported and deleted chats over cached sessions, including empty live states after last delete', () => {
    const cached: chat.Session[] = [
      { sessionId: 's1', cwd: '/w', title: 'first' },
      { sessionId: 's2', cwd: '/w', title: 'second', chat: 'c0000000000000002' },
    ];
    const states: chat.ChatState[] = [
      {
        id: 'c0000000000000001',
        kind: 'claude',
        title: 'first',
        cwd: '/w',
        state: chat.State.Idle,
        status: chat.Status.Idle,
        updated: '2026-01-01T00:00:00Z',
        seq: 1,
        sessionId: 's1',
      },
    ];
    const out = overlaySessionChats(cached, 'claude', states);
    expect(out[0]?.chat).toBe('c0000000000000001');
    expect(out[1]?.chat).toBeUndefined();

    const linked = { ...states[0]!, id: cached[1]!.chat! };
    for (const current of [
      linked,
      { ...linked, sessionId: 's2', state: chat.State.Deleted },
      { ...linked, sessionId: 's2', kind: 'codex' },
    ]) {
      expect(overlaySessionChats(cached, 'claude', [current])[1]?.chat).toBeUndefined();
    }

    // When the watch is known and the last chat was deleted (states = []), stale chat links MUST be cleared.
    const emptyOut = overlaySessionChats(cached, 'claude', []);
    expect(emptyOut[0]?.chat).toBeUndefined();
    expect(emptyOut[1]?.chat).toBeUndefined();

    // When the watch has not yet read states (states = undefined), cached chat links stay untouched.
    const unknownOut = overlaySessionChats(cached, 'claude', undefined);
    expect(unknownOut[1]?.chat).toBe('c0000000000000002');
  });
});
