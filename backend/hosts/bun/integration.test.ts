import { followMachinePackages } from '#kernel/machines/package-sync.ts';
import { readPackage } from '#shared/plugins/archive.ts';
import { shippedArchive } from './distributions.ts';
import { agentsPlugin } from '../../../plugins/agents/hub/index.ts';
import { terminalEnv } from '../../../plugins/terminals/tests/fixtures/testing.ts';
// From a client of /api/v1/term to programs in a real terminal core, through
// the local machine's node of the machine build (AGENT_TEST_BIN, else built
// here with backend/scripts/build.ts): herdr-core (HC_TEST_BIN), which the
// hub installs on the machine, or with IT_CORE=internal the node's own core,
// whose veldr-holder the build carries from dist/native. The hub starts the
// terminal core and the client runs shells in it. Everything runs in a
// temporary home under the integration-test instance `it` (session
// `<slug>-it-<host id>`), whose node and terminal core are stopped at the
// end; skipped outside `make it` (requires HC_TEST_BIN, or IT_CORE=internal
// with dist/native).
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';
import { once } from 'node:events';
import { browserProtocol } from '../../../plugins/browser/protocol.ts';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { ChunkWriter, readLine, type Reply, CHAT_HOST_NAME, HIDDEN_CHAT_HOST, HIDDEN_LABEL, Op } from '#shared/proto/agentproto/index.ts';
import { dataDir, env as brandEnv } from '#shared/lib/brand.ts';
import { discard } from '#shared/lib/log.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { call, open } from '#kernel/agent.ts';
import { dialNode, localPlatform } from '#kernel/machines/transport/local.ts';
import { bareName, machineKey, type MachineBuild } from '#kernel/machines/transport/builds.ts';
import { localSpec, running, testHub, testMachines, waitFor, type TestHub } from '#kernel/testing.ts';
import type { Machines } from '#kernel/machines/manager.ts';
import { historyProtocol } from '../../../plugins/terminals/protocol.ts';
import { loadCache } from '../../../plugins/usage/machine/cache.ts';
import { usageProtocol } from '../../../plugins/usage/protocol.ts';
import { terminalsPlugin, type TerminalsPlugin } from '../../../plugins/terminals/hub/index.ts';
import { ensure, hcStatus } from '../../../plugins/terminals/hub/lifecycle.ts';
import { FrameKind } from '../../../packages/hub-contract/src/terminal.ts';
import { errKind, TestClient } from '../../../plugins/terminals/tests/fixtures/testing.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { generateHpkeKeyPair } from '#shared/push/index.ts';
import { Access } from '#kernel/access/index.ts';
import { PairedDevices } from '#kernel/devices/index.ts';
import { phoneNotifications } from '#hosts/common/compose.ts';

const HC = process.env.HC_TEST_BIN || '';
// Which core the machine runs: herdr-core (uploaded by the hub), or the
// node's own (IT_CORE=internal: the build carries dist/native's veldr-holder).
const CORE = process.env.IT_CORE === 'internal' ? 'internal' : 'herdr-core';
const NATIVE = join(REPO_ROOT, 'dist', 'native');
const INSTANCE = 'it';
const M = 'local';
const RUN = CORE === 'herdr-core' ? Boolean(HC) : existsSync(join(NATIVE, 'SHA256SUMS'));

describe.skipIf(!RUN)(`a real terminal core (${CORE})`, () => {
  let home = '';
  let agentBin = '';
  const saved: Record<string, string | undefined> = {};
  let tc: TestHub;
  const idleMs = 600;
  let feature: TerminalsPlugin;
  let machines: Machines;
  let stop: () => Promise<void>;
  let packages: ReturnType<typeof followMachinePackages> | undefined;
  let workspaceEnvHook:
    ((ws: string) => Promise<{ env: Record<string, string>; names: string[]; presets: string[] } | undefined>) | undefined;
  const clients: TestClient[] = [];
  const client = async () => {
    const c = await TestClient.open(tc);
    clients.push(c);
    return c;
  };

  beforeAll(async () => {
    const base = existsSync(`/tmp/claude-${process.getuid?.()}`) ? `/tmp/claude-${process.getuid?.()}` : '/tmp';
    home = mkdtempSync(join(base, 'it-'));
    const { os, arch } = localPlatform();
    const key = machineKey({ os, arch });
    agentBin = process.env.AGENT_TEST_BIN ?? join(home, bareName(key));
    if (!process.env.AGENT_TEST_BIN)
      execFileSync(
        process.execPath,
        [
          join(REPO_ROOT, 'backend', 'scripts', 'build.ts'),
          '--out',
          agentBin,
          '--version',
          'it',
          ...(CORE === 'internal' ? ['--native', NATIVE] : []),
        ],
        { stdio: 'pipe' },
      );
    // The node and the terminal core it starts live in the temporary home.
    for (const [k, v] of Object.entries({
      HOME: home,
      // A kept terminal recovers into the default shell, not its original argv.
      SHELL: '/bin/sh',
      ENV: undefined,
      BASH_ENV: undefined,
      XDG_STATE_HOME: join(home, '.local/state'),
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_DATA_HOME: join(home, '.local/share'),
      XDG_RUNTIME_DIR: undefined,
      SSH_CONNECTION: undefined,
      CLAUDE_CONFIG_DIR: undefined,
      ...(CORE === 'herdr-core' && !process.env[brandEnv('NATIVE_ADDON')]
        ? { [brandEnv('NATIVE_ADDON')]: join(NATIVE, `native-${key}.node`) }
        : {}),
    })) {
      saved[k] = process.env[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    const exe = CORE === 'herdr-core' ? readFileSync(HC) : null;
    const hc = exe ? { gz: gzipSync(exe), digest: createHash('sha256').update(exe).digest('hex') } : null;
    // The executable as the hub's own: uploaded, checked by its digest.
    const bin = readFileSync(agentBin);
    const digest = createHash('sha256').update(bin).digest('hex');
    const builds = async (): Promise<MachineBuild> => ({
      key,
      digests: async () => ({ exe: digest, source: 'test' }),
      load: async () => ({ kind: 'gz', bytes: gzipSync(bin) }),
    });
    machines = testMachines([localSpec()], {
      dial: async (_spec, signal) => ({
        session: await dialNode({ instance: INSTANCE, builds, logger: discard, signal }),
        platform: `${os}/${arch}`,
      }),
    });
    feature = terminalsPlugin({
      timing: { idleMs },
      ...(hc ? { hc: async () => hc } : {}),
    });
    tc = testHub({
      catalog: [feature, agentsPlugin(), terminalEnv({ workspace: async (_m, ws) => workspaceEnvHook?.(ws) })],
      machines,
      settings: { 'terminal.sshEnv': true, 'plugins.agents.enabled': true },
    });
    // The source test hub selects only the machine services used below.
    packages = followMachinePackages(machines, INSTANCE, discard);
    packages.update(await Promise.all(['agents', 'browser', 'usage'].map(async (id) => readPackage(await shippedArchive(id)))));
    stop = running(tc.hub);
    await waitFor('the local machine', () => machines.get(M)!.ready, 30_000);
  }, 180_000);

  afterAll(async () => {
    for (const c of clients) if (!c.ended) c.close();
    try {
      await machines?.get(M)?.request({ op: Op.HC, action: 'stop' }, { timeoutMs: 30_000 });
    } catch {
      // stopped below
    }
    packages?.close();
    await stop?.();
    if (home) {
      try {
        execFileSync(agentBin, ['node', 'stop', '--instance', INSTANCE, '--terminal-core'], {
          env: { ...process.env, HOME: home },
          stdio: 'ignore',
          timeout: 30_000,
        });
      } catch {
        // nothing ran
      }
    }
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (home) rmSync(home, { recursive: true, force: true });
  }, 60_000);

  const run = async (c: TestClient, rid: number, params: object): Promise<string> => {
    const m = await c.call(rid, 'terminal.run', params, M);
    expect(m.error).toBeUndefined();
    return (m.result as { address: string }).address;
  };

  test('a loopback grant preserves response bytes sent after request EOF', async () => {
    const server = createServer({ allowHalfOpen: true }, (socket) => {
      const received: Buffer[] = [];
      socket.on('data', (chunk) => received.push(Buffer.from(chunk)));
      socket.once('end', () => socket.end(Buffer.concat(received)));
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const { conn } = await open(machines.get(M)!, browserProtocol, 'dial', { port });
      const body = Buffer.alloc(300000, 0x73);
      try {
        conn.stream.end(body);
        expect((await conn.reader.exactly(body.length)).equals(body)).toBe(true);
      } finally {
        conn.stream.destroy();
      }
    } finally {
      server.close();
    }
  }, 20000);

  test('a leased machine upload commits once and a ranged read verifies the opened prefix', async () => {
    const m = machines.get(M)!;
    const path = join(home, 'binary.dat');
    const bytes = Buffer.alloc((9 << 20) + 13);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 31 + 17) & 255;
    const { conn } = await m.open({
      op: Op.FsWrite,
      path,
      total_bytes: bytes.length,
      upload_id: '0123456789abcdef0123456789abcdef',
      early_reply: true,
      chunked: true,
    });
    try {
      const writer = new ChunkWriter(conn.stream);
      await writer.write(bytes);
      await writer.finish();
      expect(await readLine<Reply>(conn.reader)).toMatchObject({ ok: true, stat: { size: bytes.length } });
    } finally {
      conn.stream.end();
    }
    expect(readFileSync(path).equals(bytes)).toBe(true);
    const offset = 777;
    const { conn: read, reply } = await m.open({ op: Op.FsRead, path, offset, verify_prefix: true });
    try {
      expect(reply.prefix_sha256).toBe(createHash('sha256').update(bytes.subarray(0, offset)).digest('hex'));
      expect((await read.reader.exactly(bytes.length - offset)).equals(bytes.subarray(offset))).toBe(true);
    } finally {
      read.stream.end();
    }
    await expect(m.request({ op: Op.FsRead, path, max_size: 1 })).rejects.toMatchObject({ reply: { code: 'too_large' } });
  }, 30000);

  test('the compiled node serves terminal history and persists usage from a synchronized package', async () => {
    const m = machines.get(M)!;
    expect((await call(m, historyProtocol, 'list', {})).terminals).toEqual([]);
    const projects = join(home, '.claude', 'projects', '-work');
    mkdirSync(projects, { recursive: true });
    const path = join(projects, 'sample.jsonl');
    writeFileSync(
      path,
      JSON.stringify({
        type: 'assistant',
        timestamp: new Date().toISOString(),
        cwd: '/work',
        message: { role: 'assistant', id: 'msg_1', model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 20 } },
      }) + '\n',
    );
    const result = await call(m, usageProtocol, 'cost', { since: 0, providers: ['claude'] });
    expect(result.rows).toHaveLength(1);
    expect((await loadCache(join(home, dataDir(INSTANCE)))).files.has(path)).toBe(true);
  }, 30_000);

  // herdr-core's: the node's own core has nothing to upload.
  (CORE === 'herdr-core' ? test : test.skip)(
    'concurrent ensures share a single terminal core upload and start',
    async () => {
      const exe = readFileSync(HC);
      const artifact = { gz: gzipSync(exe), digest: createHash('sha256').update(exe).digest('hex') };
      const m = machines.get(M)!;
      let waiting = 0;
      const ready = Promise.withResolvers<void>();
      const hc = async () => {
        if (++waiting === 2) ready.resolve();
        await ready.promise;
        return artifact;
      };
      const signal = AbortSignal.timeout(30_000);
      const request = () =>
        ensure(
          m,
          { restart: false, stopped: () => false, id: M, signal, timeoutMs: 30_000 },
          {
            audit: tc.audit.audit,
            logger: discard,
            hc,
          },
        );
      expect(await Promise.all([request(), request()])).toEqual([{ code: '' }, { code: '' }]);
      const events = tc.audit.records().map((x) => x.event);
      expect(events.filter((x) => x === 'term.install')).toHaveLength(1);
      expect(events.filter((x) => x === 'term.start')).toHaveLength(1);
    },
    35_000,
  );

  // A phone reading the layouts follows the machine passively: with no
  // terminal core running, none is started for it (the node says none runs
  // after the hub was asked), and it is told so, with no terminals; a core a
  // client that uses the terminals brings up later reaches it.
  test('a passive subscription starts no terminal core', async () => {
    const m = machines.get(M)!;
    const coreRuns = async () => (await hcStatus(m, AbortSignal.timeout(30_000), 30_000)).running;
    // What an earlier test started is stopped.
    await m.request({ op: Op.HC, action: 'stop' }, { timeoutMs: 30_000 });
    expect(await coreRuns()).toBe(false);
    const reader = await client();
    reader.send({ t: 'sub', m: M, passive: true });
    let b = await reader.until('backend', 30_000);
    while (b.state !== 'error') b = await reader.until('backend', 30_000);
    expect(b.code).toBe('no_core');
    expect((await reader.until('snapshot', 10_000)).terminals).toEqual([]);
    expect(errKind(await reader.call(1, 'doc.get', { name: 'layout' }, M))).toBe('unavailable');
    await Bun.sleep(2_000);
    expect(await coreRuns()).toBe(false);
    expect(m.state().hc).toBeUndefined();
    // A client that uses the machine's terminals brings one up, and the
    // reader hears of it with the terminals.
    const user = await client();
    await user.ready(M);
    while ((await reader.until('backend', 30_000)).state !== 'ready');
    expect(Array.isArray((await reader.until('snapshot', 10_000)).terminals)).toBe(true);
    expect(await coreRuns()).toBe(true);
    reader.close();
    user.close();
  }, 60_000);

  test('a shell, typed into and read, watched, killed', async () => {
    const c = await client();
    await c.ready(M);
    const events = tc.audit.records().map((x) => x.event);
    // herdr-core is uploaded; the node's own core's veldr-holder comes with the build.
    if (CORE === 'herdr-core') expect(events).toContain('term.install');
    expect(machines.get(M)!.state().hc?.kind).toBe(CORE);
    expect(events).toContain('term.start');
    const addr = await run(c, 1, { argv: ['/bin/sh'], cwd: '/', size: { cols: 80, rows: 24 } });
    c.send({ t: 'attach', rid: 2, m: M, terminal: addr, cols: 100, rows: 30 });
    const sid = (await c.until('attached', 10_000)).s as number;
    c.bin(sid, FrameKind.Data, 'echo term-$((40+2)) $(stty size)\r');
    let out = '';
    while (!out.includes('term-42 30 100')) {
      const m = await c.until('bin', 10_000);
      out += m.data as string;
      c.credit(sid, Buffer.byteLength(m.data as string, 'latin1'));
    }
    // A second client finds the terminal in its snapshot and watches it.
    const c2 = await client();
    c2.send({ t: 'sub', m: M });
    const terms = (await c2.until('snapshot')).terminals as Record<string, unknown>[];
    expect(terms.find((t) => t.address === addr)).toMatchObject({ cols: 100 });
    c2.send({ t: 'attach', rid: 1, m: M, terminal: addr, cols: 100, rows: 30, observe: true });
    out = '';
    while (!out.includes('term-42 30 100')) {
      const m = await c2.until('bin', 10_000).catch((e) => {
        throw new Error(`${e.message}: ${JSON.stringify(out)}`);
      });
      if (m.kind === FrameKind.Data) out += m.data as string;
    }
    // Not c.call: the stream's end may come before the reply.
    c.send({ t: 'call', rid: 3, m: M, method: 'terminal.kill', params: { terminal: addr } });
    expect((await c.until('closed', 10_000)).reason).toBe('killed');
  }, 60_000);

  async function foregroundShell(addr: string, previous?: number): Promise<number> {
    const sh = feature.shells(M)!;
    const signal = AbortSignal.timeout(10_000);
    for (; !signal.aborted; await Bun.sleep(100)) {
      const s = await sh.shell(addr, signal).catch(() => undefined);
      if (s && s.pid > 1 && s.pid !== previous && s.idle) return s.pid;
    }
    throw new Error('the expected shell never reached the foreground');
  }

  // Typing into a real shell the way program windows do: the record says
  // it waits at its prompt, and the text typed as a viewer of its size runs.
  test('shells', async () => {
    const c = await client();
    await c.ready(M);
    const addr = await run(c, 1, { argv: ['/bin/sh'], cwd: '/' });
    await foregroundShell(addr);
    const sh = feature.shells(M)!;
    const conn = feature.existing(M)!.connection()!;
    const size = async () => {
      const r = await conn.call<{ cols: number; rows: number }>('terminal.get', { terminal: addr });
      return [r.cols, r.rows];
    };
    const before = await size();
    await sh.send(addr, 'echo typed-$((40+2))\r');
    for (const deadline = Date.now() + 10_000; ; await Bun.sleep(100)) {
      const r = await conn.call<{ text?: string }>('terminal.read', { terminal: addr });
      if (r.text?.includes('typed-42')) break;
      if (Date.now() > deadline) throw new Error(`screen ${r.text}`);
    }
    expect(await size()).toEqual(before);
    expect(before[0]).toBeGreaterThan(0);
  }, 60_000);

  // A terminal run as the agent runs the chat host (the reserved name and
  // the hidden label) is in no snapshot or list and reached by no address,
  // name or core-prefixed form, also as it starts; one that carries the
  // label without the name stays the clients'.
  test('hidden terminals', async () => {
    const c = await client();
    await c.ready(M);
    await c.until('snapshot');
    const b = feature.existing(M)!;
    const conn = b.connection()!;
    const core = b.coreInfo();
    expect(core.id && core.name).toBeTruthy();
    const runCore = async (name: string, labels: Record<string, string>) =>
      (
        await conn.call<{ address: string }>('terminal.run', {
          argv: ['/bin/sh'],
          cwd: '/',
          labels,
          size: { cols: 80, rows: 24 },
          no_parent: true,
          ...(name ? { name } : {}),
        })
      ).address;
    const hiddenLabels = { [HIDDEN_LABEL]: HIDDEN_CHAT_HOST };
    const mine = await run(c, 1, { argv: ['/bin/sh'], cwd: '/' });
    const labeled = await runCore('', hiddenLabels);
    let hidden = await runCore(CHAT_HOST_NAME, hiddenLabels);
    await waitFor('the backend has it hidden', () => b.isHidden(hidden), 10_000);
    const c2 = await client();
    c2.send({ t: 'sub', m: M });
    const snap = ((await c2.until('snapshot')).terminals as { address: string }[]).map((t) => t.address);
    expect([snap.includes(hidden), snap.includes(mine), snap.includes(labeled)]).toEqual([false, true, true]);
    const list = (
      ((await c.call(2, 'terminal.list', { all: true }, M)).result as { terminals: { address: string }[] }).terminals ?? []
    ).map((t) => t.address);
    expect([list.includes(hidden), list.includes(labeled)]).toEqual([false, true]);

    let rid = 10;
    const targets = [
      hidden,
      CHAT_HOST_NAME,
      `${core.id}/${hidden}`,
      `${core.name}/${hidden}`,
      `${core.id}/${CHAT_HOST_NAME}`,
      `${core.name}/${CHAT_HOST_NAME}`,
    ];
    for (const target of targets) {
      expect([target, errKind(await c.call(++rid, 'terminal.read', { terminal: target }, M))]).toEqual([target, 'not_found']);
      for (const observe of [false, true]) {
        c.send({ t: 'attach', rid: ++rid, m: M, terminal: target, cols: 80, rows: 24, observe });
        expect([target, errKind(await c.until('res'))]).toEqual([target, 'not_found']);
      }
    }
    const sh = feature.shells(M)!;
    for (const target of [hidden, CHAT_HOST_NAME, `${core.name}/${hidden}`]) {
      await expect(sh.shell(target)).rejects.toThrow('not_found');
      await expect(sh.send(target, 'echo typed\r')).rejects.toThrow();
    }
    expect(sh.all()).not.toContain(hidden);
    // As it happens: a client attaches as soon as the terminal exists.
    for (let i = 0; i < 5; i++) {
      await conn.call('terminal.kill', { terminal: hidden }).catch(() => {});
      for (const deadline = Date.now() + 10_000; ; await Bun.sleep(20)) {
        const rec = await conn.call<{ state?: string }>('terminal.get', { terminal: hidden }).catch(() => null);
        if (rec?.state !== 'live') break;
        if (Date.now() > deadline) throw new Error('the hidden terminal did not end');
      }
      hidden = await runCore(CHAT_HOST_NAME, hiddenLabels);
      c.send({ t: 'attach', rid: ++rid, m: M, terminal: hidden, cols: 80, rows: 24 });
      expect(await c.until('res', 10_000)).toMatchObject({ rid, error: { kind: 'not_found' } });
    }
    // Another machine's terminal is refused; the clients' own terminals
    // stay theirs.
    expect(errKind(await c.call(++rid, 'terminal.read', { terminal: `far/${mine}` }, M))).toBe('not_found');
    expect((await c.call(++rid, 'terminal.read', { terminal: `${core.name}/${mine}` }, M)).error).toBeUndefined();
    c.send({ t: 'attach', rid: ++rid, m: M, terminal: labeled, cols: 80, rows: 24, observe: true });
    expect((await c.until('attached', 10_000)).rid).toBe(rid);
    const audit = tc.audit.records();
    expect(audit.some((x) => x.reason === 'hidden')).toBe(true);
    expect(audit.some((x) => x.reason === 'machine')).toBe(true);
    await conn.call('terminal.kill', { terminal: hidden }).catch(() => {});
  }, 120_000);

  // A program the agent takes for Claude Code, followed through the agent's
  // detection to /api/v1/term: working, blocked, done, each with when the
  // hub saw it begin.
  test('agent detection', async () => {
    const dir = mkdtempSync(join(home, 'd-'));
    mkdirSync(dir, { recursive: true });
    const script = join(dir, 'claude');
    writeFileSync(
      script,
      `#!/bin/sh
d=$(dirname "$0")
printf '\\033[2J\\033[H\\342\\234\\273 Thinking\\342\\200\\246 (3s \\302\\267 esc to interrupt)\\n'
while [ ! -e "$d/block" ]; do sleep 0.1; done
printf '\\033[2J\\033[H Do you want to proceed?\\n \\342\\235\\257 1. Yes\\n   2. No\\n'
while [ ! -e "$d/idle" ]; do sleep 0.1; done
printf '\\033[2J\\033[H\\342\\217\\272 Done.\\n\\342\\224\\200\\342\\224\\200\\342\\224\\200\\n\\342\\235\\257 \\n\\342\\224\\200\\342\\224\\200\\342\\224\\200\\n'
while :; do sleep 1; done
`,
    );
    chmodSync(script, 0o700);
    const c = await client();
    await c.ready(M);
    const addr = await run(c, 1, { argv: ['/bin/sh', script], cwd: dir });
    /** When the hub saw the agent's status become want. */
    const status = async (want: string): Promise<number> => {
      for (const deadline = Date.now() + 30_000; Date.now() < deadline;) {
        const m = await c.until('event', 30_000);
        if (m.type !== 'agent' || m.terminal !== addr) continue;
        const d = m.data as Record<string, unknown>;
        expect([d.agent, d.agent_session]).toEqual(['claude', null]);
        expect(typeof d.agent_status_ms).toBe('number');
        if (d.agent_status === want) return d.agent_status_ms as number;
      }
      throw new Error(`no ${want}`);
    };
    const ws: object[] = [];
    const unsub = machines.subscribe({ agent: (ev) => void ws.push(ev.data as object) });
    const working = await status('working');
    const blockedFrom = Date.now();
    writeFileSync(join(dir, 'block'), '');
    const blocked = await status('blocked');
    const doneFrom = Date.now();
    writeFileSync(join(dir, 'idle'), '');
    const done = await status('done');
    expect([working <= blockedFrom, blocked >= blockedFrom, blocked <= doneFrom, done >= doneFrom, done <= Date.now()]).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    await waitFor('/ws agent messages', () =>
      ['blocked', 'done'].every((s) => ws.some((x) => JSON.stringify(x).includes(`"agent_status":"${s}"`))),
    );
    expect((ws as Array<Record<string, unknown>>).find((x) => x.agent_status === 'blocked')?.agent_status_ms).toBe(blocked);
    unsub();
    c.send({ t: 'call', rid: 2, m: M, method: 'terminal.kill', params: { terminal: addr } });
    for (;;) {
      const m = await c.until('event', 30_000);
      if (m.type === 'agent' && m.terminal === addr && (m.data as Record<string, unknown>).agent === null) break;
    }
  }, 120_000);

  // A terminal no client subscribes to: while nothing follows its machine,
  // its agent is not observed (nor told gone); once a phone's push target is
  // enabled the hub follows the machine itself, its agent's block reaches
  // /ws and the phone's notification leaves for the relay, and no client is
  // told that the agent left when the hub lets the machine go.
  test('an agent no client follows, observed for a phone', async () => {
    const dir = mkdtempSync(join(home, 'o-'));
    const script = join(dir, 'claude');
    writeFileSync(
      script,
      `#!/bin/sh
d=$(dirname "$0")
printf '\\033[2J\\033[H\\342\\234\\273 Thinking\\342\\200\\246 (3s \\302\\267 esc to interrupt)\\n'
while [ ! -e "$d/block" ]; do sleep 0.1; done
printf '\\033[2J\\033[H Do you want to proceed?\\n \\342\\235\\257 1. Yes\\n   2. No\\n'
: > "$d/shown"
while :; do sleep 1; done
`,
    );
    chmodSync(script, 0o700);
    const ws: Array<Record<string, unknown>> = [];
    const unsub = machines.subscribe({ agent: (ev) => void ws.push(ev.data as Record<string, unknown>) });
    const devices = new PairedDevices();
    const phone = devices.register({
      pubkey: Buffer.from(generateX25519KeyPair().publicKey).toString('hex'),
      name: 'iPhone',
      deviceClass: 'mobile',
    });
    devices.setPushKey(phone.id, (await generateHpkeKeyPair()).publicKeyB64Url);
    const relayed: string[] = [];
    const stop = phoneNotifications({
      hubId: 'hub_it',
      hubName: () => 'it',
      access: new Access({ devices }),
      relay: () => ({ url: 'https://cloud.example.test/v1/push/relay', token: 't' }),
      inUse: () => [],
      online: () => [],
      machines,
      plugins: tc.hub.plugins,
      logger: discard,
      fetchImpl: async (_url, init) => {
        relayed.push((JSON.parse(String(init?.body)) as { eventId: string }).eventId);
        return new Response('{}', { status: 202 });
      },
    });
    try {
      // The earlier tests' clients go; a client starts the agent, and goes:
      // nobody follows the machine.
      for (const other of clients) if (!other.ended) other.close();
      const c = await client();
      await c.ready(M);
      // Kept, as the layout's terminals are: it outlives its clients.
      const addr = await run(c, 1, { argv: ['/bin/sh', script], cwd: dir, keep: true });
      await waitFor('the agent working on /ws', () => ws.some((x) => x.terminal === addr && x.agent_status === 'working'), 30_000);
      c.close();
      // Nothing needs it observed: its connection ends (idleMs after the
      // client left), and what the agent does is nobody's to know, nor is it
      // told as gone.
      await waitFor('the connection closes', () => feature.existing(M)!.connection() === null, 30_000);
      writeFileSync(join(dir, 'block'), '');
      await waitFor('the unobserved agent to print its prompt', () => existsSync(join(dir, 'shown')), 10_000);
      expect(feature.existing(M)!.connection()).toBeNull();
      expect(ws.filter((x) => x.terminal === addr).map((x) => x.agent_status)).toEqual(['unknown', 'working']);
      expect(relayed).toEqual([]);
      // The phone's target is enabled: the hub follows the machine itself,
      // finds the agent waiting, and the phone is told.
      devices.setPushRoute(phone.id, 'rt_it');
      expect(feature.existing(M)!.isHeld()).toBe(true);
      await waitFor('the block on /ws', () => ws.some((x) => x.terminal === addr && x.agent_status === 'blocked'), 30_000);
      await waitFor('the notification to the relay', () => relayed.length === 1, 15_000);
      // Past the time a connection without subscribers lasts, it stays.
      const held = feature.existing(M)!.connection();
      await Bun.sleep(idleMs * 2);
      expect(feature.existing(M)!.connection()).toBe(held);
      expect(feature.existing(M)!.connection()).not.toBeNull();
      expect(ws.some((x) => x.terminal === addr && x.agent === null)).toBe(false);

      // The phone turns notifications off: the hub lets the machine go, and
      // tells nobody that the agent left.
      devices.setPushRoute(phone.id, null);
      await waitFor('the connection closes', () => feature.existing(M)!.connection() === null, 30_000);
      expect(ws.some((x) => x.terminal === addr && x.agent === null)).toBe(false);
      const conn = await client();
      await conn.ready(M);
      conn.send({ t: 'call', rid: 2, m: M, method: 'terminal.kill', params: { terminal: addr } });
      await conn.until('res', 10_000);
    } finally {
      stop();
      unsub();
    }
  }, 120_000);

  // A document written with doc.set (the layout, as the desktop writes it):
  // the core tells its subscribers {name, version} in a `doc` event, which
  // the clients following the machine get and which the hub's own readers
  // of the layout (the phones' notifications, onDocChange) take as its
  // change; a write of a stale version is refused and tells nothing.
  test('documents: doc.set tells the subscribers the name and version', async () => {
    const name = `it-doc-${CORE}`;
    const writer = await client();
    await writer.ready(M);
    const watcher = await client();
    await watcher.ready(M);
    const changes: Array<string | undefined> = [];
    const unwatch = feature.onDocChange((m, n) => m === M && changes.push(n));
    // The reply and the event, in either order; the writer's own events
    // between them are skipped.
    const set = async (rid: number, params: object) => {
      writer.send({ t: 'call', rid, m: M, method: 'doc.set', params: { name, ...params } });
      for (;;) {
        const m = await writer.next(10_000);
        if (m.t === 'res' && m.rid === rid) return m;
      }
    };
    const docEvent = async () => {
      for (const deadline = Date.now() + 10_000; ;) {
        const m = await watcher.until('event', Math.max(deadline - Date.now(), 1));
        if (m.type === 'doc' && (m.data as { name?: string } | undefined)?.name === name) return m;
      }
    };
    try {
      const first = await set(1, { value: { v: 1 }, version: 0 });
      expect(first.error).toBeUndefined();
      // herdr-core answers {version}, the node's own core {name, version}.
      expect(first.result).toMatchObject({ version: 1 });
      expect(await docEvent()).toMatchObject({ t: 'event', m: M, type: 'doc', data: { name, version: 1 } });
      await waitFor('the hub told of the change', () => changes.includes(name), 10_000);

      expect(errKind(await set(2, { value: { v: 'stale' }, version: 0 }))).toBe('conflict');
      changes.length = 0;
      const second = await set(3, { value: { v: 2 }, version: 1 });
      expect(second.result).toMatchObject({ version: 2 });
      // The refused write told nothing: the next event is the second write's.
      expect(await docEvent()).toMatchObject({ type: 'doc', data: { name, version: 2 } });
      await waitFor('the hub told of the second change', () => changes.includes(name), 10_000);
      // Read back over the backend's connection (herdr-core's answer has no name).
      expect(await feature.readDoc(M, name, AbortSignal.timeout(10_000))).toEqual({
        doc: expect.objectContaining({ version: 2, value: { v: 2 } }),
        watched: true,
      });
    } finally {
      unwatch();
    }
  }, 60_000);

  test('ephemeral vault env: never written to terminals.json on disk and never reused on kept-terminal recovery', async () => {
    const SECRET_NAME = 'TEST_VAULT_SECRET';
    const SECRET_VAL = 'sentinel-vault-9f8e7d6c-4b3a2918';
    const PUBLIC_VAL = 'client-public-keep-check';
    workspaceEnvHook = async (ws) =>
      ws === 'ws-vault' ? { env: { [SECRET_NAME]: SECRET_VAL }, names: [SECRET_NAME], presets: ['p-vault'] } : undefined;

    const scanTreeFor = (dir: string, skipFile: string, needles: string[]): string[] => {
      const hits: string[] = [];
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (full === skipFile) continue;
        const st = lstatSync(full);
        if (st.isDirectory()) hits.push(...scanTreeFor(full, skipFile, needles));
        else if (st.isFile()) {
          const buf = readFileSync(full, 'latin1');
          for (const n of needles) if (buf.includes(n)) hits.push(`${full}:${n}`);
        }
      }
      return hits;
    };

    try {
      const c = await client();
      await c.ready(M);
      const runReply = await c.call(
        1,
        'terminal.run',
        {
          keep: true,
          workspace: 'ws-vault',
          argv: ['/bin/sh'],
          cwd: '/',
          size: { cols: 80, rows: 24 },
          env: { CLIENT_PUBLIC: PUBLIC_VAL, BUN_BE_BUN: '1' },
        },
        M,
      );
      expect(runReply.error).toBeUndefined();
      const createdRec = runReply.result as { address: string; argv?: string[] };
      const addr = createdRec.address;
      expect(createdRec.argv).toEqual(['/bin/sh']);

      // A first paint can include earlier output. Only a complete answer from
      // this probe counts, and no failure diagnostic may dump the terminal.
      const probe = async (rid: number, phase: 'init' | 'after_sigkill') => {
        c.send({ t: 'attach', rid, m: M, terminal: addr, cols: 80, rows: 24 });
        const attached = await c.until('attached', 10_000);
        expect(attached.rid).toBe(rid);
        const sid = attached.s as number;
        const answer = new RegExp(`${phase}=(\\d+)\\|([^\\r\\n]*)[\\r\\n]`);
        c.bin(sid, FrameKind.Data, `printf '${phase}=%s|%s|%s|%s\\n' "$$" "\${${SECRET_NAME}-MISSING}" "$CLIENT_PUBLIC" "$BUN_BE_BUN"\r`);
        const deadline = Date.now() + 10_000;
        let output = '';
        let frames = 0;
        while (Date.now() < deadline) {
          const m = await c.next(deadline - Date.now()).catch(() => undefined);
          if (!m) break;
          if (m.t === 'closed' && m.s === sid) throw new Error(`${phase}: shell stream closed during probe`);
          if (m.bin !== sid || m.kind !== FrameKind.Data) continue;
          const bytes = m.data as string;
          c.credit(sid, bytes.length);
          frames++;
          output += bytes;
          if (phase === 'after_sigkill' && output.includes(SECRET_VAL)) throw new Error('vault value reached the replacement shell');
          const match = answer.exec(output);
          if (!match) continue;
          const [secret, publicValue, runtime] = match[2]!.split('|');
          expect(publicValue === PUBLIC_VAL).toBe(true);
          expect(secret === (phase === 'init' ? SECRET_VAL : 'MISSING')).toBe(true);
          if (phase === 'init') expect(runtime === '1').toBe(true);
          return Number(match[1]);
        }
        throw new Error(`${phase}: no shell answer (${frames} frames, ${output.length} bytes, echo=${output.includes('printf')})`);
      };
      const initialPid = await probe(2, 'init');
      expect(initialPid).toBeGreaterThan(1);

      // `execve` replaced `term-env` in place: the core's tracked PID is the shell itself.
      const gotRec = (await c.call(3, 'terminal.get', { terminal: addr }, M)).result as { pid?: number; argv?: string[] };
      expect(gotRec.pid).toBe(initialPid);
      expect(gotRec.argv).toEqual(['/bin/sh']);

      // Locate the core's persisted terminals (herdr-core's terminals.json, the
      // node's own core's database) and verify they hold CLIENT_PUBLIC, while
      // neither SECRET_NAME nor SECRET_VAL exists anywhere in the temporary home!
      const hcRep = await machines.get(M)!.request({ op: Op.HC, action: 'status' });
      const session = hcRep.hc!.session;
      const hcSocket = hcRep.hc!.socket;
      const findFile = (dir: string, re: RegExp): string => {
        for (const name of readdirSync(dir)) {
          const full = join(dir, name);
          const st = lstatSync(full);
          if (st.isFile() && re.test(name)) return full;
          if (st.isDirectory()) {
            const f = findFile(full, re);
            if (f) return f;
          }
        }
        return '';
      };
      const terminalsJsonPath =
        CORE === 'herdr-core'
          ? join(home, '.local', 'state', 'herdr-core', session, 'terminals.json')
          : findFile(home, /^termcore-.*\.db-wal$/) || findFile(home, /^termcore-.*\.db$/);
      expect(existsSync(terminalsJsonPath)).toBe(true);
      const rawTerminalsJson = readFileSync(terminalsJsonPath, 'latin1');
      // herdr-core keeps the environment to restart the program with; the
      // node's own core keeps none.
      if (CORE === 'herdr-core') expect(rawTerminalsJson).toContain(PUBLIC_VAL);
      expect(rawTerminalsJson).not.toContain(SECRET_VAL);
      expect(rawTerminalsJson).not.toContain(SECRET_NAME);
      expect(scanTreeFor(home, agentBin, [SECRET_VAL, SECRET_NAME])).toEqual([]);

      // Replaying the consumed token recorded in herdr-core's internal argv fails closed (126).
      const tokenMatch = /"([0-9a-f]{48})"/.exec(rawTerminalsJson);
      expect(tokenMatch).not.toBeNull();
      const replay = spawnSync(agentBin, ['term-env', tokenMatch![1]], {
        env: { ...process.env, HOME: home, HC_TERMINAL_SOCKET: hcSocket },
        encoding: 'utf8',
      });
      expect(replay.status).toBe(126);
      expect(replay.stdout).toBe('');
      expect(replay.stderr).not.toContain(SECRET_VAL);

      if (CORE === 'internal') {
        // The node's own core does not restart a program that ended; a
        // restart of the core adopts the veldr-holder and writes nothing new.
        workspaceEnvHook = undefined;
        expect((await tc.request('POST', `/api/m/${M}/hc/restart`)).status).toBe(200);
        while ((await c.until('backend', 15_000)).state !== 'ready');
        expect(scanTreeFor(home, agentBin, [SECRET_VAL, SECRET_NAME])).toEqual([]);
        await c.call(10, 'terminal.kill', { terminal: addr }, M);
        return;
      }

      // Lock/unlink the vault preset, then crash the shell (SIGKILL) so herdr-core's
      // `keep: true` recovery spawns a replacement shell from `restart_env`.
      workspaceEnvHook = undefined;
      process.kill(initialPid, 'SIGKILL');

      for (const deadline = Date.now() + 15_000; ;) {
        const ev = await c.until('event', Math.max(100, deadline - Date.now()));
        if (ev.terminal === addr && ev.type === 'restarted') {
          expect(JSON.stringify(ev).includes(tokenMatch![1])).toBe(false);
          break;
        }
      }

      // The restart event and stream attachment do not tell us whether
      // the replacement has taken the foreground yet. Type only once.
      const replacementPid = await foregroundShell(addr, initialPid);
      expect(await probe(4, 'after_sigkill')).toBe(replacementPid);

      // Also restart herdr-core via the hub route so state reloads from terminals.json
      // on disk, confirming nothing on disk reintroduces the secret.
      expect((await tc.request('POST', `/api/m/${M}/hc/restart`)).status).toBe(200);
      while ((await c.until('backend', 15_000)).state !== 'ready');
      await c.until('snapshot', 15_000);
      expect(scanTreeFor(home, agentBin, [SECRET_VAL, SECRET_NAME])).toEqual([]);

      await c.call(10, 'terminal.kill', { terminal: addr }, M);
    } finally {
      workspaceEnvHook = undefined;
    }
  }, 90_000);
});
