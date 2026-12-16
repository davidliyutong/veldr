// `<slug> open` in a machine's terminal, as the hub serves it: the node's
// term.open streams (probe, open) answered from what the clients of
// /api/v1/term do, and the PATH the terminals the hub starts get.
import { afterEach, expect, test } from 'bun:test';
import { Reader } from '../../../../backend/shared/lib/streamio.ts';
import { ENV_BIN, PATH_SCRIPT, SH_BIN } from '../../../../backend/shared/proto/hc/index.ts';
import { Op, OpenCode, readLine, type Header, type Reply } from '../../../../backend/shared/proto/agentproto/index.ts';
import { closeStream } from '../../../../backend/kernel/machines/transport/session.ts';
import { Opens, OPEN_BURST } from '../open.ts';
import { rig, type Msg, type Rig, type TestClient } from '../../tests/fixtures/testing.ts';

let r: Rig | undefined;
afterEach(async () => {
  await r?.stop();
  r = undefined;
});

/** One term.open stream of machine x's node: the hub's reply. */
async function ask(rr: Rig, action: string, params: unknown): Promise<Reply> {
  const conn = await rr.agent().open({ op: Op.TermOpen, action, params } as Header);
  const reply = await readLine<Reply>(new Reader(conn.stream));
  closeStream(conn.stream);
  return reply;
}

const req = (terminal = 't1', files: unknown[] = [{ path: '/srv/app/main.ts', line: 3 }]) => ({ terminal, files });

/** A client following x with t1 attached to type, which shows files when
 * opens; the stream's id. */
async function typist(c: TestClient, opens = true): Promise<number> {
  if (opens) c.send({ t: 'opens' });
  await c.ready();
  c.send({ t: 'attach', rid: 1, m: 'x', terminal: 't1', cols: 80, rows: 24 });
  const a = await c.until('attached');
  return a.s as number;
}

let pingRid = 1000;
/** Messages of type open delivered to the client before a ping/pong fence. */
async function opensOf(c: TestClient): Promise<Msg[]> {
  const rid = ++pingRid;
  c.send({ t: 'ping', rid });
  const got: Msg[] = [];
  for (;;) {
    const m = await c.next();
    if (m.t === 'open') got.push(m);
    else if (m.t === 'pong' && m.rid === rid) return got;
  }
}

test('the window that typed into the terminal last shows the files', async () => {
  r = await rig();
  const a = await r.client();
  const b = await r.client();
  const sa = await typist(a);
  const sb = await typist(b);
  // Nobody typed yet: the probe names no one, and nothing opens.
  expect(await ask(r, 'probe', req())).toEqual({ ok: true, open: {} });
  expect(await ask(r, 'open', req())).toMatchObject({ ok: false, code: OpenCode.NoWindow });

  b.bin(sb, 0, 'open main.ts\r');
  await r.sim.core!.waitFor('open main.ts');
  const probe = await ask(r, 'probe', req());
  expect(probe.ok).toBe(true);
  expect(probe.open?.typed_ms).toBeGreaterThanOrEqual(0);
  expect(await ask(r, 'open', req())).toEqual({ ok: true });
  expect(await opensOf(b)).toEqual([{ t: 'open', m: 'x', terminal: 't1', files: [{ path: '/srv/app/main.ts', line: 3 }] }]);
  expect(await opensOf(a)).toEqual([]);
  expect(r.tc.audit.records()).toContainEqual(expect.objectContaining({ event: 'term.open', machine: 'x', terminal: 't1', files: 1 }));

  // Then a types: its window shows the next.
  a.bin(sa, 0, 'x');
  await r.sim.core!.waitFor('0:x');
  expect(await ask(r, 'open', req('t1', [{ path: '/srv', dir: true }]))).toEqual({ ok: true });
  expect((await opensOf(a)).map((m) => m.files)).toEqual([[{ path: '/srv', dir: true }]]);
  expect(await opensOf(b)).toEqual([]);
  // Another terminal no one typed into opens nothing.
  expect(await ask(r, 'open', req('t2'))).toMatchObject({ ok: false, code: OpenCode.NoWindow });
});

test("only the typist's user's windows stand in for a window that does not show files", async () => {
  r = await rig();
  // alice types in a window that does not show files (a phone, a detached
  // tab); bob's window shows the terminal and shows files.
  const phone = await r.client('alice');
  const bob = await r.client('bob');
  const sp = await typist(phone, false);
  await typist(bob);
  phone.bin(sp, 0, 'y');
  await r.sim.core!.waitFor('0:y');
  expect(await ask(r, 'probe', req())).toEqual({ ok: true, open: {} });
  expect(await ask(r, 'open', req())).toMatchObject({ ok: false, code: OpenCode.NoWindow });
  expect(await opensOf(bob)).toEqual([]);

  // alice's desktop, which follows the machine, shows them.
  const desk = await r.client('alice');
  desk.send({ t: 'opens' });
  await desk.ready();
  expect(await ask(r, 'open', req())).toEqual({ ok: true });
  expect((await opensOf(desk)).length).toBe(1);
  expect(await opensOf(bob)).toEqual([]);
});

test('requests of the wrong form are refused, and a machine opens at a bounded rate', () => {
  let typed: number | undefined = 100;
  const opened: unknown[] = [];
  const client = { open: (m: string, t: string, files: unknown) => void opened.push([m, t, files]) };
  let now = 1000;
  const o = new Opens({ opener: () => (typed === undefined ? undefined : ({ client, typed } as never)) }, () => now);
  const h = (action: string, params: unknown): Header => ({ op: Op.TermOpen, action, params });
  for (const bad of [
    h('show', req()),
    h('open', { terminal: 'box/t1', files: [{ path: '/a' }] }),
    h('open', { terminal: 't1', files: [] }),
    h('open', { terminal: 't1', files: [{ path: 'relative' }] }),
    h('open', { terminal: 't1', files: [{ path: '/a/../b' }] }),
    h('open', { terminal: 't1', files: [{ path: '/a\nb' }] }),
    h('open', { terminal: 't1', files: [{ path: '/a', col: 2 }] }),
    h('open', { terminal: 't1', files: [{ path: '/a', dir: true, line: 1 }] }),
    h('open', { terminal: 't1', files: Array.from({ length: 17 }, () => ({ path: '/a' })) }),
    h('open', { ...req(), extra: 1 }),
  ])
    expect(o.answer('x', bad)).toMatchObject({ ok: false, code: OpenCode.BadRequest });
  expect(opened).toEqual([]);

  expect(o.answer('x', h('probe', req()))).toEqual({ ok: true, open: { typed_ms: 900 } });
  for (let i = 0; i < OPEN_BURST; i++) expect(o.answer('x', h('open', req()))).toEqual({ ok: true });
  expect(o.answer('x', h('open', req()))).toMatchObject({ ok: false, code: OpenCode.Busy });
  // Another machine has a rate of its own; probes are not counted.
  expect(o.answer('y', h('open', req()))).toEqual({ ok: true });
  expect(o.answer('x', h('probe', req())).ok).toBe(true);
  now += 1000;
  expect(o.answer('x', h('open', req()))).toEqual({ ok: true });
  expect(opened).toHaveLength(OPEN_BURST + 2);
  expect(opened[0]).toEqual(['x', 't1', [{ path: '/srv/app/main.ts', line: 3 }]]);
  typed = undefined;
  now += 1000;
  expect(o.answer('x', h('open', req()))).toMatchObject({ ok: false, code: OpenCode.NoWindow });
});

test('the terminals the hub starts find the product’s command first in PATH', async () => {
  const dir = '/home/u/.veldr/bin';
  r = await rig({ info: { shell: ['/bin/zsh', '-l'], cli_dir: dir } });
  const core = r.sim.core!;
  const c = await r.client();
  await c.ready();
  const last = () => core.calls.filter((x) => x.method === 'terminal.run').at(-1)!.params as Record<string, unknown>;
  const env = [ENV_BIN, '-u', 'HC_SESSION', '-u', 'HC_SOCKET'];
  const res = await c.call(1, 'terminal.run', { argv: ['vim', 'a b'] });
  expect(last().argv).toEqual([...env, SH_BIN, '-c', PATH_SCRIPT, 'sh', dir, 'vim', 'a b']);
  // Clients see the program, not the shell that set PATH for it.
  expect((res.result as Record<string, unknown>).argv).toEqual([...env, 'vim', 'a b']);
  await c.call(2, 'terminal.run', {});
  expect(last().argv).toEqual([...env, SH_BIN, '-c', PATH_SCRIPT, 'sh', dir, '/bin/zsh', '-l']);
});

test('a terminal with vault presets runs its program through the PATH shell after the trampoline', async () => {
  const dir = '/home/u/.veldr/bin';
  r = await rig({
    info: { shell: ['/bin/zsh', '-l'], cli_dir: dir },
    options: { workspaceEnv: async () => ({ env: { TOKEN: 'v' }, names: ['TOKEN'], presets: ['p'] }) },
  });
  const c = await r.client();
  await c.ready();
  const path = [SH_BIN, '-c', PATH_SCRIPT, 'sh', dir];
  const res = await c.call(1, 'terminal.run', { workspace: 'w', argv: ['claude', '--resume'] });
  expect(r.sim.stagedEnvs[0]).toMatchObject({ env: { TOKEN: 'v' }, argv: [...path, 'claude', '--resume'] });
  expect((res.result as Record<string, unknown>).argv).toEqual(['claude', '--resume']);
  await c.call(2, 'terminal.run', { workspace: 'w', line: 'make' });
  expect(r.sim.stagedEnvs[1]).toMatchObject({ argv: [...path, 'sh', '-c', 'make'] });
  expect('line' in r.sim.stagedEnvs[1]).toBe(false);
  await c.call(3, 'terminal.run', { workspace: 'w' });
  expect(r.sim.stagedEnvs[2]).toMatchObject({ argv: [...path, '/bin/zsh', '-l'] });
});
