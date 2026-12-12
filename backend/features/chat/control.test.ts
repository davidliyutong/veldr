import { afterEach, describe, expect, test } from 'bun:test';
import * as chat from '#shared/proto/chatproto/index.ts';
import { waitFor } from '#kernel/testing.ts';
import { chatFeature } from './hub.ts';
import { FAST, rig, testChat, type Rig } from './testing.ts';

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop();
});

const ID = chat.newChatID();

describe('ChatControl', () => {
  test('fails closed with chat_unavailable before setup while onStates and stateOf stay safe', async () => {
    const feat = chatFeature();
    expect(feat.control.stateOf('gpu', ID)).toBeUndefined();
    const stop = feat.control.onStates(() => {});
    stop();
    await expect(feat.control.createCollabChat({ machine: 'gpu', kind: 'codex', cwd: '/work' })).rejects.toMatchObject({
      code: 'chat_unavailable',
      status: 503,
    });
    await expect(feat.control.close('gpu', ID)).rejects.toMatchObject({ code: 'chat_unavailable', status: 503 });
    await expect(feat.control.delete('gpu', ID)).rejects.toMatchObject({ code: 'chat_unavailable', status: 503 });
  });

  test('createCollabChat, close, delete, and prompt operate through ChatSwitchboard', async () => {
    const r = await rig({ host: (h) => h.chats.set(ID, testChat({ id: ID, kind: 'codex' })) });
    rigs.push(r);

    const { chatId } = await r.feature.control.createCollabChat({
      machine: 'gpu',
      kind: 'codex',
      cwd: '/work/proj',
      title: 'helper',
    });
    expect(r.host.chats.has(chatId)).toBe(true);
    expect(r.host.requests.at(-1)).toMatchObject({ op: chat.Op.New, kind: 'codex', cwd: '/work/proj', collab: true, title: 'helper' });

    await r.feature.control.prompt({
      machine: 'gpu',
      chatId: ID,
      clientId: 'ctrl-1',
      text: 'hello',
    });
    expect(r.host.commands.at(-1)).toMatchObject({
      op: chat.CommandOp.Prompt,
      clientId: 'ctrl-1',
      content: [{ type: 'text', text: 'hello' }],
    });

    await r.feature.control.close('gpu', chatId);
    expect(r.host.requests.at(-1)).toMatchObject({ op: chat.Op.Close, chat: chatId });

    await r.feature.control.delete('gpu', chatId);
    expect(r.host.requests.at(-1)).toMatchObject({ op: chat.Op.Delete, chat: chatId });
  });

  test('stateOf and onStates project live states, archived flag, and deleted/absent chats as gone', async () => {
    const initial: chat.ChatState = {
      id: ID,
      kind: 'codex',
      title: 'worker',
      cwd: '/work/proj',
      state: chat.State.Idle,
      status: chat.Status.Idle,
      updated: '2026-01-01T00:00:00Z',
      seq: 1,
      sessionId: '',
    };
    const r = await rig({
      timing: FAST,
      host: (h) => {
        h.states = [initial];
      },
    });
    rigs.push(r);

    const seen: Array<{ machine: string; states: readonly { id: string; state: string; title?: string; archived?: boolean }[] }> = [];
    const off = r.feature.control.onStates((machine, states) => seen.push({ machine, states }));
    try {
      // Unknown machine before watch snapshot arrives returns undefined.
      expect(r.feature.control.stateOf('gpu', ID)).toBeUndefined();

      r.start();
      await waitFor('watch snapshot', () => r.feature.control.stateOf('gpu', ID) !== undefined);
      expect(r.feature.control.stateOf('gpu', ID)).toEqual({ state: chat.State.Idle, title: 'worker' });
      // Absent chat on a known machine reports 'gone'.
      expect(r.feature.control.stateOf('gpu', chat.newChatID())).toEqual({ state: 'gone' });
      expect(seen.some((e) => e.machine === 'gpu' && e.states.some((s) => s.id === ID && s.title === 'worker'))).toBe(true);

      // Archived chat preserves archived flag.
      r.host.change({ ...initial, state: chat.State.Working, archived: true, seq: 2 });
      await waitFor('archived state', () => r.feature.control.stateOf('gpu', ID)?.archived === true);
      expect(r.feature.control.stateOf('gpu', ID)).toEqual({ state: chat.State.Working, title: 'worker', archived: true });

      // Deleted chat reports 'gone'.
      r.host.change({ ...initial, state: chat.State.Deleted, seq: 3 });
      await waitFor('deleted state', () => r.feature.control.stateOf('gpu', ID)?.state === 'gone');
      expect(r.feature.control.stateOf('gpu', ID)).toEqual({ state: 'gone' });
    } finally {
      off();
    }
  });
});
