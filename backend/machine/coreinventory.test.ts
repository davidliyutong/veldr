import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Op, CHAT_HOST_NAME, HIDDEN_LABEL, HIDDEN_CHAT_HOST } from '#shared/proto/agentproto/index.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import { activity } from './coreinventory.ts';
import { FakeCore } from './testdata/fakehc.ts';
import { rig } from './testing.ts';

test('inventory starts nothing, counts hidden and visible programs separately and exposes no terminal data', async () => {
  const r = await rig();
  const socket = join(r.dirs.run, 'hc.sock');
  const core = new FakeCore();
  const status = async (inventory = true) => (await r.session.request({ op: Op.HC, action: 'status', hc_inventory: inventory })).hc;
  try {
    expect((await status())?.inventory).toMatchObject({ state: 'unknown' });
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
    const current = await status();
    expect(current?.inventory).toMatchObject({ state: 'legacy-occupied', live: 1, chatHosts: 1, chatActivity: 'unknown' });
    expect(JSON.stringify(current?.inventory)).not.toContain('secret');
    core.terminals.clear();
    core.doc = { version: 12 };
    expect((await status())?.inventory?.state).toBe('unknown');
    core.fail.set('terminal.list', 'unavailable');
    const failed = await status();
    expect(failed?.inventory?.state).toBe('unknown');
    expect(failed?.inventory?.live).toBeUndefined();
    expect(new Set(core.calls.map((c) => c.method))).toEqual(new Set(['terminal.list', 'doc.get']));
  } finally {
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
