// The product's command on a machine: its link in <data dir>/bin, and
// open.sock, on which `<slug> open` asks the hubs to show files.
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { extendedDescribe } from '#shared/testdata/extended.ts';
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bucket } from '#shared/lib/bucket.ts';
import { discard } from '#shared/lib/log.ts';
import { Reader } from '#shared/lib/streamio.ts';
import {
  OPEN_SOCK,
  Op,
  OpenCode,
  readLine,
  writeLine,
  type Header,
  type OpenResponse,
  type Reply,
} from '#shared/proto/agentproto/index.ts';
import type { Session } from '#kernel/machines/transport/session.ts';
import { Agent } from './agent.ts';
import { platformName } from './links.ts';
import { CLI_NAME, CLI_SCRIPT, linkCLI, relayOpen, serveOpen } from './open.ts';
import { rig, tempHome, until, type Rig } from './testing.ts';

let r: Rig | undefined;
afterEach(async () => {
  await r?.close();
  r = undefined;
});

/** Answers the term.open streams a hub gets with answer(header). */
function hub(s: Session, answer: (h: Header) => Reply) {
  const seen: Header[] = [];
  void (async () => {
    for (;;) {
      const st = await s.accept().catch(() => null);
      if (!st) return;
      void (async () => {
        const h = await readLine<Header>(new Reader(st));
        seen.push(h);
        await writeLine(st, h.op === Op.TermOpen ? answer(h) : { ok: false, error: 'unsupported op' });
        st.end();
      })().catch(() => {});
    }
  })();
  return seen;
}

/** One request on open.sock: its answer. */
async function ask(sock: string, req: unknown): Promise<OpenResponse> {
  const c = connect(sock);
  try {
    await new Promise((res, rej) => c.once('connect', res).once('error', rej));
    await writeLine(c, req);
    return await readLine<OpenResponse>(new Reader(c));
  } finally {
    c.destroy();
  }
}

const req = { terminal: 't1', files: [{ path: '/srv/a.ts', line: 2 }] };
const sockOf = (rr: Rig) => join(rr.dirs.run, OPEN_SOCK);

describe('open.sock', () => {
  test('relays a request to the one hub, which decides; refuses what is not a request', async () => {
    r = await rig();
    const seen = hub(r.session, () => ({ ok: true }));
    await until(() => existsSync(sockOf(r!)), 'open.sock');
    expect(statSync(sockOf(r)).mode & 0o777).toBe(0o600);
    expect(await ask(sockOf(r), req)).toEqual({ ok: true });
    // One hub: no probe, the open goes to it as the command asked.
    expect(seen).toEqual([{ op: Op.TermOpen, action: 'open', params: req }]);
    for (const bad of ['nonsense', { terminal: 't1', files: [{ path: 'rel' }] }, { ...req, cwd: '/' }])
      expect(await ask(sockOf(r), bad)).toMatchObject({ ok: false, code: OpenCode.BadRequest });
    expect(seen).toHaveLength(1);
  });

  test("with several hubs the one whose client typed last opens; then the next; the hubs' refusals pass on", async () => {
    r = await rig();
    const second = r.connect('hub-2');
    let first: Reply = { ok: true, open: { typed_ms: 5000 } };
    let other: Reply = { ok: true, open: { typed_ms: 10 } };
    const openFirst: Reply = { ok: true };
    let openOther: Reply = { ok: true };
    const seen1 = hub(r.session, (h) => (h.action === 'probe' ? first : openFirst));
    const seen2 = hub(second, (h) => (h.action === 'probe' ? other : openOther));
    await until(() => existsSync(sockOf(r!)), 'open.sock');
    await until(() => r!.agent.liveSessions().length === 2, 'two hubs');
    expect(await ask(sockOf(r), req)).toEqual({ ok: true });
    expect(seen1.map((h) => h.action)).toEqual(['probe']);
    expect(seen2.map((h) => h.action)).toEqual(['probe', 'open']);
    // The freshest has no window by now: the next one opens.
    openOther = { ok: false, code: OpenCode.NoWindow };
    expect(await ask(sockOf(r), req)).toEqual({ ok: true });
    expect(seen1.map((h) => h.action)).toEqual(['probe', 'probe', 'open']);
    // A hub whose client never typed is not asked to open.
    first = { ok: true, open: {} };
    other = { ok: true, open: {} };
    expect(await ask(sockOf(r), req)).toMatchObject({ ok: false, code: OpenCode.NoWindow });
    expect(seen1.filter((h) => h.action === 'open')).toHaveLength(1);
    // A refusal other than no window ends the tries.
    other = { ok: true, open: { typed_ms: 1 } };
    first = { ok: true, open: { typed_ms: 2 } };
    openOther = { ok: false, code: OpenCode.Busy, error: 'too many requests' };
    expect(await ask(sockOf(r), req)).toEqual({ ok: false, code: OpenCode.Busy, error: 'too many requests' });
    expect(seen1.filter((h) => h.action === 'open')).toHaveLength(1);
  });

  test('a connection whose peer is another user is refused', async () => {
    r = await rig({ peerCred: () => ({ pid: process.pid, uid: (process.getuid?.() ?? 0) + 1 }) });
    hub(r.session, () => ({ ok: true }));
    await until(() => existsSync(sockOf(r!)), 'open.sock');
    await expect(ask(sockOf(r), req)).rejects.toThrow();
  });

  test('without a hub, with a hub of an earlier release, and over the rate', async () => {
    const ac = new AbortController();
    expect(await relayOpen([], req, ac.signal)).toMatchObject({ ok: false, code: OpenCode.NoHub });
    r = await rig();
    hub(r.session, () => ({ ok: false, error: 'unsupported op' }));
    expect(await relayOpen(r.agent.liveSessions(), req, ac.signal)).toMatchObject({ ok: false, code: OpenCode.Unsupported });

    const h = tempHome();
    const dirs = { home: h.home, base: join(h.home, '.x'), host: join(h.home, '.x', 'h'), run: join(h.home, 'run') };
    mkdirSync(dirs.run, { mode: 0o700 });
    const served = serveOpen(
      { dirs, logger: discard, liveSessions: () => [], signal: ac.signal },
      { signal: ac.signal, everyMs: 50, rate: new Bucket(2, 1000, () => 0) },
    );
    try {
      const sock = join(dirs.run, OPEN_SOCK);
      await until(() => existsSync(sock), 'open.sock');
      expect(await ask(sock, req)).toMatchObject({ code: OpenCode.NoHub });
      expect(await ask(sock, req)).toMatchObject({ code: OpenCode.NoHub });
      expect(await ask(sock, req)).toMatchObject({ ok: false, code: OpenCode.Busy });
      // A malformed request is not counted.
      expect(await ask(sock, { terminal: '' })).toMatchObject({ code: OpenCode.BadRequest });
    } finally {
      ac.abort();
      await served;
      h.remove();
    }
  });
});

extendedDescribe("the command's link", () => {
  const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'clilink-')));
  /** A program at dir/name that says its name and arguments. */
  const programAt = (dir: string, name: string) => {
    const p = join(dir, name);
    writeFileSync(p, `#!/bin/sh\necho ${name} "$@"\n`, { mode: 0o700 });
    return p;
  };
  const uname = (flag: string) => execFileSync('uname', [flag], { encoding: 'utf8' }).trim();

  test('the command runs the link of this host, which a newer executable replaces', async () => {
    const t = tmp();
    try {
      const dir = join(t, 'bin');
      await Promise.all([linkCLI(dir, programAt(t, 'old')), linkCLI(dir, programAt(t, 'old'))]);
      const newer = programAt(t, 'new');
      await linkCLI(dir, newer);
      expect(readlinkSync(join(dir, platformName(CLI_NAME, uname('-s'), uname('-m'))))).toBe(newer);
      expect(execFileSync(join(dir, CLI_NAME), ['open', 'a b'], { encoding: 'utf8' })).toBe('new open a b\n');
      expect(await Bun.file(join(dir, CLI_NAME)).text()).toBe(CLI_SCRIPT);
      expect(statSync(join(dir, CLI_NAME)).mode & 0o777).toBe(0o700);
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });

  test('the agent links it when it starts, and its hello names the directory', async () => {
    const t = tmp();
    const dirs = { home: t, base: join(t, '.x'), host: join(t, '.x', 'hosts', 'h'), run: join(t, 'run') };
    const agent = new Agent({ instance: '', dirs, logger: discard, features: [], socketWatchMs: 50, mcpExe: programAt(t, 'agent') });
    try {
      await until(() => existsSync(join(dirs.base, 'bin', CLI_NAME)), 'the command');
      await until(() => existsSync(join(dirs.base, 'bin', platformName(CLI_NAME, uname('-s'), uname('-m')))), 'its link');
      expect(execFileSync(join(dirs.base, 'bin', CLI_NAME), ['x'], { encoding: 'utf8' })).toBe('agent x\n');
      expect(agent.info().cli_dir).toBe(join(dirs.base, 'bin'));
    } finally {
      await agent.close();
      rmSync(t, { recursive: true, force: true });
    }
    // A run from the sources links nothing and names no directory.
    const h = tempHome();
    const plain = new Agent({
      instance: '',
      dirs: { home: h.home, base: join(h.home, '.x'), host: join(h.home, '.x', 'h'), run: join(h.home, 'run') },
      logger: discard,
      features: [],
      socketWatchMs: 50,
    });
    try {
      expect(plain.info().cli_dir).toBeUndefined();
    } finally {
      await plain.close();
      h.remove();
    }
  });
});
