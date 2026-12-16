import { describe, expect, test } from 'bun:test';
import { CHAT_HOST_NAME, HIDDEN_LABEL, hiddenValue } from '../../../../backend/shared/proto/agentproto/index.ts';
import { HCError } from '../../../../backend/shared/proto/hc/index.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import type { Backend } from '../backend.ts';
import { createTerminalControl } from '../control.ts';

function fakeRig(
  o: {
    records?: Record<string, Record<string, unknown>>;
    hidden?: readonly string[];
    layout?: unknown;
    runReply?: Record<string, unknown>;
    missing?: readonly string[];
    attachedOverride?: Record<string, Record<string, unknown>>;
    connectionSeq?: Array<boolean>;
  } = {},
) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const written: Buffer[] = [];
  const hiddenSet = new Set(o.hidden ?? []);
  const missingSet = new Set(o.missing ?? []);
  const records = o.records ?? {};
  const attachedOverride = o.attachedOverride ?? {};
  let connCall = 0;

  const conn = {
    async call(method: string, params: unknown) {
      calls.push({ method, params });
      if (method === 'doc.get') return o.layout ?? null;
      if (method === 'terminal.get') {
        const target = (params as { terminal: string }).terminal;
        if (missingSet.has(target)) throw new HCError(-32000, `no terminal ${target}`, 'not_found', '');
        if (records[target]) return records[target];
        return { address: target, name: 'bash', labels: {} };
      }
      if (method === 'terminal.read') return { text: 'visible screen' };
      if (method === 'terminal.run') return o.runReply ?? { address: 't_new' };
      if (method === 'terminal.kill') return {};
      return {};
    },
    async attach(params: { terminal: string }) {
      calls.push({ method: 'terminal.attach', params });
      return {
        attached: {
          terminal: attachedOverride[params.terminal] ?? records[params.terminal] ?? { address: params.terminal, name: 'bash', labels: {} },
        },
        stream: {
          write: (b: Buffer) => void written.push(b),
          close: () => {},
        },
      };
    },
  };

  const backend = {
    live: () => Object.keys(records),
    isHidden: (addr: string) => hiddenSet.has(addr),
    record: (addr: string) => records[addr],
    connection: () => {
      if (o.connectionSeq) {
        const idx = Math.min(connCall++, o.connectionSeq.length - 1);
        return o.connectionSeq[idx] ? conn : null;
      }
      return conn;
    },
    localTarget: (addr: string) => (addr.includes('/') ? null : addr),
  } as unknown as Backend;

  return { calls, written, backend, control: createTerminalControl((m) => (m === 'local' ? backend : undefined)) };
}

describe('TerminalControl', () => {
  test('list maps layout workspaces with label fallback, skips hidden terminals, and deduplicates workspace ids', async () => {
    const { control } = fakeRig({
      hidden: ['t_hidden'],
      records: {
        t_vis: { address: 't_vis', title: 'shell', state: 'live', cols: 80, rows: 24, labels: { workspace: 'ws1', protected: '1' } },
        t_hidden: { address: 't_hidden', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: hiddenValue(CHAT_HOST_NAME) } },
        t_hidden_rec: { address: 't_hidden_rec', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: hiddenValue(CHAT_HOST_NAME) } },
        'box/t9': { address: 'box/t9', title: 'remote', state: 'live', labels: {} },
        t_other_rec: { address: 'box/t10', title: 'remote-rec', state: 'live', labels: {} },
        t_user: { address: 't_user', name: 'zsh', state: 'live', cwd: '/work', labels: { protected: 'true' } },
        t_run: { address: 't_run', title: 'build', state: 'live', labels: { workspace: 'ws1' } },
        t_none: { address: 't_none', title: 'stray', state: 'live', labels: {} },
        t_dup_ws: { address: 't_dup_ws', title: 'dup', state: 'live', labels: {} },
      },
      layout: {
        name: 'layout',
        version: 3,
        value: {
          version: 2,
          workspaces: [
            { id: 'ws1', tabs: [{ root: { terminal: 't_user' } }] },
            // Duplicate ws1 must be ignored (matches shared/lib/layout.ts).
            { id: 'ws1', tabs: [{ root: { terminal: 't_dup_ws' } }] },
            {
              id: 'ws2',
              tabs: [{ root: { split: 'horizontal', ratio: 0.5, children: [{ code: { id: 'c' } }, { terminal: 't_vis' }] } }],
            },
          ],
        },
      },
    });

    const list = await control.list('local');
    expect(list.map((t) => [t.id, t.workspaceId, t.protected])).toEqual([
      ['t_vis', 'ws2', true],
      ['t_user', 'ws1', true],
      ['t_run', 'ws1', false],
      ['t_none', undefined, false],
      ['t_dup_ws', undefined, false],
    ]);
    // Unknown machine with no backend returns empty list.
    expect(await control.list('missing')).toEqual([]);
  });

  test('readVisibleScreen enforces lines: 0 and rejects hidden and other-machine terminals', async () => {
    const { calls, control } = fakeRig({
      hidden: ['t_hidden'],
      records: {
        t_vis: { address: 't_vis', name: 'bash', labels: {} },
        t_hidden: { address: 't_hidden', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: hiddenValue(CHAT_HOST_NAME) } },
        t_other: { address: 'box/t9', name: 'bash', labels: {} },
      },
    });

    const screen = await control.readVisibleScreen('local', 't_vis');
    expect(screen).toEqual({ text: 'visible screen' });
    expect(calls.find((c) => c.method === 'terminal.read')?.params).toEqual({ terminal: 't_vis', lines: 0 });

    await expect(control.readVisibleScreen('local', 't_hidden')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(control.readVisibleScreen('local', 't_other')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(control.readVisibleScreen('local', 'box/t9')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(control.readVisibleScreen('missing', 't_vis')).rejects.toMatchObject({ code: 'terminals_unavailable', status: 503 });
  });

  test('spawn tags workspace/name labels and accepts both address and nested terminal.address replies', async () => {
    const r1 = fakeRig({ runReply: { address: 't_new' } });
    expect(await r1.control.spawn('local', { workspaceId: 'ws1', command: 'make', cwd: '/work', label: 'build' })).toEqual({
      terminalId: 't_new',
    });
    expect(r1.calls.find((c) => c.method === 'terminal.run')?.params).toEqual({
      argv: ['/bin/sh', '-c', 'make'],
      cwd: '/work',
      keep: true,
      labels: { workspace: 'ws1', name: 'build' },
    });

    const r2 = fakeRig({ runReply: { terminal: { address: 't_nested' } } });
    expect(await r2.control.spawn('local', { workspaceId: 'ws1' })).toEqual({ terminalId: 't_nested' });

    const r3 = fakeRig({ runReply: {} });
    await expect(r3.control.spawn('local', { workspaceId: 'ws1' })).rejects.toMatchObject({ code: 'spawn_failed', status: 502 });
  });

  test('writeInput writes bytes through shells and maps hidden, other-machine, missing, and disconnect errors to Fail', async () => {
    const { calls, written, control } = fakeRig({
      hidden: ['t_hidden'],
      missing: ['t_gone'],
      records: {
        t_vis: { address: 't_vis', name: 'bash', cols: 80, rows: 24, labels: {} },
        t_hidden: { address: 't_hidden', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: hiddenValue(CHAT_HOST_NAME) } },
        t_hidden_rec: { address: 't_hidden_rec', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: hiddenValue(CHAT_HOST_NAME) } },
        t_becomes_hidden: { address: 't_becomes_hidden', name: 'bash', cols: 80, rows: 24, labels: {} },
        t_other: { address: 'box/t9', name: 'bash', labels: {} },
      },
      attachedOverride: {
        t_becomes_hidden: { address: 't_becomes_hidden', name: CHAT_HOST_NAME, labels: { [HIDDEN_LABEL]: hiddenValue(CHAT_HOST_NAME) } },
      },
    });

    await control.writeInput('local', 't_vis', 'echo hi\n');
    expect(Buffer.concat(written).toString('utf8')).toBe('echo hi\n');

    for (const target of ['t_hidden', 't_hidden_rec', 't_becomes_hidden', 't_other', 'box/t9', 't_gone']) {
      let err: unknown;
      try {
        await control.writeInput('local', target, 'should-not-write\n');
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(Fail);
      expect(err).toMatchObject({ code: 'not_found', status: 404, message: 'terminal not found' });
    }
    expect(Buffer.concat(written).toString('utf8')).toBe('echo hi\n');

    // Mid-call core disconnect between requireConn and shells.send maps to 503 Fail.
    const dropRig = fakeRig({
      records: { t_vis: { address: 't_vis', name: 'bash', cols: 80, rows: 24, labels: {} } },
      connectionSeq: [true, false],
    });
    let dropErr: unknown;
    try {
      await dropRig.control.writeInput('local', 't_vis', 'x');
    } catch (e) {
      dropErr = e;
    }
    expect(dropErr).toBeInstanceOf(Fail);
    expect(dropErr).toMatchObject({ code: 'terminals_unavailable', status: 503 });

    await control.close('local', 't_vis');
    expect(calls.find((c) => c.method === 'terminal.kill')?.params).toEqual({ terminal: 't_vis' });

    await expect(control.close('local', 't_hidden')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(control.close('local', 't_other')).rejects.toMatchObject({ code: 'not_found', status: 404 });
    await expect(control.writeInput('missing', 't_vis', 'x')).rejects.toMatchObject({ code: 'terminals_unavailable', status: 503 });
  });
});
