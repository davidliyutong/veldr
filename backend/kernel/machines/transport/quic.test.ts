// Unit tests for hub/node QUIC transport helpers and real end-to-end Hub <-> Node
// SSH+Yamux -> in-process Rust QUIC/UDP loopback integration tests.
import { beforeAll, describe, expect, test } from 'bun:test';
import { createSocket } from 'node:dgram';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { extendedDescribe } from '#shared/testdata/extended.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { startDial } from '#shared/native/dial.ts';
import { discard } from '#shared/lib/log.ts';
import { resolveNativeAddonSync } from '#shared/native/index.ts';
import { Op, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { NativeYamuxMux } from '#shared/proto/yamux.ts';
import { sshSpec, waitFor, running } from '../../testing.ts';
import { Machine } from '../machine.ts';
import { Machines } from '../manager.ts';
import { Registry } from '../registry.ts';
import type { State } from '../spec.ts';
import { formatHostPort, resolveQuicHost, tryUpgradeToQuic } from './quic.ts';
import { AgentError, Session } from './session.ts';

const hasNative = Boolean(resolveNativeAddonSync());

let core: string;
function tempHome() {
  const home = realpathSync(mkdtempSync('/tmp/quic-it-'));
  const env = { ...process.env, HOME: home, XDG_RUNTIME_DIR: undefined };
  const sessions: Session[] = [];
  return {
    home,
    session(client: string, ssh?: string) {
      const child = startDial({
        onStderr: (line) => console.error(line),
        executable: core,
        args: ['node', 'dial', '--instance', 'dev', '--client', client],
        env: { ...env, SSH_CONNECTION: ssh },
        cwd: home,
      });
      const session = new Session(new NativeYamuxMux(child, true));
      sessions.push(session);
      void child.exited().then(() => session.close());
      return session;
    },
    remove() {
      for (const session of sessions) session.close();
      try {
        execFileSync(core, ['node', 'stop', '--instance', 'dev', '--terminal-core'], { env, cwd: home, timeout: 20000 });
      } finally {
        rmSync(home, { recursive: true, force: true, maxRetries: 5 });
      }
    },
  };
}

describe('resolveQuicHost & formatHostPort', () => {
  test('extracts serverIp from SSH_CONNECTION and formats IPv4/IPv6 endpoints', () => {
    expect(resolveQuicHost(sshSpec('gpu', 'gpu-alias'), '10.0.0.2 51000 10.0.0.9 22')).toBe('10.0.0.9');
    expect(resolveQuicHost(sshSpec('gpu', 'user@gpu.example.com'), '2001:db8::1 51000 2001:db8::9 22')).toBe('2001:db8::9');
    expect(resolveQuicHost(sshSpec('gpu', 'gpu'), '::ffff:10.0.0.2 51000 ::ffff:10.0.0.9 22')).toBe('10.0.0.9');
    expect(resolveQuicHost(sshSpec('loop', '127.0.0.1'), '127.0.0.1 51000 127.0.0.1 22')).toBe('127.0.0.1');
    expect(resolveQuicHost(sshSpec('loop', 'user@localhost:2222'), '127.0.0.1 51000 127.0.0.1 2222')).toBe('127.0.0.1');

    expect(formatHostPort('127.0.0.1', 42000)).toBe('127.0.0.1:42000');
    expect(formatHostPort('2001:db8::9', 42000)).toBe('[2001:db8::9]:42000');
    expect(formatHostPort('[::1]', 42000)).toBe('[::1]:42000');
    expect(formatHostPort('gpu.example.com', 42000)).toBe('gpu.example.com:42000');
  });

  test('falls back to spec.target and skips local, ProxyJump, and tunneled hosts', () => {
    expect(resolveQuicHost({ kind: 'local' }, '10.0.0.2 51000 10.0.0.9 22')).toBeNull();
    expect(resolveQuicHost(sshSpec('a', 'user@gpu.example.com:2222'))).toBe('gpu.example.com');
    expect(resolveQuicHost(sshSpec('a', 'ssh://user@10.0.0.9:2222'))).toBe('10.0.0.9');
    expect(resolveQuicHost(sshSpec('a', 'me@[2001:db8::9]:2222'))).toBe('2001:db8::9');

    // ProxyJump / non-direct syntax and loopback-tunneled SSH_CONNECTION are skipped cleanly.
    expect(resolveQuicHost(sshSpec('jump', 'bastion,gpu'), '10.0.0.2 51000 10.0.0.9 22')).toBeNull();
    expect(resolveQuicHost(sshSpec('alias', '~alias'))).toBeNull();
    expect(resolveQuicHost(sshSpec('tunnel', 'gpu-box'), '127.0.0.1 51000 127.0.0.1 2222')).toBeNull();
    expect(resolveQuicHost(sshSpec('tunnel', 'user@gpu.example.com'), '127.0.0.1 51000 10.0.0.9 22')).toBeNull();
    expect(resolveQuicHost(sshSpec('unspec', '0.0.0.0'))).toBeNull();
  });
});

extendedDescribe.skipIf(!hasNative || process.platform === 'win32')('packaged Node SSH and authenticated QUIC', () => {
  beforeAll(() => {
    const backend = join(import.meta.dir, '../../..');
    core = process.env.AGENT_TEST_BIN ?? join(tempDir('quic-'), 'core');
    if (!process.env.AGENT_TEST_BIN)
      execFileSync(
        process.execPath,
        [join(backend, 'scripts/build.ts'), '--out', core, '--version', 'it', '--native', join(backend, '../dist/native')],
        { stdio: 'pipe' },
      );
  }, 600_000); // Includes the cold Rust release build on clean macOS runners.
  test('invalid upgrade offers and non-SSH requests cannot publish a listener', async () => {
    const h = tempHome();
    const session = h.session('hub-test', '127.0.0.1 50000 127.0.0.1 22');
    const local = h.session('hub-local');
    const refusalCode = async (hdr: Header, source = session): Promise<string | undefined> => {
      try {
        await source.request(hdr);
      } catch (e) {
        if (e instanceof AgentError) return e.reply?.code;
        throw e;
      }
      throw new Error('expected refusal');
    };

    try {
      expect(await refusalCode({ op: Op.TransportUpgrade })).toBe('bad_params');
      expect(
        await refusalCode({
          op: Op.TransportUpgrade,
          transport_upgrade: { protocol: 'sctp' as 'quic', client_spki_sha256: 'a'.repeat(64), token: 'b'.repeat(64) },
        }),
      ).toBe('unsupported');
      expect(
        await refusalCode({
          op: Op.TransportUpgrade,
          transport_upgrade: { protocol: 'quic', client_spki_sha256: 'not-hex', token: 'b'.repeat(64) },
        }),
      ).toBe('bad_params');
      expect(
        await refusalCode({
          op: Op.TransportUpgrade,
          transport_upgrade: { protocol: 'quic', client_spki_sha256: 'a'.repeat(64), token: 'short' },
        }),
      ).toBe('bad_params');
      expect(
        await refusalCode(
          {
            op: Op.TransportUpgrade,
            transport_upgrade: { protocol: 'quic', client_spki_sha256: 'a'.repeat(64), token: 'b'.repeat(64) },
          },
          local,
        ),
      ).toBe('unsupported');
    } finally {
      h.remove();
    }
  }, 30_000);

  test('upgrades real Machine + Agent from Yamux to in-process Rust QUIC over UDP and runs Op.Hello/Op.FsStat', async () => {
    const h = tempHome();
    writeFileSync(join(h.home, 'hello.txt'), 'hello-quic!');

    const initialYamux = h.session('hub-quic-e2e', '127.0.0.1 55000 127.0.0.1 22');

    const states: State[] = [];
    const machine = new Machine(sshSpec('loopback', '127.0.0.1'), {
      dial: async () => ({ session: initialYamux, platform: `${process.platform}/${process.arch}` }),
      logger: discard,
      publish: (st) => void states.push(st),
      streams: () => undefined,
      localSupported: true,
      timing: { drainGraceMs: 80 },
    });

    const ac = new AbortController();
    const runDone = machine.run(ac.signal);

    try {
      await waitFor('machine ready on yamux', () => machine.ready, 20_000);
      expect(machine.state().status).toBe('ready');
      expect(machine.state().transport).toBe('yamux');
      expect(machine.sshConnection).toBe('127.0.0.1 55000 127.0.0.1 22');

      const host = resolveQuicHost(machine.spec(), machine.sshConnection);
      expect(host).toBe('127.0.0.1');

      states.length = 0;
      const quicSession = await tryUpgradeToQuic(machine.live(), {
        host: host!,
        connectTimeoutMs: 5_000,
        acceptTimeoutMs: 5_000,
        logger: discard,
        signal: ac.signal,
      });
      expect(quicSession).not.toBeNull();
      expect(quicSession!.transport).toBe('quic');

      expect(machine.upgradeSession(quicSession!)).toBe(true);
      expect(machine.ready).toBe(true);
      expect(machine.state().transport).toBe('quic');

      // Wait for the superseded Yamux session to drain and close; machine must remain ready on QUIC.
      await initialYamux.done();
      expect(machine.ready).toBe(true);
      expect(machine.state().transport).toBe('quic');
      expect(states.length).toBeGreaterThanOrEqual(1);
      expect(states.every((s) => s.status === 'ready')).toBe(true);

      // Real Op.Hello over upgraded QUIC session.
      const helloRep = await machine.request({ op: Op.Hello });
      expect(helloRep.ok).toBe(true);
      expect(helloRep.info?.home).toBe(h.home);
      expect(helloRep.ssh).toBe('127.0.0.1 55000 127.0.0.1 22');

      // Real Op.FsStat over upgraded QUIC session.
      const statRep = await machine.request({ op: Op.FsStat, path: '~/hello.txt' });
      expect(statRep.ok).toBe(true);
      expect(statRep.stat?.name).toBe('hello.txt');
      expect(statRep.stat?.size).toBe(11);
      expect(statRep.stat?.is_dir).toBe(false);

      // A replacement host must rebind the existing QUIC connection.
      execFileSync(core, ['node', 'restart-host', '--instance', 'dev'], {
        env: { ...process.env, HOME: h.home, XDG_RUNTIME_DIR: undefined },
        cwd: h.home,
        timeout: 20000,
      });
      expect((await machine.request({ op: Op.Hello })).info?.home).toBe(h.home);
      expect(machine.state().transport).toBe('quic');
    } finally {
      ac.abort();
      await runDone;
      h.remove();
    }
  }, 30_000);

  test('Machines manager asynchronously upgrades SSH machine via upgradeTransport hook without blocking ready', async () => {
    const h = tempHome();

    const yamuxSession = h.session('hub-mgr', '127.0.0.1 55100 127.0.0.1 22');

    const mg = new Machines({
      specs: [sshSpec('auto-quic', '127.0.0.1')],
      registry: Registry.memory(),
      logger: discard,
      dial: async () => ({ session: yamuxSession, platform: `${process.platform}/${process.arch}` }),
      timing: { drainGraceMs: 80 },
      upgradeTransport: async (spec, session, sshConn, signal) => {
        const host = resolveQuicHost(spec, sshConn);
        if (!host) return null;
        return tryUpgradeToQuic(session, { host, connectTimeoutMs: 5_000, acceptTimeoutMs: 5_000, logger: discard, signal });
      },
    });

    const stop = running(mg);
    try {
      const m = mg.must('auto-quic');
      await waitFor('machine upgraded to quic via manager hook', () => m.ready && m.state().transport === 'quic', 20_000);
      const rep = await m.request({ op: Op.Hello });
      expect(rep.ok).toBe(true);
      expect(rep.info?.home).toBe(h.home);
    } finally {
      await stop();
      h.remove();
    }
  }, 30_000);

  test('silently falls back to SSH+Yamux when UDP target is unreachable or blackholed with zero disruption', async () => {
    const h = tempHome();
    writeFileSync(join(h.home, 'stay-yamux.txt'), 'still-alive');

    const yamuxSession = h.session('hub-fallback', '127.0.0.1 55200 127.0.0.1 22');

    const machine = new Machine(sshSpec('blocked', '127.0.0.1'), {
      dial: async () => ({ session: yamuxSession, platform: `${process.platform}/${process.arch}` }),
      logger: discard,
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
    });

    // Local UDP blackhole socket: accepts UDP datagrams and never replies.
    const blackhole = createSocket('udp4');
    await new Promise<void>((resolve) => blackhole.bind(0, '127.0.0.1', resolve));
    const blackholePort = blackhole.address().port;

    const ac = new AbortController();
    const runDone = machine.run(ac.signal);

    const redirectPort = (real: Session, udpPort: number): Session =>
      ({
        get closed() {
          return real.closed;
        },
        request: async (hdr: Header, opts?: Parameters<Session['request']>[1]): Promise<Reply> => {
          const rep = await real.request(hdr, opts);
          if (hdr.op === Op.TransportUpgrade && rep.transport_upgrade) {
            return { ...rep, transport_upgrade: { ...rep.transport_upgrade, udp_port: udpPort } };
          }
          return rep;
        },
      }) as unknown as Session;

    try {
      await waitFor('machine ready on yamux', () => machine.ready, 20_000);
      expect(machine.state().transport).toBe('yamux');

      // 1. Silent-drop blackholed UDP port: times out cleanly and returns null.
      const t0 = performance.now();
      const blackholed = await tryUpgradeToQuic(redirectPort(machine.live(), blackholePort), {
        host: '127.0.0.1',
        connectTimeoutMs: 1_200,
        acceptTimeoutMs: 1_000,
        logger: discard,
        signal: ac.signal,
      });
      const elapsedBlackhole = performance.now() - t0;
      expect(blackholed).toBeNull();
      expect(elapsedBlackhole).toBeLessThan(3_000);

      // 2. Closed/unreachable port 127.0.0.1:1: fails cleanly and returns null.
      const t1 = performance.now();
      const refused = await tryUpgradeToQuic(redirectPort(machine.live(), 1), {
        host: '127.0.0.1',
        connectTimeoutMs: 1_200,
        acceptTimeoutMs: 1_000,
        logger: discard,
        signal: ac.signal,
      });
      const elapsedRefused = performance.now() - t1;
      expect(refused).toBeNull();
      expect(elapsedRefused).toBeLessThan(3_000);

      // Machine stayed ready on Yamux with zero disruption and still serves live ops.
      expect(machine.ready).toBe(true);
      expect(machine.state().transport).toBe('yamux');
      const helloRep = await machine.request({ op: Op.Hello });
      expect(helloRep.ok).toBe(true);
      const statRep = await machine.request({ op: Op.FsStat, path: '~/stay-yamux.txt' });
      expect(statRep.ok).toBe(true);
      expect(statRep.stat?.size).toBe(11);
    } finally {
      blackhole.close();
      ac.abort();
      await runDone;
      h.remove();
    }
  }, 30_000);

  test('a listener whose certificate is not the one pinned is refused; the machine stays on yamux', async () => {
    const h = tempHome();
    const yamuxSession = h.session('hub-pin', '127.0.0.1 55300 127.0.0.1 22');
    const machine = new Machine(sshSpec('pinned', '127.0.0.1'), {
      dial: async () => ({ session: yamuxSession, platform: `${process.platform}/${process.arch}` }),
      logger: discard,
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
    });
    const ac = new AbortController();
    const runDone = machine.run(ac.signal);
    const otherPin = (real: Session): Session =>
      ({
        get closed() {
          return real.closed;
        },
        request: async (hdr: Header, opts?: Parameters<Session['request']>[1]): Promise<Reply> => {
          const rep = await real.request(hdr, opts);
          if (hdr.op === Op.TransportUpgrade && rep.transport_upgrade)
            return { ...rep, transport_upgrade: { ...rep.transport_upgrade, server_spki_sha256: '0'.repeat(64) } };
          return rep;
        },
      }) as unknown as Session;
    try {
      await waitFor('machine ready on yamux', () => machine.ready, 20_000);
      const refused = await tryUpgradeToQuic(otherPin(machine.live()), {
        host: '127.0.0.1',
        connectTimeoutMs: 2_000,
        acceptTimeoutMs: 1_500,
        logger: discard,
        signal: ac.signal,
      });
      expect(refused).toBeNull();
      expect(machine.state().transport).toBe('yamux');
      expect((await machine.request({ op: Op.Hello })).ok).toBe(true);
    } finally {
      ac.abort();
      await runDone;
      h.remove();
    }
  }, 30_000);

  test('when the QUIC session drops after upgrade, the machine reconnects cleanly over ssh on yamux', async () => {
    const h = tempHome();
    let dials = 0;
    const dial = async () => {
      dials++;
      return { session: h.session(`hub-drop-${dials}`, '127.0.0.1 55400 127.0.0.1 22'), platform: `${process.platform}/${process.arch}` };
    };
    const machine = new Machine(sshSpec('drop', '127.0.0.1'), {
      dial,
      logger: discard,
      publish: () => {},
      streams: () => undefined,
      localSupported: true,
      timing: { drainGraceMs: 80, backoffMinMs: 50, backoffMaxMs: 200 },
    });
    const ac = new AbortController();
    const runDone = machine.run(ac.signal);
    try {
      await waitFor('machine ready on yamux', () => machine.ready, 20_000);
      const quicSession = await tryUpgradeToQuic(machine.live(), {
        host: '127.0.0.1',
        connectTimeoutMs: 5_000,
        acceptTimeoutMs: 5_000,
        logger: discard,
        signal: ac.signal,
      });
      expect(quicSession).not.toBeNull();
      expect(machine.upgradeSession(quicSession!)).toBe(true);
      await waitFor('machine on quic', () => machine.state().transport === 'quic');
      expect((await machine.request({ op: Op.Hello })).ok).toBe(true);
      quicSession!.close();
      await waitFor('machine back on yamux', () => machine.ready && machine.state().transport === 'yamux' && dials >= 2, 10_000);
      expect((await machine.request({ op: Op.Hello })).ok).toBe(true);
    } finally {
      ac.abort();
      await runDone;
      h.remove();
    }
  }, 30_000);
});
