// What a client of /api/v1/term may do is its user's level on the machine
// each message names, not one level of the channel fixed when it opened, and
// a change of the grants applies to channels already open
// (docs/features/22-terminal-protocol.md, 08-web-access-and-security.md).
import { afterEach, describe, expect, test } from 'bun:test';
import { FrameKind } from './messages.ts';
import { errKind, rig, type Rig, type RigOptions, type TestClient } from './testing.ts';

const rigs: Rig[] = [];
const start = async (o: RigOptions) => {
  const r = await rig(o);
  rigs.push(r);
  return r;
};
afterEach(async () => {
  for (const r of rigs.splice(0)) await r.stop();
});

/** The next backend message of machine m. */
async function backendOf(c: TestClient, m: string): Promise<Record<string, unknown>> {
  for (;;) {
    const msg = await c.until('backend');
    if (msg.m === m) return msg;
  }
}

/** Attaches to t1 of machine m, asking to type, and returns the reply. */
async function attach(c: TestClient, rid: number, m: string): Promise<Record<string, unknown>> {
  c.send({ t: 'attach', rid, m, terminal: 't1', cols: 80, rows: 24 });
  for (;;) {
    const msg = await c.next();
    if ((msg.t === 'attached' || msg.t === 'res') && msg.rid === rid) return msg;
  }
}

describe('per machine', () => {
  // A grant on one machine opens the channel (a discovery read) and that
  // machine only: another machine's terminals, list and screens are
  // forbidden, and nothing of its terminal core is asked or started; on the
  // machine of the grant the client operates.
  test('operate on one machine, nothing on the other', async () => {
    const r = await start({ machines: ['x', 'y'], grants: [{ subject: 'alice', tag: 'machine:x', level: 'operate' }] });
    const c = await r.client('alice');
    await c.ready('x');
    c.send({ t: 'sub', m: 'y' });
    expect(await backendOf(c, 'y')).toMatchObject({ state: 'error', code: 'forbidden' });
    expect(errKind(await c.call(1, 'terminal.list', undefined, 'y'))).toBe('forbidden');
    expect(errKind(await c.call(2, 'terminal.read', { terminal: 't1' }, 'y'))).toBe('forbidden');
    expect(errKind(await attach(c, 3, 'y'))).toBe('forbidden');
    const y = r.sims.get('y')!;
    expect([y.actions, y.core!.calls]).toEqual([[], []]);
    expect(r.tc.audit.records()).toEqual(
      expect.arrayContaining([expect.objectContaining({ event: 'denied.term', user: 'alice', machine: 'y', reason: 'forbidden' })]),
    );

    expect((await c.call(4, 'terminal.run', { argv: ['sh'] }, 'x')).result).toBeTruthy();
    const at = await attach(c, 5, 'x');
    expect(at.observe).toBe(false);
    c.bin(at.s as number, FrameKind.Data, 'on x\r');
    await r.sim.core!.waitFor('on x\r');
  });

  // View on one machine and operate on another, over one channel: each
  // machine gets what its grant allows.
  test('view on one machine, operate on the other', async () => {
    const r = await start({
      machines: ['x', 'y'],
      grants: [
        { subject: 'alice', tag: 'machine:x', level: 'view' },
        { subject: 'alice', tag: 'machine:y', level: 'operate' },
      ],
    });
    const [x, y] = [r.sims.get('x')!.core!, r.sims.get('y')!.core!];
    const c = await r.client('alice');
    await c.ready('x');
    await c.ready('y');
    expect(errKind(await c.call(1, 'terminal.run', { argv: ['sh'] }, 'x'))).toBe('forbidden');
    expect((await c.call(2, 'terminal.run', { argv: ['sh'] }, 'y')).result).toBeTruthy();
    // A viewer's read of x has no history lines; y's keeps them.
    expect((await c.call(3, 'terminal.read', { terminal: 't1', lines: 9 }, 'x')).result).toBeTruthy();
    expect((await c.call(4, 'terminal.read', { terminal: 't1', lines: 9 }, 'y')).result).toBeTruthy();
    expect([x.seen('"lines"'), y.seen('"lines":9')]).toEqual([false, true]);

    const ax = await attach(c, 5, 'x');
    const ay = await attach(c, 6, 'y');
    expect([ax.observe, ay.observe]).toEqual([true, false]);
    c.bin(ax.s as number, FrameKind.Data, 'into x\r');
    c.bin(ay.s as number, FrameKind.Data, 'into y\r');
    await y.waitFor('into y\r');
    // x's core has had everything sent before this answer.
    expect((await c.call(7, 'terminal.get', { terminal: 't1' }, 'x')).result).toBeTruthy();
    expect(x.seen('into x')).toBe(false);
  });
});

describe('a change of the grants', () => {
  // operate -> view -> none on a live channel: the stream that typed ends
  // and the client is sent the machine's terminals again (it attaches anew,
  // as an observer); its input and writing calls are refused from then on;
  // without view the machine is forbidden and nothing more of it arrives.
  test('applies to the open channel', async () => {
    const r = await start({
      grants: [
        { subject: 'alice', tag: 'machine:x', level: 'operate' },
        { subject: 'bob', tag: '*', level: 'view' },
      ],
    });
    const core = r.sim.core!;
    const c = await r.client('alice');
    await c.ready();
    const at = await attach(c, 1, 'x');
    expect(at.observe).toBe(false);
    c.bin(at.s as number, FrameKind.Data, 'before\r');
    await core.waitFor('before\r');

    r.tc.access.setGrant({ subject: 'alice', tag: 'machine:x', level: 'view' });
    expect(await c.until('closed')).toMatchObject({ s: at.s, reason: 'disconnected' });
    expect(await c.until('snapshot')).toMatchObject({ m: 'x' });
    c.bin(at.s as number, FrameKind.Data, 'after\r');
    expect(errKind(await c.call(2, 'terminal.run', { argv: ['sh'] }))).toBe('forbidden');
    const again = await attach(c, 3, 'x');
    expect(again.observe).toBe(true);
    c.bin(again.s as number, FrameKind.Data, 'after\r');
    const n = core.calls.length;
    expect((await c.call(4, 'terminal.read', { terminal: 't1', lines: 9 })).result).toBeTruthy();
    expect([core.gotSince(n, 'lines'), core.seen('after')]).toEqual([false, false]);
    expect(r.tc.audit.records()).toEqual(
      expect.arrayContaining([expect.objectContaining({ event: 'term.access', user: 'alice', machine: 'x', level: 'view' })]),
    );

    r.tc.access.deleteGrant('alice', 'machine:x');
    expect(await c.until('closed')).toMatchObject({ s: again.s, reason: 'disconnected' });
    expect(await backendOf(c, 'x')).toMatchObject({ state: 'error', code: 'forbidden' });
    expect(errKind(await c.call(5, 'terminal.list'))).toBe('forbidden');
    // The core's next event reaches a client that may view x, not alice's.
    const bob = await r.client('bob');
    await bob.ready();
    core.event('title', 't1', { title: 'later' });
    expect(await bob.until('event')).toMatchObject({ m: 'x', type: 'title' });
    c.send({ t: 'ping', rid: 6 });
    expect(await c.next()).toEqual({ t: 'pong', rid: 6 });

    // A grant again: the client is served x from its state and terminals.
    r.tc.access.setGrant({ subject: 'alice', tag: 'machine:x', level: 'operate' });
    expect(await backendOf(c, 'x')).toMatchObject({ state: 'ready' });
    expect(await c.until('snapshot')).toMatchObject({ m: 'x' });
    expect((await attach(c, 7, 'x')).observe).toBe(false);
  });

  // view -> operate: a stream that observes only because the client could
  // not operate ends, and the client attaches anew to type.
  test('an upgrade ends the observers it forced', async () => {
    const r = await start({ grants: [{ subject: 'alice', tag: 'machine:x', level: 'view' }] });
    const c = await r.client('alice');
    await c.ready();
    const asked = await attach(c, 1, 'x');
    expect(asked.observe).toBe(true);
    c.send({ t: 'attach', rid: 2, m: 'x', terminal: 't1', cols: 80, rows: 24, observe: true });
    const watching = await c.until('attached');
    r.tc.access.setGrant({ subject: 'alice', tag: 'machine:x', level: 'operate' });
    expect(await c.until('closed')).toMatchObject({ s: asked.s, reason: 'disconnected' });
    expect(await c.until('snapshot')).toMatchObject({ m: 'x' });
    // The observer it asked for stays.
    c.send({ t: 'ping', rid: 3 });
    for (let m = await c.next(); m.t !== 'pong'; m = await c.next()) expect(m).not.toMatchObject({ t: 'closed', s: watching.s });
    expect((await attach(c, 4, 'x')).observe).toBe(false);
  });

  // Disabling the user ends what it follows at once.
  test('a disabled user', async () => {
    const r = await start({ grants: [{ subject: '*', tag: '*', level: 'operate' }] });
    r.tc.access.createUser({ id: 'alice' });
    const c = await r.client('alice');
    await c.ready();
    const at = await attach(c, 1, 'x');
    r.tc.access.updateUser('alice', { disabled: true });
    expect(await c.until('closed')).toMatchObject({ s: at.s, reason: 'disconnected' });
    expect(await backendOf(c, 'x')).toMatchObject({ state: 'error', code: 'forbidden' });
    c.bin(at.s as number, FrameKind.Data, 'still\r');
    expect(errKind(await c.call(2, 'terminal.get', { terminal: 't1' }))).toBe('forbidden');
    expect(r.sim.core!.seen('still')).toBe(false);
  });
});
