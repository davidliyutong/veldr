import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { LAYOUT_DOCUMENT } from '#shared/lib/layout.ts';
import { Reader, write } from '#shared/lib/streamio.ts';
import { Op, CHAT_HOST_NAME, HIDDEN_LABEL, HIDDEN_CHAT_HOST } from '#shared/proto/agentproto/index.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import { activity, inventoryOf } from './coreinventory.ts';
import { FakeCore } from './testdata/fakehc.ts';
import { rig } from './testing.ts';

function fakeChatHost(socketPath: string, getStatus: () => chat.HostStatus): Promise<{ close(): Promise<void> }> {
  const srv: Server = createServer((c) => {
    c.on('error', () => {});
    void (async () => {
      const reader = new Reader(c);
      const status = getStatus();
      await write(
        c,
        chat.line({
          host: { proto: chat.PROTO, pid: status.pid, version: '1.0.0', build: 'test', exe_time: 1 },
        }),
      );
      const raw = (await chat.readLine(reader)).toString();
      const req = JSON.parse(raw) as { op: string };
      if (req.op === chat.Op.HostStatus) {
        await write(c, chat.line({ ok: true, hostStatus: status }));
      }
      c.end();
    })().catch(() => c.destroy());
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(socketPath, () => {
      srv.off('error', reject);
      resolve({
        close: () => new Promise<void>((res) => srv.close(() => res())),
      });
    });
  });
}

test('inventory starts nothing, reports busy/idle chat hosts and unknown reasons, and exposes no terminal data', async () => {
  const r = await rig();
  const socket = join(r.dirs.run, 'hc.sock');
  const chatSocket = join(r.dirs.run, chat.SOCKET_NAME);
  const core = new FakeCore();
  const status = async (inventory = true) => (await r.session.request({ op: Op.HC, action: 'status', hc_inventory: inventory })).hc;
  let chatState = {
    proto: chat.PROTO,
    pid: process.pid,
    terminalId: 't2',
    busy: true,
    ending: 0,
    liveAgents: 1,
    sessions: [{ state: chat.State.Working, starting: false }],
  } as unknown as chat.HostStatus;
  let chatSrv: { close(): Promise<void> } | null = null;
  try {
    // Stopped core -> unknown with reason 'stopped', starts nothing.
    expect((await status())?.inventory).toMatchObject({ state: 'unknown', reason: 'stopped' });
    expect(existsSync(socket)).toBe(false);

    await core.listen(socket);
    expect((await status(false))?.inventory).toBeUndefined();
    expect(core.calls).toHaveLength(0);

    core.doc = { version: 12, value: { key: 'secret-layout' } };
    expect((await status())?.inventory).toMatchObject({ state: 'legacy-empty', live: 0, chatHosts: 0, layoutVersion: 12 });

    const row = { address: 't1', name: 'terminal', argv: ['secret-command'], labels: { [HIDDEN_LABEL]: HIDDEN_CHAT_HOST }, state: 'live' };
    core.terminals.set('t1', row);
    core.terminals.set('t2', { ...row, address: 't2', name: CHAT_HOST_NAME });
    core.terminals.set('t3', { ...row, address: 't3', state: 'finished' });

    // Without chat.sock answering: legacy-occupied with unknown chatActivity.
    const current = await status();
    expect(current?.inventory).toMatchObject({
      state: 'legacy-occupied',
      live: 1,
      chatHosts: 1,
      chatActivity: 'unknown',
      layoutVersion: 12,
    });
    expect(JSON.stringify(current?.inventory)).not.toContain('secret');

    // Busy chat host -> legacy-occupied with chatActivity: 'busy'.
    chatSrv = await fakeChatHost(chatSocket, () => chatState);
    expect((await status())?.inventory).toMatchObject({
      state: 'legacy-occupied',
      live: 1,
      chatHosts: 1,
      chatActivity: 'busy',
      layoutVersion: 12,
    });

    // Idle chat host -> legacy-occupied with chatActivity: 'idle'.
    chatState = {
      ...chatState,
      busy: false,
      sessions: [{ state: chat.State.Idle, starting: false }],
    } as unknown as chat.HostStatus;
    expect((await status())?.inventory).toMatchObject({
      state: 'legacy-occupied',
      live: 1,
      chatHosts: 1,
      chatActivity: 'idle',
      layoutVersion: 12,
    });

    // Incomplete doc -> unknown with reason 'incomplete' and no partial counts.
    core.terminals.clear();
    core.doc = { version: 12 };
    const incompleteDoc = await status();
    expect(incompleteDoc?.inventory).toMatchObject({ state: 'unknown', reason: 'incomplete' });
    expect('live' in (incompleteDoc?.inventory ?? {})).toBe(false);

    // Incomplete terminal list (unknown terminal state) -> unknown with reason 'incomplete'.
    core.doc = { version: 12, value: { workspaces: [] } };
    core.terminals.set('t4', { ...row, address: 't4', state: 'mystery' });
    const incompleteList = await status();
    expect(incompleteList?.inventory).toMatchObject({ state: 'unknown', reason: 'incomplete' });
    core.terminals.clear();

    // Changed core identity/version between hello and inventory dial -> unknown with reason 'changed'.
    const changed = await inventoryOf(
      '',
      socket,
      { generation: 1, version: '9.9.9', framed: true, core: { id: 'different-core', name: 'x' }, methods: null, features: null },
      LAYOUT_DOCUMENT,
    );
    expect(changed).toMatchObject({ state: 'unknown', reason: 'changed' });

    // Unreachable / RPC error -> unknown with reason 'unreachable' and no counts.
    core.fail.set('terminal.list', 'unavailable');
    const failed = await status();
    expect(failed?.inventory).toMatchObject({ state: 'unknown', reason: 'unreachable' });
    expect('live' in (failed?.inventory ?? {})).toBe(false);

    // Strictly read-only: only terminal.list and doc.get are ever called (never terminal.read).
    expect(new Set(core.calls.map((c) => c.method))).toEqual(new Set(['terminal.list', 'doc.get']));
  } finally {
    await chatSrv?.close();
    core.close();
    await r.close();
  }
});

test('chat occupancy requires a matching terminal and complete diagnostic response', () => {
  const status = { proto: chat.PROTO, terminalId: 't1', sessions: [{ state: 'idle' }], liveAgents: 1, ending: 0 } as chat.HostStatus;
  expect(activity(status, 't2')).toBe('unknown');
  expect(activity({ ...status, liveAgents: 2 }, 't1')).toBe('unknown');
  expect(activity(status, 't1')).toBe('unknown');
  expect(activity({ ...status, busy: false }, 't1')).toBe('idle');
  expect(activity({ ...status, busy: true, liveAgents: 0, sessions: [] }, 't1')).toBe('busy');
  for (const state of ['starting', 'working', 'waiting']) {
    status.sessions[0]!.state = state;
    expect(activity(status, 't1')).toBe('busy');
  }
});
