// The chat feature's part of agent collaboration (docs/features/47): which
// chats the routes make collaborate, and the prompts the hub gives a chat of
// its own accord (an agent's first task, a wake), which wait for the
// chat's ack or for the end of the turn that took them.
import { afterEach, describe, expect, test } from 'bun:test';
import * as chat from '../../../../backend/shared/proto/chatproto/index.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import type { CollabChats } from '../contract.ts';
import { MemoryHandoverStore } from '../handover.ts';
import { rig, testChat, type Rig, type RigOptions } from '../../tests/fixtures/testing.ts';

const rigs: Rig[] = [];
const start = async (o: RigOptions = {}) => {
  const r = await rig(o);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop();
});

const m = (path: string) => `/api/m/gpu/p/chat/${path}`;
const flush = async () => {
  for (let i = 0; i < 6; i++) await new Promise<void>((r) => setTimeout(r, 0));
};

describe('collaborating chats', () => {
  test('a chat made, forked or switched in a workspace whose collaboration is on collaborates, and is registered', async () => {
    const started: Array<Parameters<CollabChats['started']>[1]> = [];
    const deleted: string[] = [];
    const collabChats: CollabChats = {
      enabled: (machine, ws) => machine === 'gpu' && ws === 'w_on',
      started: (_c, made) => void started.push(made),
      deleted: (machine, id) => void deleted.push(`${machine}/${id}`),
    };
    const r = await start({ collabChats });
    const f = r.host;
    const body = (workspace?: string) => JSON.stringify({ kind: 'claude', cwd: '/work/proj', ...(workspace ? { workspace } : {}) });

    const [status, res] = await r.call('POST', m('new'), body('w_on'));
    expect(status).toBe(200);
    const id = (res.chat as { id: string }).id;
    expect(f.requests.at(-1)).toMatchObject({ op: chat.Op.New, kind: 'claude', cwd: '/work/proj', collab: true });
    expect(started).toEqual([{ machine: 'gpu', workspace: 'w_on', id, kind: 'claude', cwd: '/work/proj' }]);
    expect(r.lastAudit()).toMatchObject({ event: 'chat.new', chat: id, collab: true });

    // Elsewhere, or with no workspace, a chat does not collaborate.
    for (const ws of ['w_off', undefined]) {
      expect((await r.call('POST', m('new'), body(ws)))[0]).toBe(200);
      expect(f.requests.at(-1)!.collab).toBeUndefined();
    }
    expect(started).toHaveLength(1);

    // A fork and a switch made there collaborate as chats of their own.
    const [, forked] = await r.call('POST', m('fork'), JSON.stringify({ chat: id, workspace: 'w_on' }));
    const forkId = (forked.chat as { id: string }).id;
    expect(f.requests.at(-1)).toMatchObject({ op: chat.Op.Fork, chat: id, collab: true });
    const [, switched] = await r.call('POST', m('switch'), JSON.stringify({ chat: id, targetKind: 'codex', workspace: 'w_on' }));
    const switchId = (switched.chat as { id: string }).id;
    expect(f.requests.at(-1)).toMatchObject({ op: chat.Op.Switch, chat: id, collab: true });
    expect(started.slice(1)).toEqual([
      { machine: 'gpu', workspace: 'w_on', id: forkId, kind: 'claude', cwd: '/work/proj' },
      { machine: 'gpu', workspace: 'w_on', id: switchId, kind: 'codex', cwd: '/work/proj' },
    ]);
    await r.call('POST', m('fork'), JSON.stringify({ chat: id, workspace: 'w_off' }));
    expect(f.requests.at(-1)!.collab).toBeUndefined();

    // A deleted chat's session ends with it.
    expect(await r.call('DELETE', m(`chat?chat=${id}`))).toEqual([200, {}]);
    expect(deleted).toEqual([`gpu/${id}`]);
  });

  for (const failure of ['registration', 'supersede', 'missing']) {
    test(`a failed ${failure} leaves handover retryable and removes the uncommitted successor`, async () => {
      const id = chat.newChatID();
      let fail = true;
      const ended: string[] = [];
      const r = await start({
        host: (h) => {
          h.chats.set(id, testChat({ id, kind: 'claude' }));
        },
        collabChats: {
          enabled: () => true,
          workspaceOf: () => 'w_on',
          started: () => {
            if (fail && failure === 'registration') throw new Error('registration failed');
          },
          deleted: (_m, chatId) => {
            ended.push(chatId);
          },
          supersededBy: () => undefined,
          supersede: () => {
            if (fail && failure === 'supersede') throw new Error('transaction failed');
            if (fail && failure === 'missing') return undefined;
            return { redirectedMessages: 1, reparentedChildren: [], activeWorkers: [] };
          },
        },
      });
      const send = () => r.call('POST', m('switch'), JSON.stringify({ chat: id, workspace: 'w_on', targetKind: 'codex', handover: true }));
      expect((await send())[0]).toBeGreaterThanOrEqual(400);
      const deleted = r.host.requests.find((req) => req.op === chat.Op.Delete);
      expect(deleted?.chat).toBeTruthy();
      expect(deleted?.chat).not.toBe(id);
      expect(ended).toContain(deleted?.chat as string);
      fail = false;
      const [status, body] = await send();
      expect(status).toBe(200);
      expect(body.handover).toMatchObject({ redirectedMessages: 1 });
    });
  }

  for (const at of ['switch', 'close']) {
    test(`revocation during ${at} prevents transfer and releases the provisional chat`, async () => {
      const id = chat.newChatID();
      let allowed = true,
        transfers = 0;
      const r = await start({
        host: (h) => {
          h.chats.set(id, testChat({ id, kind: 'claude' }));
          h.beforeRequest = async (req) => {
            if (req.op === at) allowed = false;
          };
        },
        collabChats: {
          enabled: () => allowed,
          workspaceOf: () => 'w_on',
          started: () => {},
          deleted: () => {},
          supersededBy: () => undefined,
          supersede: () => {
            transfers++;
            return { redirectedMessages: 0, reparentedChildren: [], activeWorkers: [] };
          },
        },
      });
      const [status, body] = await r.call(
        'POST',
        m('switch'),
        JSON.stringify({ chat: id, workspace: 'w_on', targetKind: 'codex', handover: true }),
      );
      expect([status, body.error]).toEqual([409, 'workspace_unreachable']);
      expect(transfers).toBe(0);
      const requests = r.host.requests;
      expect(requests.some((q) => q.op === chat.Op.Close)).toBe(at === 'close');
      expect(requests.filter((q) => q.op === chat.Op.Delete && q.chat !== id)).toHaveLength(1);
    });
  }

  test('a disappearing collaboration workspace cannot silently become a standalone handover', async () => {
    const id = chat.newChatID();
    let workspace: string | undefined = 'w_on';
    const r = await start({
      host: (h) => {
        h.chats.set(id, testChat({ id, kind: 'claude' }));
      },
      workspaceEnv: async () => {
        workspace = undefined;
        return { presets: [], env: {}, names: [], missing: [], locked: false };
      },
      collabChats: {
        enabled: () => true,
        workspaceOf: () => workspace,
        started: () => {},
        deleted: () => {},
        supersededBy: () => undefined,
        supersede: () => undefined,
      },
    });
    const [status, body] = await r.call('POST', m('switch'), JSON.stringify({ chat: id, targetKind: 'codex', handover: true }));
    expect([status, body.error]).toEqual([409, 'workspace_unreachable']);
    expect(r.host.requests.some((q) => q.op === chat.Op.Switch || q.op === chat.Op.Close)).toBe(false);
  });

  test('handover cannot start when collaboration cannot confirm an ambiguous commit', async () => {
    const id = chat.newChatID();
    const r = await start({
      host: (h) => {
        h.chats.set(id, testChat({ id, kind: 'claude' }));
      },
      collabChats: {
        enabled: () => true,
        workspaceOf: () => 'w_on',
        started: () => {},
        deleted: () => {},
        supersede: () => {
          throw new Error('unknown commit');
        },
      },
    });
    const [status, body] = await r.call('POST', m('switch'), JSON.stringify({ chat: id, targetKind: 'codex', handover: true }));
    expect([status, body.error]).toEqual([503, 'handover_unconfirmed']);
    expect(r.host.requests.some((q) => q.op === chat.Op.Switch || q.op === chat.Op.Close || q.op === chat.Op.Delete)).toBe(false);
  });

  test('a notification error after commit never deletes the authoritative successor', async () => {
    const id = chat.newChatID();
    let successor: string | undefined;
    const r = await start({
      host: (h) => {
        h.chats.set(id, testChat({ id, kind: 'claude' }));
      },
      collabChats: {
        enabled: () => true,
        workspaceOf: () => 'w_on',
        started: () => {},
        deleted: () => {},
        supersededBy: () => successor,
        supersede: (_m, _ws, _id, made) => {
          successor = made.id;
          throw new Error('notification failed');
        },
      },
    });
    const send = () => r.call('POST', m('switch'), JSON.stringify({ chat: id, workspace: 'w_on', targetKind: 'codex', handover: true }));
    const [status, body] = await send();
    expect(status).toBe(200);
    expect(successor).toBeTruthy();
    expect(body.handover).toMatchObject({ toSessionId: successor });
    expect(r.host.requests.some((req) => req.op === chat.Op.Delete)).toBe(false);
    expect((await send())[0]).toBe(409);
    expect(await r.call('POST', m('collab'), JSON.stringify({ chat: id, workspace: 'w_on' }))).toMatchObject([
      409,
      { error: 'handed_over' },
    ]);
    expect(r.host.count(chat.Op.Collab)).toBe(0);
    expect((await r.call('GET', m(`export?chat=${id}`)))[0]).toBe(200);
  });

  test('fork and switch with omitted workspace inherit effectiveWs for collab, supersede, workspaceEnv, and collabEnv', async () => {
    const started: Array<Parameters<CollabChats['started']>[1]> = [];
    const superseded: Array<{ machine: string; workspace: string; fromId: string; toId: string }> = [];
    const envLookups: Array<{ kind: 'vault' | 'collab'; machine: string; ws: string }> = [];
    const workspaces = new Map<string, string>();
    const collabChats: CollabChats = {
      enabled: (machine, ws) => machine === 'gpu' && ws === 'w_on',
      started: (_c, made) => {
        started.push(made);
        workspaces.set(`${made.machine}/${made.id}`, made.workspace);
      },
      deleted: () => {},
      workspaceOf: (machine, id) => workspaces.get(`${machine}/${id}`),
      supersededBy: (machine, fromId) => superseded.find((s) => s.machine === machine && s.fromId === fromId)?.toId,
      supersede: (machine, workspace, fromId, toChat) => {
        superseded.push({ machine, workspace, fromId, toId: toChat.id });
        return { redirectedMessages: 0, reparentedChildren: [], activeWorkers: [] };
      },
    };
    const r = await start({
      collabChats,
      workspaceEnv: async (machine, ws) => {
        envLookups.push({ kind: 'vault', machine, ws });
        return {
          presets: ['p1'],
          env: { VAULT_KEY: `vault-${ws}` },
          names: ['VAULT_KEY'],
          missing: [],
          locked: false,
        };
      },
      collabEnv: async (machine, ws) => {
        envLookups.push({ kind: 'collab', machine, ws });
        return { COLLAB_CFG: `cfg-${ws}` };
      },
    });
    const [, created] = await r.call('POST', m('new'), JSON.stringify({ kind: 'claude', cwd: '/work/proj', workspace: 'w_on' }));
    const srcId = (created.chat as { id: string }).id;
    envLookups.length = 0;

    // Fork with workspace omitted -> falls back to effectiveWs ('w_on'), resolves workspaceEnv & collabEnv, sets collab: true, registers successor.
    const [fkStatus, forked] = await r.call('POST', m('fork'), JSON.stringify({ chat: srcId }));
    expect(fkStatus).toBe(200);
    const forkId = (forked.chat as { id: string }).id;
    expect(r.host.requests.at(-1)).toMatchObject({
      op: chat.Op.Fork,
      chat: srcId,
      collab: true,
      workspaceId: 'w_on',
      env: { VAULT_KEY: 'vault-w_on', COLLAB_CFG: 'cfg-w_on' },
    });
    expect(forked.vault).toEqual({ injected: 1 });
    expect(started.at(-1)).toMatchObject({ machine: 'gpu', workspace: 'w_on', id: forkId });
    expect(envLookups).toEqual([
      { kind: 'vault', machine: 'gpu', ws: 'w_on' },
      { kind: 'collab', machine: 'gpu', ws: 'w_on' },
    ]);
    envLookups.length = 0;

    // Switch with handover: true and workspace omitted -> resolves workspaceEnv & collabEnv, sets collab: true, registers successor, calls supersede with effectiveWs.
    const [swStatus, switched] = await r.call('POST', m('switch'), JSON.stringify({ chat: srcId, targetKind: 'codex', handover: true }));
    expect(swStatus).toBe(200);
    const switchId = (switched.chat as { id: string }).id;
    expect(r.host.requests.find((req) => req.op === chat.Op.Switch && req.chat === srcId)).toMatchObject({
      op: chat.Op.Switch,
      chat: srcId,
      collab: true,
      workspaceId: 'w_on',
      env: { VAULT_KEY: 'vault-w_on', COLLAB_CFG: 'cfg-w_on' },
    });
    expect(switched.vault).toEqual({ injected: 1 });
    expect(started.at(-1)).toMatchObject({ machine: 'gpu', workspace: 'w_on', id: switchId });
    expect(superseded).toEqual([{ machine: 'gpu', workspace: 'w_on', fromId: srcId, toId: switchId }]);
    expect(envLookups).toEqual([
      { kind: 'vault', machine: 'gpu', ws: 'w_on' },
      { kind: 'collab', machine: 'gpu', ws: 'w_on' },
    ]);
  });

  test('a chat whose session could not be registered is made all the same', async () => {
    const refusing: CollabChats = {
      enabled: (machine, ws) => machine === 'gpu' && ws === 'w_on',
      started: () => {
        throw new Error('invalid workspace');
      },
      deleted: () => {},
    };
    const r2 = await start({ collabChats: refusing });
    expect((await r2.call('POST', m('new'), JSON.stringify({ kind: 'claude', cwd: '/work/proj', workspace: 'w_on' })))[0]).toBe(200);
    expect(r2.lastAudit()).toMatchObject({ event: 'chat.new', collab: false });
  });
});

describe('a chat that collaborates later', () => {
  test('in a workspace whose collaboration is on now: the host lets it, and it is registered', async () => {
    const started: Array<Parameters<CollabChats['started']>[1]> = [];
    const collabChats: CollabChats = {
      enabled: (machine, ws) => machine === 'gpu' && ws === 'w_on',
      started: (_c, made) => void started.push(made),
      deleted: () => {},
    };
    const r = await start({ collabChats });
    const id = chat.newChatID();
    r.host.chats.set(id, testChat({ id, kind: 'codex', cwd: '/work/proj', state: chat.State.Idle }));

    const [status, res] = await r.call('POST', m('collab'), JSON.stringify({ chat: id, workspace: 'w_on' }));
    expect(status).toBe(200);
    expect(res).toMatchObject({ chat: { id }, restarted: true });
    expect(r.host.requests.at(-1)).toMatchObject({ op: chat.Op.Collab, chat: id });
    expect(started).toEqual([{ machine: 'gpu', workspace: 'w_on', id, kind: 'codex', cwd: '/work/proj' }]);
    expect(r.lastAudit()).toMatchObject({ event: 'chat.collab', chat: id, collab: true, restarted: true });

    // Not where the switch is off; nothing is asked of the host.
    const asked = r.host.requests.length;
    const [off, offBody] = await r.call('POST', m('collab'), JSON.stringify({ chat: id, workspace: 'w_off' }));
    expect([off, offBody.error]).toEqual([409, 'collab_mcp_disabled']);
    expect(r.host.requests.length).toBe(asked);
    expect((await r.call('POST', m('collab'), JSON.stringify({ chat: 'nope', workspace: 'w_on' })))[0]).toBe(400);

    // A chat host of an earlier build knows no such op.
    r.host.reqErr.set(chat.Op.Collab, { code: chat.Code.BadRequest, message: 'unknown op' });
    const [old, oldBody] = await r.call('POST', m('collab'), JSON.stringify({ chat: id, workspace: 'w_on' }));
    expect([old, oldBody.error]).toEqual([409, 'chat_host_outdated']);
    expect(started).toHaveLength(1);
  });
});

describe("the hub's own prompts", () => {
  const ID = chat.newChatID();

  test('a handover while the host attaches prevents both a prompt and a terminal handoff', async () => {
    const handovers = new MemoryHandoverStore();
    const r = await start({ handovers });
    const from = chat.newChatID();
    for (const id of [ID, from]) r.host.chats.set(id, testChat({ id }));
    r.host.beforeRequest = (req) => {
      if (req.op === chat.Op.Attach) handovers.markHandedOver('gpu', req.chat!, chat.newChatID());
    };
    await expect(r.feature.control.prompt({ machine: 'gpu', chatId: ID, clientId: 'wake', text: 'hello' })).rejects.toMatchObject({
      code: 'handed_over',
    });
    expect(await r.call('POST', m(`handoff?chat=${from}`))).toMatchObject([409, { error: 'handed_over' }]);
    expect(r.host.commands).toEqual([]);
  });

  const setup = () => start({ host: (h) => h.chats.set(ID, testChat({ id: ID, kind: 'claude' })) });
  /** Whether p settled, and how, without waiting for it. */
  const watch = (p: Promise<void>) => {
    const st: { done: boolean; err?: unknown } = { done: false };
    p.then(
      () => (st.done = true),
      (e) => {
        st.done = true;
        st.err = e;
      },
    );
    return st;
  };
  const prompted = (r: Rig, n: number) => waitFor('the prompt', () => r.host.commands.length >= n && r.host.attachedTo(ID) > 0);
  const turn = (state: string, extra: Partial<chat.Event> = {}): chat.Event => ({ t: chat.EventType.Turn, state, ...extra });

  test('a prompt goes as text content after every stored event, and resolves with its ack', async () => {
    const r = await setup();
    await r.board.prompt('gpu', ID, { text: 'first task', clientId: 'collab-task-1', signal: AbortSignal.timeout(5000) });
    const req = r.host.requests.at(-1)!;
    expect([req.op, req.chat, req.from]).toEqual([chat.Op.Attach, ID, chat.AFTER_ALL]);
    expect(r.host.commands.at(-1)).toMatchObject({
      op: chat.CommandOp.Prompt,
      content: [{ type: 'text', text: 'first task' }],
      clientId: 'collab-task-1',
    });
    await waitFor('the connection to end', () => r.host.attachedTo(ID) === 0);

    r.host.ackErr.set(chat.CommandOp.Prompt, { code: chat.Code.InTerminal, message: 'a terminal runs the session' });
    await expect(r.board.prompt('gpu', ID, { text: 'x', clientId: 'c2', signal: AbortSignal.timeout(5000) })).rejects.toMatchObject({
      error: { code: chat.Code.InTerminal },
    });
  });

  test('a prompt that waits for its turn resolves when the turn that took it ended, not at its ack', async () => {
    const r = await setup();
    const f = r.host;
    const st = watch(r.board.prompt('gpu', ID, { text: 'wake', clientId: 'w1', until: 'turnEnded', signal: AbortSignal.timeout(5000) }));
    await prompted(r, 1);
    // The chat starts the turn with it, and acks.
    await f.emit(ID, { t: chat.EventType.User, clientId: 'w1', content: [{ type: 'text', text: 'wake' }] });
    await f.emit(ID, turn(chat.TurnState.Start));
    await flush();
    expect(st.done).toBe(false);
    // A subagent's turn is not the main agent's.
    await f.emit(ID, turn(chat.TurnState.End, { parent: 'tool_1', stopReason: 'end_turn' }));
    await flush();
    expect(st.done).toBe(false);
    await f.emit(ID, turn(chat.TurnState.End, { stopReason: 'end_turn' }));
    await waitFor('the prompt to settle', () => st.done);
    expect(st.err).toBeUndefined();

    // Acked after the turn ended (an agent whose prompt call lasts the
    // turn): it settles at the ack.
    f.holdAcks = true;
    const late = watch(r.board.prompt('gpu', ID, { text: 'wake', clientId: 'w2', until: 'turnEnded', signal: AbortSignal.timeout(5000) }));
    await prompted(r, 2);
    await f.emit(ID, { t: chat.EventType.User, clientId: 'w2' });
    await f.emit(ID, turn(chat.TurnState.End, { stopReason: 'end_turn' }));
    await flush();
    expect(late.done).toBe(false);
    f.held.shift()!();
    await waitFor('the prompt to settle', () => late.done);
    expect(late.err).toBeUndefined();
  });

  test('a queued prompt waits for the turn that takes it', async () => {
    const r = await setup();
    const f = r.host;
    const st = watch(r.board.prompt('gpu', ID, { text: 'wake', clientId: 'q1', until: 'turnEnded', signal: AbortSignal.timeout(5000) }));
    await prompted(r, 1);
    // The user's turn runs: the prompt waits in the queue, and that turn's
    // end is not its own.
    await f.emit(ID, { t: chat.EventType.Queued, clientId: 'q1', message: 'm1', state: chat.QueuedState.Waiting });
    await f.emit(ID, turn(chat.TurnState.End, { stopReason: 'end_turn' }));
    await flush();
    expect(st.done).toBe(false);
    await f.emit(ID, { t: chat.EventType.Queued, clientId: 'q1', message: 'm1', state: chat.QueuedState.Taken });
    await f.emit(ID, turn(chat.TurnState.Start));
    await f.emit(ID, turn(chat.TurnState.End, { stopReason: 'end_turn' }));
    await waitFor('the prompt to settle', () => st.done);
    expect(st.err).toBeUndefined();
  });

  test('a turn that failed or was cancelled, a withdrawn prompt and the end of the signal reject', async () => {
    const r = await setup();
    const f = r.host;
    const run = async (clientId: string, events: chat.Event[]) => {
      const n = f.commands.length + 1;
      const st = watch(r.board.prompt('gpu', ID, { text: 'wake', clientId, until: 'turnEnded', signal: AbortSignal.timeout(5000) }));
      await prompted(r, n);
      for (const ev of events) await f.emit(ID, ev);
      await waitFor('the prompt to settle', () => st.done);
      return st.err;
    };
    const user = (clientId: string): chat.Event => ({ t: chat.EventType.User, clientId });
    expect(
      await run('e1', [user('e1'), turn(chat.TurnState.Error, { error: { code: chat.Code.Ended, message: 'claude exited' } })]),
    ).toMatchObject({
      error: { code: chat.Code.Ended, message: 'claude exited' },
    });
    expect(await run('e2', [user('e2'), turn(chat.TurnState.End, { stopReason: 'cancelled' })])).toMatchObject({
      error: { message: 'the turn was cancelled' },
    });
    expect(await run('e3', [{ t: chat.EventType.Queued, clientId: 'e3', message: 'm', state: chat.QueuedState.Cancelled }])).toMatchObject({
      error: { message: 'the prompt was withdrawn before the agent took it' },
    });

    // A wake cancelled ends the wait and the connection.
    const ac = new AbortController();
    const n = f.commands.length + 1;
    const st = watch(r.board.prompt('gpu', ID, { text: 'wake', clientId: 'e4', until: 'turnEnded', signal: ac.signal }));
    await prompted(r, n);
    ac.abort(new Error('cancelled'));
    await waitFor('the prompt to settle', () => st.done);
    expect((st.err as Error).message).toBe('cancelled');
    await waitFor('the connection to end', () => f.attachedTo(ID) === 0);
  });
});
