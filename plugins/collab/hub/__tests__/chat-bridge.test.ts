import { control } from '../../../chat/hub/contract.ts';
// The collab feature's bridge to the chats (buildCollabChatBridge,
// docs/features/47-agent-collab.md) against a machine's chat host: the chat
// start_agent makes collaborates, and a prompt (a first task, a delivery
// of messages) goes to the chat as text content by its delivery, resolving
// at its ack, once the agent took it, or at the end of the turn that took
// it.
import { afterEach, describe, expect, test } from 'bun:test';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { rig, testChat, type Rig } from '../../../chat/tests/fixtures/testing.ts';
import { buildCollabChatBridge } from '../bridges.ts';

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop();
});

const ID = chat.newChatID();
const setup = async () => {
  const r = await rig({ host: (h) => h.chats.set(ID, testChat({ id: ID, kind: 'claude' })) });
  rigs.push(r);
  const bridge = buildCollabChatBridge(r.hub.plugins.optional(control));
  return { r, bridge };
};

describe("the collab feature's chat bridge", () => {
  test('start_agent makes a collaborating chat and answers its id', async () => {
    const { r, bridge } = await setup();
    const { sessionId } = await bridge.startAgent({ nodeId: 'gpu', workspaceId: 'ws', agentKind: 'codex', cwd: '/work/proj' });
    expect(r.host.chats.has(sessionId)).toBe(true);
    expect(r.host.requests.at(-1)).toMatchObject({ op: chat.Op.New, kind: 'codex', cwd: '/work/proj', collab: true });
  });

  test('a first task resolves at its ack; a wake at the end of the turn that took it', async () => {
    const { r, bridge } = await setup();
    await bridge.promptAgent({ nodeId: 'gpu', sessionId: ID, clientId: 'collab-task-1', text: '[collab task from lead]\nDo it' });
    expect(r.host.commands.at(-1)).toMatchObject({
      op: chat.CommandOp.Prompt,
      clientId: 'collab-task-1',
      content: [{ type: 'text', text: '[collab task from lead]\nDo it' }],
    });

    let taken = 0;
    let done = false;
    const woke = bridge
      .promptAgent({
        nodeId: 'gpu',
        sessionId: ID,
        clientId: 'collab-wake-1',
        text: 'wake',
        until: 'turnEnded',
        onTaken: () => taken++,
        signal: AbortSignal.timeout(5000),
      })
      .then(() => (done = true));
    await waitFor('the wake prompt', () => r.host.commands.length === 2 && r.host.attachedTo(ID) > 0);
    await r.host.emit(ID, { t: chat.EventType.User, clientId: 'collab-wake-1' });
    await waitFor('the wake taken', () => taken === 1);
    expect(done).toBe(false);
    await r.host.emit(ID, { t: chat.EventType.Turn, state: chat.TurnState.End, stopReason: 'end_turn' });
    await woke;
    expect(done).toBe(true);
  });

  test('a steered message goes with its delivery and resolves once the agent took it', async () => {
    const { r, bridge } = await setup();
    let taken = 0;
    let done = false;
    const steer = bridge
      .promptAgent({
        nodeId: 'gpu',
        sessionId: ID,
        clientId: 'collab-delivery-1',
        text: 'priority',
        delivery: 'steer',
        until: 'taken',
        onTaken: () => taken++,
        signal: AbortSignal.timeout(5000),
      })
      .then(() => (done = true));
    await waitFor('the steered prompt', () => r.host.commands.length === 1 && r.host.attachedTo(ID) > 0);
    expect(r.host.commands.at(-1)).toMatchObject({ op: chat.CommandOp.Prompt, clientId: 'collab-delivery-1', delivery: 'steer' });
    await r.host.emit(ID, { t: chat.EventType.Queued, clientId: 'collab-delivery-1', state: chat.QueuedState.Waiting, steered: true });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(done).toBe(false);
    expect(taken).toBe(0);
    await r.host.emit(ID, { t: chat.EventType.Queued, clientId: 'collab-delivery-1', state: chat.QueuedState.Taken });
    await steer;
    expect(done).toBe(true);
    expect(taken).toBe(1);
  });

  test('handoffAgent closes the source chat on fromNodeId, detaches from caller signal, and ignores already-closed/missing chats', async () => {
    const { r, bridge } = await setup();
    // Even if the caller's stream signal is already aborted, closing the source chat still runs cleanly.
    const aborted = new AbortController();
    aborted.abort(new Error('caller MCP stream ended'));
    await bridge.handoffAgent!({
      nodeId: 'gpu',
      fromNodeId: 'gpu',
      fromSessionId: ID,
      toSessionId: chat.newChatID(),
      summary: 'takeover',
      signal: aborted.signal,
    });
    expect(r.host.requests.at(-1)).toMatchObject({ op: chat.Op.Close, chat: ID });
    // Calling again on an unknown chat id does not fail.
    await bridge.handoffAgent!({
      nodeId: 'gpu',
      fromSessionId: chat.newChatID(),
      toSessionId: chat.newChatID(),
      summary: 'takeover missing',
    });
  });
});
