// Exercise a packaged machine executable through its public CLI and the
// same yamux and hc connections as the Linux machine driver.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Session } from '../../../../backend/kernel/machines/transport/session.ts';
import { hcSession } from '../../../../backend/machine/core.ts';
import { withDrainedNodes } from '../../../../backend/machine/corelease.ts';
import { dialUnix } from '../../../../backend/machine/sockets.ts';
import { peerCred, socketFd, startToken } from '../../../../backend/machine/sys/proc.ts';
import { tempHome, until } from '../../../../backend/machine/testing.ts';
import { dirsOf } from '../../../../backend/shared/host/hostdirs.ts';
import { dataDir } from '../../../../backend/shared/lib/brand.ts';
import { CHAT_HOST_NAME, HIDDEN_LABEL, HIDDEN_CHAT_HOST, Op } from '../../../../backend/shared/proto/agentproto/index.ts';
import { Conn, type Terminal } from '../../../../backend/shared/proto/hc/index.ts';
import { pairDuplex } from '../../../../backend/shared/proto/yamux.ts';

export const freshInstance = () => 'e2e-' + randomBytes(6).toString('hex');
const deadline = () => ({ signal: AbortSignal.timeout(15_000) });

export function dial(exe: string, instance: string, env: NodeJS.ProcessEnv, client: string) {
  const p = spawn(exe, ['node', 'dial', '--instance', instance, '--client', client], {
    cwd: env.HOME,
    env,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const session = new Session(pairDuplex(p.stdout, p.stdin), () => p.kill());
  p.once('error', (err) => void session.finish(err));
  return session;
}

export async function installLegacy(session: Session) {
  const { hc } = await session.request({ op: Op.HC, action: 'status' });
  const digest = hc?.herdr_core?.embedded;
  const holder = hc?.pty_holder?.embedded;
  assert(hc && digest && holder, 'the transition build must carry both cores');
  assert(!hc.running && hc.kind === 'internal' && !hc.embedded, 'a fresh node must advertise only the internal core to older hubs');
  const installed = await session.request({ op: Op.HC, action: 'install-embedded', digest });
  assert.equal(installed.hc?.herdr_core?.digest, digest);
  return { hc, digest, holder };
}

export async function openCore(session: Session) {
  const api = await session.open({ op: Op.HCAPI });
  return (await Conn.dial(pairDuplex(api.conn.reader.release(), api.conn.stream), AbortSignal.timeout(10_000))).conn;
}

export function waitForText(hc: Conn, terminal: string, marker: string) {
  const limit = deadline();
  return until(async () => {
    const { text } = await hc.call<{ text?: string }>('terminal.read', { terminal }, limit);
    return !!text?.includes(marker);
  }, marker);
}

async function peer(socket: string) {
  const conn = await dialUnix(socket, AbortSignal.timeout(5000));
  try {
    const { uid, pid } = peerCred(socketFd(conn));
    assert.equal(uid, process.getuid!());
    const token = startToken(pid);
    assert(pid > 1 && token);
    return { pid, token };
  } finally {
    conn.destroy();
  }
}

export async function transition(executable: string) {
  const exe = realpathSync(executable);
  const { home, remove } = tempHome();
  const instance = freshInstance();
  const dirs = dirsOf(join(home, dataDir(instance)));
  const socket = join(dirs.run, 'hc.sock');
  const env = {
    HOME: home,
    SHELL: '/bin/sh',
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    TMPDIR: home,
    XDG_STATE_HOME: join(home, 'state'),
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_CACHE_HOME: join(home, 'cache'),
    XDG_DATA_HOME: join(home, 'data'),
  };
  const run = (program: string, args: string[], extra: Record<string, string> = {}, expected = 0) => {
    const result = spawnSync(program, args, { cwd: home, env: { ...env, ...extra }, encoding: 'utf8', timeout: 90_000 });
    if (result.error) throw result.error;
    assert.equal(result.status, expected, args.join(' ') + ' ' + result.stderr);
    return result.stderr;
  };
  const node = (cmd: string, args: string[] = [], expected = 0) => run(exe, ['node', cmd, '--instance', instance, ...args], {}, expected);
  let session: Session | undefined;
  let core: Conn | undefined;
  const offline = async () => {
    core?.close();
    session?.close();
    node('stop');
    // Stop acknowledges the request before the last generation releases its lease.
    await until(async () => {
      try {
        return await withDrainedNodes(dirs.run, async () => true);
      } catch (e) {
        if ((e as Error).message !== 'terminal core transition busy') throw e;
        return false;
      }
    }, 'all nodes to drain');
  };
  const inventory = async () => (await session!.request({ op: Op.HC, action: 'status', hc_inventory: 'layout' })).hc?.inventory;
  let owned = false;
  try {
    mkdirSync(dirs.base, { mode: 0o700 });
    // Linux can put this outside HOME. Own it exclusively before any node starts.
    mkdirSync(dirs.run, { mode: 0o700 });
    owned = true;
    session = dial(exe, instance, env, 'installer');
    assert.equal((await session.request({ op: Op.Hello })).info?.home, home);
    const { hc, digest, holder } = await installLegacy(session);
    assert.equal(hc.socket, socket);
    assert.equal(hc.session, hcSession(instance));
    await offline();

    // Only the fixture starts the installed binary. A release node must
    // never start a legacy core just because an old hub prefers one.
    const bin = join(dirs.host, 'hc', 'herdr-core');
    assert.equal(createHash('sha256').update(readFileSync(bin)).digest('hex'), digest);
    run(bin, ['server', 'start', '--json'], { HC_SESSION: hc.session, HC_SOCKET: socket });
    chmodSync(socket, 0o600);
    const old = await peer(socket);
    const connect = async (client: string) => {
      session = dial(exe, instance, env, client);
      const reply = await session.request({ op: Op.HC, action: 'ensure', core: 'internal', digest: '0'.repeat(64) });
      assert.equal(reply.hc?.kind, 'herdr-core');
      assert.equal(reply.hc?.digest, digest);
      assert.equal(reply.hc_installed, false);
      assert.equal(reply.hc_action, undefined);
      assert.deepEqual(await peer(socket), old);
      core = await openCore(session);
      return core;
    };
    const refused = async () => {
      await offline();
      assert.match(node('migrate-terminal-core', [], 1), /terminal core not drained/);
      assert.deepEqual(await peer(socket), old);
    };
    const first = await connect('first-hub');
    const size = { cols: 80, rows: 24 };
    const { address } = await first.call<Terminal>(
      'terminal.run',
      {
        argv: ['/bin/sh', '-c', 'echo before-$((6*7)); read token && echo after-$token; read finish'],
        cwd: home,
        size,
      },
      deadline(),
    );
    await waitForText(first, address, 'before-42');
    const { pid } = await first.call<Terminal>('terminal.get', { terminal: address }, deadline());
    assert(pid && pid > 1);
    const layout = { version: 2, workspaces: [{ id: 'fixture', tabs: [{ root: { terminal: address } }, { root: { terminal: 't915' } }] }] };
    await first.call('doc.set', { name: 'layout', version: 0, value: layout }, deadline());
    assert.equal((await inventory())?.live, 1);
    await refused();

    const second = await connect('second-hub');
    const { stream, attached } = await second.attach({ terminal: address, ...size }, deadline());
    assert.equal(attached.terminal.pid, pid);
    await waitForText(second, address, 'before-42');
    stream.write(Buffer.from('resume\n'));
    await waitForText(second, address, 'after-resume');
    stream.write(Buffer.from('end\n'));
    await until(async () => (await inventory())?.state === 'legacy-empty', 'visible terminal exit');
    console.log('PASS occupied migration refused and the original program resumed', { address, pid });

    // Simulate a hidden host left by an older release.
    await second.call(
      'terminal.run',
      {
        name: CHAT_HOST_NAME,
        labels: { [HIDDEN_LABEL]: HIDDEN_CHAT_HOST },
        argv: ['/bin/sh', '-c', 'read finish'],
        cwd: home,
        size,
        rm: true,
        no_parent: true,
        no_notify: true,
      },
      deadline(),
    );
    const hidden = await inventory();
    assert(hidden?.state === 'legacy-occupied' && hidden.live === 0);
    await refused();
    const last = await connect('draining-hub');
    const helper = await last.attach({ terminal: CHAT_HOST_NAME, ...size }, deadline());
    helper.stream.write(Buffer.from('end\n'));
    await until(async () => (await inventory())?.state === 'legacy-empty', 'hidden terminal exit');
    console.log('PASS hidden host alone prevented migration');

    await offline();
    node('migrate-terminal-core');
    assert.equal(existsSync(socket), false);
    // The init process may reap the retired daemon after its socket closes.
    await until(async () => startToken(old.pid) !== old.token, 'retired terminal core reaped');
    session = dial(exe, instance, env, 'legacy-preference');
    assert.equal((await session.request({ op: Op.HC, action: 'status' })).hc?.running, false);
    const { hc: next } = await session.request({ op: Op.HC, action: 'ensure', core: 'herdr-core', digest });
    assert(next?.running && next.kind === 'internal' && next.pty_holder?.digest === holder);
    assert.equal(statSync(socket).mode & 0o777, 0o600);
    core = await openCore(session);
    const doc = await core.call<{ value: unknown; version: number }>('doc.get', { name: 'layout' }, deadline());
    assert.deepEqual(doc.value, layout);
    assert.equal(doc.version, 1);
    const fresh = await core.call<Terminal>(
      'terminal.run',
      { argv: ['/bin/sh', '-c', 'echo new-$((6*7)); read finish'], cwd: home, size },
      deadline(),
    );
    assert.equal(fresh.address, 't916');
    await waitForText(core, fresh.address, 'new-42');
    console.log('PASS drained migration preserved the layout and address floor', { instance, address: fresh.address, digest, holder });
  } finally {
    try {
      if (owned) {
        core?.close();
        session?.close();
        node('stop', ['--terminal-core']);
      }
    } finally {
      if (owned) rmSync(dirs.run, { recursive: true, force: true });
      remove();
    }
  }
}
