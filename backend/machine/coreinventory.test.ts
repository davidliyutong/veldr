import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { LAYOUT_DOCUMENT } from '#shared/lib/layout.ts';
import { Op, CHAT_HOST_NAME, HIDDEN_LABEL, HIDDEN_CHAT_HOST } from '#shared/proto/agentproto/index.ts';
import { inventoryOf } from './coreinventory.ts';
import { FakeCore } from './testdata/fakehc.ts';
import { rig } from './testing.ts';

test('legacy inventory protects reserved terminals without inspecting chat or leaking terminal data', async () => {
  const r = await rig();
  const socket = join(r.dirs.run, 'hc.sock');
  const core = new FakeCore();
  const status = async (inventory = true) =>
    (await r.session.request({ op: Op.HC, action: 'status', hc_inventory: inventory ? LAYOUT_DOCUMENT : undefined })).hc;
  try {
    // Stopped core -> unknown with reason 'stopped', starts nothing.
    expect((await status())?.inventory).toMatchObject({ state: 'unknown', reason: 'stopped' });
    expect(existsSync(socket)).toBe(false);

    await core.listen(socket);
    expect((await status(false))?.inventory).toBeUndefined();
    expect(core.calls).toHaveLength(0);

    core.doc = { version: 12, value: { key: 'secret-layout' } };
    expect((await status())?.inventory).toMatchObject({ state: 'legacy-empty', live: 0, layoutVersion: 12 });

    const row = { address: 't1', name: 'terminal', argv: ['secret-command'], labels: { [HIDDEN_LABEL]: HIDDEN_CHAT_HOST }, state: 'live' };
    core.terminals.set('t1', row);
    core.terminals.set('t2', { ...row, address: 't2', name: CHAT_HOST_NAME });
    core.terminals.set('t3', { ...row, address: 't3', state: 'finished' });

    const current = await status();
    expect(current?.inventory).toMatchObject({ state: 'legacy-occupied', live: 1, layoutVersion: 12 });
    expect(JSON.stringify(current?.inventory)).not.toContain('secret');
    core.terminals.delete('t1');
    expect((await status())?.inventory).toMatchObject({ state: 'legacy-occupied', live: 0 });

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
    core.close();
    await r.close();
  }
});
