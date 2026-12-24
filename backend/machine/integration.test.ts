// The agent's terminal core with a real herdr-core (HC_TEST_BIN; skipped
// without it, make it): installed through op hc and checked by its digest,
// started in the integration tests' session (veldr-it-<host id>, its
// state in a temporary directory, its home a temporary one), a program run
// through the API pipe, a hidden terminal run, found and killed by name,
// and the core stopped through its own instance.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { duplexPair } from 'node:stream';
import { gzipSync } from 'node:zlib';
import { dirsFor, makeDirs } from '#shared/host/hostdirs.ts';
import { discard } from '#shared/lib/log.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { ChunkWriter, HIDDEN_LABEL, Op, readLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { Conn, type Terminal } from '#shared/proto/hc/index.ts';
import { closeStream, pairDuplex } from '#shared/proto/yamux.ts';
import { Session } from '#kernel/machines/transport/session.ts';
import { Agent } from './agent.ts';
import { migrateTerminalCore } from './coremigration.ts';
import { hcSession, TerminalCore } from './core.ts';
import { TermcoreStore, termcoreDbPath } from './termcore/store.ts';
import { dialHC } from './hidden.ts';

const BIN = process.env.HC_TEST_BIN || '';
const INSTANCE = 'it';
const saved: Record<string, string | undefined> = {};
let home = '';
let agent: Agent | undefined;
let session: Session | undefined;

beforeAll(() => {
  if (!BIN) return;
  home = realpathSync(mkdtempSync('/tmp/hit-'));
  // Everything the terminal core reads of the environment is the test's.
  for (const [k, v] of Object.entries({
    HOME: home,
    XDG_STATE_HOME: `${home}/state`,
    XDG_CONFIG_HOME: `${home}/config`,
    XDG_RUNTIME_DIR: undefined,
  }))
    ((saved[k] = process.env[k]), v === undefined ? delete process.env[k] : (process.env[k] = v));
  const dirs = dirsFor(INSTANCE);
  makeDirs(dirs);
  agent = new Agent({ instance: INSTANCE, dirs, logger: discard, features: [] });
  const [a, b] = duplexPair();
  void agent.serve(a, 'it', '');
  session = new Session(b, () => b.destroy());
});

afterAll(async () => {
  if (!BIN) return;
  try {
    await agent?.hc.stop();
  } finally {
    session?.close();
    await agent?.close();
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    rmSync(home, { recursive: true, force: true });
  }
});

test.skipIf(!BIN)(
  'install, start, a program and a hidden terminal in the real terminal core, and its stop',
  async () => {
    const s = session!;
    const exe = readFileSync(BIN);
    const digest = createHash('sha256').update(exe).digest('hex');
    const { conn } = await s.open({ op: Op.HC, action: 'install', digest });
    const cw = new ChunkWriter(conn.stream);
    await cw.write(gzipSync(exe));
    await cw.finish();
    const installed = await readLine<Reply>(new Reader(conn.reader.release()));
    closeStream(conn.stream);
    expect(installed.hc?.digest).toBe(digest);

    const started = await s.request({ op: Op.HC, action: 'start', digest }, { timeoutMs: 60_000 });
    expect(started.hc?.running).toBe(true);
    expect(started.hc?.session).toBe(hcSession(INSTANCE));
    expect(statSync(started.hc!.socket).mode & 0o777).toBe(0o600);
    // Starting again finds it running.
    expect((await s.request({ op: Op.HC, action: 'start', digest }, { timeoutMs: 60_000 })).hc?.running).toBe(true);

    // A program through the API pipe.
    const api = await s.open({ op: Op.HCAPI });
    const { conn: hc } = await Conn.dial(pairDuplex(api.conn.reader.release(), api.conn.stream));
    const t = await hc.call<{ address: string }>('terminal.run', {
      argv: ['/bin/sh', '-c', 'echo "it-$((6*7))"; exec /bin/sh'],
      cwd: home,
    });
    let text = '';
    for (let i = 0; i < 100 && !text.includes('it-42'); i++) {
      text = (await hc.call<{ text?: string }>('terminal.read', { terminal: t.address })).text ?? '';
      if (!text.includes('it-42')) await new Promise((r) => setTimeout(r, 100));
    }
    expect(text).toContain('it-42');
    const before = await hc.call<Terminal>('terminal.get', { terminal: t.address });
    expect(before.pid).toBeGreaterThan(1);
    const layout = { version: 2, workspaces: [{ id: 'it', tabs: [{ root: { terminal: t.address } }, { root: { terminal: 't900' } }] }] };
    await hc.call('doc.set', { name: 'layout', value: layout, version: 0 });
    hc.close();

    // Reconnect from another hub that prefers the internal core. The old
    // core must keep serving the original process, including its screen.
    const [a, b] = duplexPair();
    void agent!.serve(a, 'it-second', '');
    const other = new Session(b, () => b.destroy());
    try {
      const reconnected = await other.request({ op: Op.HC, action: 'ensure', core: 'internal', digest: '0'.repeat(64) });
      expect(reconnected.hc?.kind).toBe('herdr-core');
      expect(reconnected.hc_action).toBeUndefined();
      expect(agent!.hc.internal.running).toBe(false);
      expect(await agent!.hc.internal.hasHolders()).toBe(false);
      let ptyEntries: string[] = [];
      try {
        ptyEntries = readdirSync(agent!.hc.internal.ptyDir);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      expect(ptyEntries.filter((name) => name.endsWith('.sock'))).toEqual([]);
      const inventory = await other.request({ op: Op.HC, action: 'status', hc_inventory: true });
      expect(inventory.hc?.inventory).toMatchObject({ state: 'legacy-occupied', live: 1, layoutVersion: 1 });
      const next = await other.open({ op: Op.HCAPI });
      const { conn: again } = await Conn.dial(pairDuplex(next.conn.reader.release(), next.conn.stream));
      try {
        expect(await again.call('terminal.get', { terminal: t.address })).toMatchObject({
          address: t.address,
          pid: before.pid,
          state: 'live',
        });
        expect((await again.call<{ text: string }>('terminal.read', { terminal: t.address })).text).toContain('it-42');
        const { stream } = await again.attach({ terminal: t.address, cols: 80, rows: 24 });
        try {
          stream.write(Buffer.from('echo "cont-$((7*7))"\n'));
          let output = '';
          const sig = AbortSignal.timeout(10_000);
          while (!output.includes('cont-49')) {
            const msg = await stream.recv(sig);
            if (!msg) throw new Error(`stream ended before cont-49: ${JSON.stringify(output)}`);
            if ('data' in msg) {
              output += msg.data.toString('utf8');
              stream.ack(msg.data.length);
            }
          }
          expect(output).toContain('cont-49');
        } finally {
          stream.close();
        }
        expect(await again.call('terminal.get', { terminal: t.address })).toMatchObject({
          address: t.address,
          pid: before.pid,
          state: 'live',
        });
        const afterText = (await again.call<{ text: string }>('terminal.read', { terminal: t.address })).text;
        expect(afterText).toContain('it-42');
        expect(afterText).toContain('cont-49');
      } finally {
        again.close();
      }
    } finally {
      other.close();
    }

    // A hidden terminal: run by name with its label, a second run finds it,
    // kill ends it.
    const env = agent!.env();
    const argv = ['/bin/sh', '-c', 'sleep 60', 'helper'];
    await env.runHidden('veldr-it-helper', argv);
    await env.runHidden('veldr-it-helper', argv);
    const c = await dialHC(agent!.hc.socket);
    const rec = await c.call<Terminal>('terminal.get', { terminal: 'veldr-it-helper' });
    expect(rec.state).toBe('live');
    expect(rec.labels?.[HIDDEN_LABEL]).toBe('it-helper');
    c.close();
    expect(await env.killHidden('veldr-it-helper', argv, false)).toBe(true);
    expect(await env.killHidden('veldr-it-helper', argv, true)).toBe(true);
    expect(await env.killHidden('veldr-it-helper', argv, false)).toBe(false);

    await expect(migrateTerminalCore(INSTANCE, dirsFor(INSTANCE))).rejects.toThrow('not drained');
    // Stopped through its own instance's op.
    const stopped = await s.request({ op: Op.HC, action: 'stop' }, { timeoutMs: 60_000 });
    expect(stopped.hc?.running).toBe(false);
    const store = TermcoreStore.open(termcoreDbPath(dirsFor(INSTANCE).base));
    try {
      expect(store.getDoc('layout').value).toEqual(layout);
      expect(store.nextAddress()).toBe('t901');
    } finally {
      store.close();
    }

    const holder = process.env.IT_HOLDER_BIN;
    const termcore = process.env.IT_TERMCORE_BIN;
    if (holder && termcore) {
      // This second start has no live programs. Drop every session before
      // taking the offline locks, then import and start a packaged node.
      await s.request({ op: Op.HC, action: 'start', digest }, { timeoutMs: 60_000 });
      const drained = await dialHC(agent!.hc.socket);
      const latest = { version: 2, workspaces: [{ id: 'it', tabs: [{ root: { terminal: 't915' } }] }] };
      try {
        const current = await drained.call<{ version: number }>('doc.get', { name: 'layout' });
        await drained.call('doc.set', { name: 'layout', value: latest, version: current.version });
      } finally {
        drained.close();
      }
      s.close();
      await agent!.close();
      session = undefined;
      const native = readFileSync(holder);
      const nativeCore = readFileSync(termcore);
      const options = {
        env: {},
        carryHC: () => ({ digest, gz: gzipSync(exe) }),
        carryPtyHolder: () => ({ digest: createHash('sha256').update(native).digest('hex'), gz: gzipSync(native) }),
        carryTermcore: () => ({ digest: createHash('sha256').update(nativeCore).digest('hex'), gz: gzipSync(nativeCore) }),
      };
      const dirs = dirsFor(INSTANCE);
      const migrated = await migrateTerminalCore(INSTANCE, dirs, options);
      expect(migrated).toMatchObject({ floor: 915, layoutVersion: 2 });
      expect(migrated.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      const next = new TerminalCore(INSTANCE, dirs, options);
      try {
        expect(await next.choose('herdr-core')).toEqual({ kind: 'internal', running: false });
        await next.internal.start();
        const fresh = await dialHC(next.socket);
        try {
          expect(await fresh.call('doc.get', { name: 'layout' })).toMatchObject({ value: latest, version: 2 });
          const started = await fresh.call<Terminal>('terminal.run', { argv: ['/bin/sh', '-c', 'exit 0'], cwd: home });
          expect(started.address).toBe('t916');
        } finally {
          fresh.close();
        }
      } finally {
        await next.stop();
      }
    }
  },
  120_000,
);
