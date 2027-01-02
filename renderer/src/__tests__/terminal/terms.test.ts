// The page's model of the machines' terminals and layouts (state/terms.ts)
// against a scripted hub: reading and writing the layout document, other
// clients' changes, programs ending, and terminals asked for early.

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/conn', () => ({ conn: { setTheme: () => {} } }));

import { FakeHub, readyMachine, seedMachines, settle } from '../fakeTerms';
import { layoutOf, splitTab, termTab, workspaceOf } from '../layoutFixtures';
import { TermConnection, type Socket } from '@workspace/terminal/connection';
import { subscribeBeforeLaunch, TermModel, useTerms } from '../../state/terms';
import { actions, attentionList } from '../../actions';
import { capturePlacement } from '../../actions/context';
import { dismissAttentionItem, isAttentionDismissed, resetDismissed } from '../../state/dismissedAttention';
import { terminalOnScreen } from '../../attention/seen';
import * as L from '../../core/layout';

const tab = (...terminals: string[]): L.Tab =>
  terminals.length === 1 ? termTab(terminals[0]) : splitTab({ terminal: terminals[0] }, { terminal: terminals[1] });

describe('TermModel', () => {
  it('retires layout waits on cancellation, removal and session replacement', async () => {
    const hub = new FakeHub();
    const model = hub.install();
    const cancel = new AbortController();
    const cancelled = model.whenLayoutLoaded('m', cancel.signal);
    const waiting = model.whenLayoutLoaded('m');
    const retired = capturePlacement('m');
    cancel.abort();
    expect((await cancelled)()).toBeUndefined();
    model.forget('m');
    hub.machine('m', [FakeHub.term('a')]);
    const fresh = model.whenLayoutLoaded('m');
    const placed = capturePlacement('m');
    model.subscribe('m');
    await settle();
    expect((await waiting)()).toBeUndefined();
    const read = await fresh;
    expect(read()).toBeDefined();
    expect(retired()).toBe(false);
    expect(placed()).toBe(true);
    const place = vi.fn((l: L.Layout) => l);
    const late = model.run('m', {}, place);
    hub.push({ t: 'backend', m: 'm', state: 'error', code: 'machine_offline' });
    expect(model.layout('m')).toBeDefined();
    expect((await model.whenLayoutLoaded('m'))()).toBeUndefined();
    const offline = capturePlacement('m');
    hub.handle({ t: 'sub', m: 'm' });
    // The previous document remains visible while the new read is in flight.
    expect(model.layout('m')).toBeDefined();
    const opening = model.whenLayoutLoaded('m');
    const queued = model.run('m', {}, place);
    model.forget('m');
    model.subscribe('m');
    await settle();
    expect(model.layout('m')).toBeDefined();
    expect(read()).toBeUndefined();
    expect((await opening)()).toBeUndefined();
    expect(placed()).toBe(false);
    expect(offline()).toBe(false);
    expect(await Promise.all([late, queued])).toEqual([undefined, undefined]);
    expect(place).not.toHaveBeenCalled();
    expect(hub.calls.filter((c) => c.method === 'terminal.run')).toHaveLength(1);
  });

  it('forgets a removed machine entirely, its terminals and backend too', async () => {
    const hub = new FakeHub();
    hub.machine('m', [FakeHub.term('t1')], layoutOf([]));
    hub.machine('gone', [FakeHub.term('t1')], layoutOf([]));
    const model = hub.install();
    model.subscribe('m');
    model.subscribe('gone');
    await settle();
    expect(Object.keys(useTerms.getState().machines).sort()).toEqual(['gone', 'm']);
    const goneItem = { m: 'gone', terminal: 't1', status: 'done' as const };
    dismissAttentionItem(goneItem);
    expect(isAttentionDismissed(goneItem)).toBe(true);
    model.forget('gone');
    expect(Object.keys(useTerms.getState().machines)).toEqual(['m']);
    expect(model.store.backends.has('gone')).toBe(false);
    expect(model.store.terminals('gone')).toEqual([]);
    expect(isAttentionDismissed(goneItem)).toBe(false);
    resetDismissed();
  });

  it('reads the layout after the terminals, with a first workspace where none was written, without ended terminals', async () => {
    const hub = new FakeHub();
    hub.machine('m', [FakeHub.term('t1')]);
    // Every workspace of this one was closed: it stays without one.
    hub.machine('e', [], layoutOf([]));
    hub.machine(
      'n',
      [FakeHub.term('a'), FakeHub.term('b')],
      layoutOf(workspaceOf([tab('a', 'gone'), tab('b')], { id: 'xxxxxxxx', name: 'x', selected: 1 })),
    );
    const model = hub.install();
    model.subscribe('m');
    model.subscribe('n');
    model.subscribe('e');
    await settle();
    expect(useTerms.getState().connected).toBe(true);
    expect(useTerms.getState().machines.e.layout?.workspaces).toEqual([]);
    // A pane opened there makes its workspace.
    model.mutate('e', (l) => L.openTerminal(l, 't9'));
    expect(model.layout('e')?.workspaces.map((w) => L.workspaceTerminals(w))).toEqual([['t9']]);
    const m = useTerms.getState().machines.m;
    expect(m.backend?.phase).toBe('ready');
    expect(Object.keys(m.terminals)).toEqual(['t1']);
    expect(m.layout?.workspaces.map((w) => w.name)).toEqual(['']);
    // Both changes are written back.
    expect(hub.layout('m')?.workspaces).toHaveLength(1);
    expect(hub.layout('n')?.workspaces[0].tabs.map((x) => L.tabTerminals(x))).toEqual([['a'], ['b']]);
  });

  it('shows a partial layout without writing or treating it as synchronized until a complete read', async () => {
    const hub = new FakeHub();
    const fm = hub.machine('m', [FakeHub.term('a')], {
      version: 2,
      workspaces: [{ id: 'w', tabs: [tab('a'), tab('gone'), null] }],
    });
    const model = hub.install();
    model.subscribe('m');
    await settle();
    expect(model.layout('m')?.workspaces[0].tabs[0]).toEqual(tab('a'));
    expect(model.syncedVersion('m')).toBeUndefined();
    const partial = capturePlacement('m');
    expect((await model.whenLayoutLoaded('m'))()).toBeUndefined();
    expect(await actions.openView('m', { plugin: 'files', kind: 'editor' })).toBe('');
    expect(model.mutate('m', (l) => L.renameWorkspace(l, 'w', 'local'))).toBe(false);
    expect(hub.calls.some((c) => c.method === 'doc.set')).toBe(false);

    fm.layout = { version: 2, workspaces: [{ id: 'w', tabs: [tab('a')] }] };
    hub.event('m', 'doc', '', { name: 'layout', version: ++fm.version });
    await settle();
    expect(model.syncedVersion('m')).toBe(fm.version);
    expect(partial()).toBe(false);
    expect(model.mutate('m', (l) => L.renameWorkspace(l, 'w', 'local'))).toBe(true);
    await settle();
    expect(hub.layout('m')?.workspaces[0].name).toBe('local');
  });

  it('writes one change at a time, and takes another client’s newer layout', async () => {
    const hub = new FakeHub();
    hub.machine(
      'm',
      [FakeHub.term('a'), FakeHub.term('b')],
      L.sharedLayout(layoutOf(workspaceOf([tab('a'), tab('b')], { id: 'xxxxxxxx', name: 'x' }))),
    );
    const model = hub.install();
    model.subscribe('m');
    await settle();
    const sets = () => hub.calls.filter((c) => c.method === 'doc.set').length;
    model.mutate('m', (l) => L.renameWorkspace(l, 'xxxxxxxx', 'one'));
    model.mutate('m', (l) => L.selectTab(l, 'xxxxxxxx', 1));
    await settle();
    expect(model.layout('m')).toMatchObject({ workspaces: [{ name: 'one', selected: 1 }] });
    expect(hub.layout('m')?.workspaces[0].name).toBe('one');
    expect(sets()).toBe(1);
    // Another client writes: its version is read.
    const fm = hub.machines.get('m')!;
    fm.layout = { ...(fm.layout as L.Layout), workspaces: [{ ...(fm.layout as L.Layout).workspaces[0], name: 'theirs' }] };
    fm.version++;
    hub.event('m', 'doc', '', { name: 'layout', version: fm.version });
    await settle();
    expect(model.layout('m')?.workspaces[0].name).toBe('theirs');
    // A write on a stale version is refused: theirs wins, read again.
    fm.version++;
    model.mutate('m', (l) => L.renameWorkspace(l, 'xxxxxxxx', 'mine'));
    await settle();
    expect(model.layout('m')?.workspaces[0].name).toBe('theirs');

    // The server can announce another client's write before our older
    // acknowledgement. Do not submit the queued edit over their revision.
    const writes: unknown[] = [];
    const handle = hub.handle.bind(hub);
    hub.handle = (msg) => {
      if (msg.method === 'doc.set') writes.push(msg.rid);
      else handle(msg);
    };
    const rename = (name: string) =>
      model.mutateReported(
        'm',
        (l) => L.renameWorkspace(l, 'xxxxxxxx', name),
        (l) => l.workspaces[0].name === name,
      );
    const sent = rename('sent');
    const queued = rename('queued');
    const result = model.whenWritten('m');
    fm.version += 2;
    hub.event('m', 'doc', '', { name: 'layout', version: fm.version });
    hub.push({ t: 'res', rid: writes[0], result: { version: fm.version - 1 } });
    await settle();
    expect(writes).toHaveLength(1);
    expect(await sent).toBe('committed');
    expect(await queued).toBe('rejected');
    expect(await result).toBe(false);
    expect(model.syncedVersion('m')).toBe(fm.version);
    expect(model.layout('m')?.workspaces[0].name).toBe('theirs');

    model.mutate('m', (l) => L.renameWorkspace(l, 'xxxxxxxx', 'unconfirmed'));
    const committed = model.whenLayoutCommitted('m');
    hub.push({ t: 'res', rid: writes[1], result: {} });
    expect((await committed)()).toBeUndefined();
    await settle();
    expect(model.layout('m')?.workspaces[0].name).toBe('theirs');
  });

  it('closes the pane of a program that ended and removes its terminal', async () => {
    const hub = new FakeHub();
    hub.machine('m', [FakeHub.term('a'), FakeHub.term('b')], layoutOf(workspaceOf([tab('a', 'b')], { id: 'xxxxxxxx', name: 'x' })));
    const model = hub.install();
    model.subscribe('m');
    await settle();
    hub.event('m', 'finished', 'a', { reason: 'exited', exit_code: 0 });
    await settle();
    expect(model.layout('m')?.workspaces[0].tabs[0].root).toEqual({ terminal: 'b' });
    expect(hub.calls.find((c) => c.method === 'terminal.rm')?.params).toEqual({ terminal: 'a' });
  });

  it('runs a terminal asked for before the machine was ready, once it is', async () => {
    const hub = new FakeHub();
    hub.machine('m', [], layoutOf(workspaceOf([], { id: 'xxxxxxxx', name: 'x', cwd: '/srv' })));
    const model = hub.install();
    seedMachines([readyMachine('m', { kind: 'local' })], 'm');
    const opened = actions.newTab('m');
    await settle();
    await opened;
    expect(model.isSubscribed('m')).toBe(true);
    expect(hub.calls.find((c) => c.method === 'terminal.run')?.params).toEqual({
      keep: true,
      cwd: '/srv',
      workspace: 'xxxxxxxx',
      display: expect.any(Object),
    });
    expect(model.layout('m')?.workspaces[0].tabs.map((x) => x.focused)).toEqual(['t1']);
    expect(terminalOnScreen('m', 't1')).toBe(true);
    expect(terminalOnScreen('m', 'other')).toBe(false);
    const off = subscribeBeforeLaunch(() => model.forget('m'));
    try {
      expect(await model.run('m', {}, L.openTerminal)).toBeUndefined();
      expect(hub.calls.filter((c) => c.method === 'terminal.run')).toHaveLength(1);
    } finally {
      off();
    }
  });

  it('opens a tab of a workspace in the home directory where the focused terminal is', async () => {
    const hub = new FakeHub();
    hub.machine(
      'm',
      [FakeHub.term('a', { foreground: { name: 'zsh', cwd: '/home/u/proj' } })],
      layoutOf(workspaceOf([tab('a')], { id: 'xxxxxxxx', name: '', cwd: '/home/u/' })),
    );
    const model = hub.install();
    seedMachines([readyMachine('m', { home: '/home/u' })]);
    model.subscribe('m');
    await settle();
    await actions.newTab('m', 'xxxxxxxx');
    expect(hub.calls.filter((c) => c.method === 'terminal.run').pop()?.params).toEqual({
      keep: true,
      cwd: '/home/u/proj',
      workspace: 'xxxxxxxx',
      display: expect.any(Object),
    });
    // A pane split on a GPU asks the hub for it (program windows' gpupick).
    await actions.split('m', 'a', 'right', undefined, 'GPU-bbbbbbbb');
    expect(hub.calls.filter((c) => c.method === 'terminal.run').pop()?.params).toMatchObject({
      gpu: 'GPU-bbbbbbbb',
      workspace: 'xxxxxxxx',
    });
  });

  it('lists agents by how much they need the user', async () => {
    const hub = new FakeHub();
    hub.machine(
      'm',
      [
        FakeHub.term('w', { agent: 'codex', agent_status: 'working' }),
        FakeHub.term('d', { agent: 'claude', agent_status: 'done' }),
        FakeHub.term('b', { agent: 'claude', agent_status: 'blocked' }),
        FakeHub.term('s'),
        FakeHub.term('r', { status: { state: 'working' } }),
      ],
      layoutOf(workspaceOf(['w', 'd', 'b', 's', 'r'].map((a) => termTab(a)))),
    );
    const model = hub.install();
    seedMachines([readyMachine('m', { kind: 'local' })]);
    model.subscribe('m');
    await settle();
    expect(attentionList().map((i) => [i.terminal, i.status])).toEqual([
      ['b', 'blocked'],
      ['d', 'done'],
      ['r', 'working'],
      ['w', 'working'],
    ]);
  });

  it('does not schedule offline loadLayout retries after disconnect or resurrect forgotten machines', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      class ScriptedSocket implements Socket {
        binaryType = '';
        onopen: (() => void) | null = null;
        onclose: (() => void) | null = null;
        onmessage: ((ev: { data: unknown }) => void) | null = null;
        sent: Array<Record<string, unknown>> = [];
        send(data: string | Uint8Array) {
          if (typeof data === 'string') this.sent.push(JSON.parse(data));
        }
        close() {
          this.onclose?.();
        }
        deliver(msg: unknown) {
          this.onmessage?.({ data: JSON.stringify(msg) });
        }
      }
      const sockets: ScriptedSocket[] = [];
      const conn = new TermConnection(() => {
        const s = new ScriptedSocket();
        sockets.push(s);
        return s;
      });
      const model = new TermModel(conn);
      useTerms.setState({ connected: false, machines: {} });
      model.start();
      const s1 = sockets[0];
      s1.onopen!();

      // 1. Subscribe to m1; doc.get stays in flight when socket drops.
      model.subscribe('m1');
      s1.deliver({ t: 'backend', m: 'm1', state: 'ready' });
      s1.deliver({ t: 'snapshot', m: 'm1', terminals: [FakeHub.term('t1')] });
      const docGetCalls = (s: ScriptedSocket, m: string) =>
        s.sent.filter((msg) => msg.t === 'call' && msg.m === m && msg.method === 'doc.get');
      expect(docGetCalls(s1, 'm1')).toHaveLength(1);

      // Drop connection: dropped() rejects replies before onConnection(false).
      // Rejection microtask must NOT schedule an offline loadLayout retry timer,
      // and stale terminal records are cleared so no disconnected alerts remain.
      s1.onclose!();
      expect(useTerms.getState().machines.m1?.terminals).toEqual({});
      await Promise.resolve();
      await Promise.resolve();
      // Keep reconnect socket unopened while advancing past retry backoff window.
      vi.advanceTimersByTime(10_000);
      expect(sockets.length).toBeGreaterThanOrEqual(2);
      expect(docGetCalls(s1, 'm1')).toHaveLength(1);

      // 2. Reconnect on s2, subscribe to m2 and m3, then forget both while their doc.get calls are in flight.
      const s2 = sockets[sockets.length - 1];
      s2.onopen!();
      model.subscribe('m2');
      model.subscribe('m3');
      s2.deliver({ t: 'backend', m: 'm2', state: 'ready' });
      s2.deliver({ t: 'snapshot', m: 'm2', terminals: [FakeHub.term('a')] });
      s2.deliver({ t: 'backend', m: 'm3', state: 'ready' });
      s2.deliver({ t: 'snapshot', m: 'm3', terminals: [FakeHub.term('b')] });
      const ridM2 = docGetCalls(s2, 'm2')[0].rid;
      const ridM3 = docGetCalls(s2, 'm3')[0].rid;

      model.forget('m2');
      model.forget('m3');

      // Late resolve for forgotten m2 must NOT resurrect its layout or store entry.
      s2.deliver({
        t: 'res',
        rid: ridM2,
        result: {
          name: 'layout',
          version: 1,
          value: layoutOf(workspaceOf([tab('a')], { id: 'w2', name: 'x' })),
        },
      });
      // Late reject for forgotten m3 must NOT schedule retries.
      s2.deliver({ t: 'res', rid: ridM3, error: { kind: 'unavailable', message: 'gone' } });
      await Promise.resolve();
      await Promise.resolve();
      vi.advanceTimersByTime(10_000);

      expect(model.layout('m2')).toBeUndefined();
      expect(useTerms.getState().machines.m2).toBeUndefined();
      expect(docGetCalls(s2, 'm3')).toHaveLength(1);
      conn.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

it('ignores a stale layout reply within one session', async () => {
  const hub = new FakeHub();
  const doc = (name: string) => L.sharedLayout(layoutOf(workspaceOf([tab('p1')], { id: 'w1w1w1w1', name })));
  hub.machine('m', [FakeHub.term('p1')], doc('base'));
  const model = hub.install();
  model.subscribe('m');
  await settle();
  const pending: unknown[] = [];
  const handle = hub.handle.bind(hub);
  hub.handle = (msg) => {
    if (msg.method === 'doc.get') pending.push(msg.rid);
    else handle(msg);
  };
  for (const version of [2, 3]) hub.event('m', 'doc', '', { name: 'layout', version });
  expect(model.syncedVersion('m')).toBeUndefined();
  const cancelled = new AbortController();
  const discarded = model.whenSynchronized('m', cancelled.signal);
  const ready = model.whenSynchronized('m', new AbortController().signal);
  const placement = model.whenLayoutLoaded('m').then((read) => read()?.workspaces[0].name);
  cancelled.abort();
  expect(await discarded).toBe(false);
  for (const i of [1, 0]) hub.push({ t: 'res', rid: pending[i], result: { version: i + 2, value: doc(i ? 'second' : 'first') } });
  await settle();
  expect(await ready).toBe(true);
  expect(await placement).toBe('second');
  expect(model.syncedVersion('m')).toBe(3);
  expect(model.layout('m')?.workspaces[0].name).toBe('second');
  hub.push({ t: 'snapshot', m: 'm', terminals: [FakeHub.term('p1')] });
  const refreshed = model.whenLayoutLoaded('m').then((read) => read()?.workspaces[0].name);
  expect(model.layout('m')?.workspaces[0].name).toBe('second');
  await settle();
  hub.push({ t: 'res', rid: pending.at(-1), result: { version: 4, value: doc('latest') } });
  expect(await refreshed).toBe('latest');
});

it('reloads layout on hub doc events that omit msg.terminal (matching real hub wire format)', async () => {
  const hub = new FakeHub();
  const doc = (name: string) => L.sharedLayout(layoutOf(workspaceOf([tab('p1')], { id: 'w1w1w1w1', name })));
  hub.machine('m', [FakeHub.term('p1')], doc('initial'));
  const model = hub.install();
  model.subscribe('m');
  await settle();
  expect(model.layout('m')?.workspaces[0].name).toBe('initial');

  // Update the server layout out-of-band (another client) and push a real hub doc event without `terminal`.
  const fm = hub.machines.get('m')!;
  fm.version = 2;
  fm.layout = doc('from-other-client');
  hub.push({ t: 'event', m: 'm', type: 'doc', data: { name: 'layout', version: 2 } });
  await settle();
  expect(model.layout('m')?.workspaces[0].name).toBe('from-other-client');
  expect(model.syncedVersion('m')).toBe(2);
});
