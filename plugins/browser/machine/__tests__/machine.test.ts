import { afterEach, describe, expect, test } from 'bun:test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createTLSServer } from 'node:tls';
import { HOLDER_BIN } from '../../../../backend/shared/lib/brand.ts';
import type { Fail } from '../../../../backend/shared/lib/fail.ts';
import { Op } from '../../../../backend/shared/proto/agentproto/index.ts';
import { closeStream } from '../../../../backend/shared/proto/yamux.ts';
import { call, open } from '../../../../backend/kernel/agent.ts';
import { AgentError } from '../../../../backend/kernel/machines/transport/session.ts';
import { rig, machineOf, until, type Rig } from '../../../../backend/machine/testing.ts';
import { browserMachine, proxyReachable } from '../index.ts';
import { MAX_PORTS, MAX_PROCS, listeners, parseLsof, processes, reachable, tidy } from '../listening.ts';
import { browserProtocol, MAX_PROBE_PORTS } from '../../protocol.ts';

let r: Rig | undefined;
const servers: Server[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) s.close();
  for (const c of children.splice(0)) {
    try {
      c.kill('SIGKILL');
    } catch {
      // exited
    }
  }
  await r?.close();
  r = undefined;
});

function tryListen(srv: Server, port: number, host: string): Promise<number> {
  return new Promise<number>((res, rej) => {
    const onError = (err: Error) => rej(err);
    srv.once('error', onError);
    srv.listen(port, host, () => {
      srv.off('error', onError);
      res((srv.address() as AddressInfo).port);
    });
  });
}

function closeServer(srv: Server): Promise<void> {
  return new Promise((res) => srv.close(() => res()));
}

/** True when a loopback TCP connection to host:port is refused immediately. */
function loopbackRefused(host: string, port: number): Promise<boolean> {
  return new Promise((res) => {
    const sock = connect({ host, port });
    sock.once('connect', () => {
      sock.destroy();
      res(false);
    });
    sock.once('error', () => {
      sock.destroy();
      res(true);
    });
  });
}

/** Binds a TCP server on an ephemeral loopback port. When host is '::1',
 * reserves a port that is free on 127.0.0.1 and verifies 127.0.0.1 refuses
 * connections after releasing the probe, so dial/probe (which try 127.0.0.1
 * before ::1) deterministically fall back to our ::1 listener even when
 * concurrent tests hold IPv4 or dual-stack wildcard listeners. */
async function bindLoopback(makeServer: () => Server, host: string): Promise<number | null> {
  if (host !== '::1') {
    const srv = makeServer();
    try {
      const port = await tryListen(srv, 0, host);
      servers.push(srv);
      return port;
    } catch {
      return null;
    }
  }

  for (let attempt = 0; attempt < 32; attempt++) {
    const probe = createServer();
    let port: number;
    try {
      port = await tryListen(probe, 0, '127.0.0.1');
    } catch {
      return null;
    }

    const srv = makeServer();
    try {
      await tryListen(srv, port, '::1');
    } catch (e) {
      await closeServer(probe);
      if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') continue;
      return null; // host without IPv6 loopback
    }

    await closeServer(probe);
    // BSD/macOS SO_REUSEADDR lets a specific address bind alongside an existing
    // dual-stack wildcard (:: or 0.0.0.0) socket on the same port; verify
    // 127.0.0.1 actually refuses connections before accepting this port.
    if (await loopbackRefused('127.0.0.1', port)) {
      servers.push(srv);
      return port;
    }
    await closeServer(srv);
  }
  throw new Error('could not allocate a ::1 loopback port with 127.0.0.1 refused');
}

/** A service on a loopback address that answers each line with "got: "
 * and the line; its port, or null when the host has no such address. */
async function service(host: string, onConn?: (c: Socket) => void): Promise<number | null> {
  return bindLoopback(
    () =>
      createServer((c) => {
        c.on('error', () => {});
        onConn?.(c);
        let buf = '';
        c.on('data', (d) => {
          buf += d.toString();
          for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
            c.write(`got: ${buf.slice(0, i)}\n`);
            buf = buf.slice(i + 1);
          }
        });
      }),
    host,
  );
}

async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 32; attempt++) {
    const probe = createServer();
    const port = await tryListen(probe, 0, '127.0.0.1');
    await closeServer(probe);
    if ((await loopbackRefused('127.0.0.1', port)) && (await loopbackRefused('::1', port))) return port;
  }
  throw new Error('could not allocate a free loopback port');
}

describe('dial', () => {
  test('a service can finish its greeting and still receive the hub reply', async () => {
    const reply = Promise.withResolvers<string>();
    const port = await bindLoopback(
      () =>
        createServer({ allowHalfOpen: true }, (c) => {
          let data = '';
          c.on('data', (chunk) => {
            data += chunk;
          });
          c.on('end', () => reply.resolve(data));
          c.end('hello');
        }),
      '127.0.0.1',
    );
    r = await rig({ features: [browserMachine()] });
    const { conn } = await open(machineOf(r.session), browserProtocol, 'dial', { port: port! });
    expect(await conn.reader.chunk()).toEqual(Buffer.from('hello'));
    expect(await conn.reader.chunk()).toBeNull();
    conn.stream.end('reply');
    expect(await reply.promise).toBe('reply');
  });

  for (const host of ['127.0.0.1', '::1'])
    test(`connects the stream to a service on ${host} and carries bytes both ways until the hub closes it`, async () => {
      let accepted = 0;
      const port = await service(host, () => {
        accepted++;
      });
      if (port === null) return; // no such address here
      if (host === '::1') expect(await loopbackRefused('127.0.0.1', port)).toBe(true);
      r = await rig({ features: [browserMachine()] });
      const { conn } = await open(machineOf(r.session), browserProtocol, 'dial', { port });
      for (const text of ['one', 'two']) {
        conn.stream.write(`${text}\n`);
        expect(await conn.reader.line(100)).toBe(`got: ${text}`);
      }
      expect(accepted).toBe(1);
      conn.reader.release();
      closeStream(conn.stream);
      expect((await r.session.request({ op: Op.Logs })).ok).toBe(true);
    });

  test('the stream ends when the service does, and when the agent stops', async () => {
    const accepted: Socket[] = [];
    const port = (await service('127.0.0.1', (c) => accepted.push(c)))!;
    r = await rig({ features: [browserMachine()] });
    let { conn } = await open(machineOf(r.session), browserProtocol, 'dial', { port });
    await until(() => accepted.length === 1, 'the service to accept');
    accepted[0].destroy();
    expect(await conn.reader.chunk()).toBeNull();

    ({ conn } = await open(machineOf(r.session), browserProtocol, 'dial', { port }));
    await until(() => accepted.length === 2, 'the service to accept');
    const ended = new Promise((res) => accepted[1].once('close', res));
    await r.agent.close();
    await ended;
    expect(await conn.reader.chunk().catch(() => null)).toBeNull();
  });

  test('a port nobody listens on, and what is no port, are refused with a code and nothing is carried', async () => {
    const free = await freePort();
    r = await rig({ features: [browserMachine({ dialMs: 2000 })] });
    const codeOf = async (params: unknown) => {
      try {
        await r!.session.request({ op: Op.Plugin, plugin: 'browser', action: 'dial', transfer: 'loopback', params });
      } catch (e) {
        return (e as AgentError).reply?.code;
      }
      return 'ok';
    };
    expect(await codeOf({ port: free })).toBe('refused');
    for (const p of [{ port: 0 }, { port: 65536 }, { port: -1 }, {}, { port: '80' }]) expect(await codeOf(p)).toBe('bad_params');
    const err = await call(machineOf(r.session), browserProtocol, 'dial', { port: free }).catch((e) => e as Fail);
    expect(err.code).toBe('refused');
  });
});

describe('connect', () => {
  test('resolves the host on the machine and carries bytes; the next address serves when the first does not', async () => {
    const srv = createServer((c) => void c.on('error', () => {}).on('data', (d) => c.write('echo ' + d)));
    const port = await tryListen(srv, 0, '127.0.0.1');
    servers.push(srv);
    const asked: string[] = [];
    r = await rig({
      features: [
        browserMachine({
          resolve: async (host) => (asked.push(host), ['::1', '127.0.0.1']),
          reachable: () => true,
        }),
      ],
    });
    const { conn } = await open(machineOf(r.session), browserProtocol, 'connect', { host: 'service.corp', port });
    const body = conn.reader.release();
    conn.stream.write('hi');
    const [first] = (await once(body, 'data')) as [Buffer];
    expect([first.toString(), asked]).toEqual(['echo hi', ['service.corp']]);
    closeStream(conn.stream);
  });

  test("names that lead to the machine's own loopback or nowhere are refused", async () => {
    const srv = createServer();
    const port = await tryListen(srv, 0, '127.0.0.1');
    servers.push(srv);
    let hits = 0;
    srv.on('connection', () => hits++);
    r = await rig({
      features: [
        browserMachine({
          resolve: async (host) => {
            if (host === 'nowhere.corp') throw new Error('ENOTFOUND');
            return ['127.0.0.1', '::ffff:127.0.0.1'];
          },
        }),
      ],
    });
    for (const host of ['rebound.corp', 'nowhere.corp']) {
      const e = await open(machineOf(r.session), browserProtocol, 'connect', { host, port }).catch((e: unknown) => e);
      expect((e as Fail).code).toBe('refused');
    }
    expect(hits).toBe(0);
    const reached = (a: string) => proxyReachable(a);
    expect(['10.0.0.5', '8.8.8.8', 'fd00::5', '2001:db8::1'].every(reached)).toBe(true);
    expect(['127.9.9.9', '0.0.0.0', '169.254.169.254', '::', '::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:7f00:1'].some(reached)).toBe(
      false,
    );
  });
});

describe('listening', () => {
  test('sorted, one entry per port (the one naming its program), no number that is no port, bounded', () => {
    expect(
      tidy([
        { port: 8080 },
        { port: 3000, process: 'node' },
        { port: 8080, process: 'python3' },
        { port: 3000 },
        { port: 0 },
        { port: 70000 },
        { port: -1 },
      ]),
    ).toEqual([
      { port: 3000, process: 'node' },
      { port: 8080, process: 'python3' },
    ]);
    const many = Array.from({ length: MAX_PORTS + 50 }, (_, i) => ({ port: MAX_PORTS + 50 - i }));
    const got = tidy(many);
    expect(got).toHaveLength(MAX_PORTS);
    expect(got[0].port).toBe(1);
    expect(got[MAX_PORTS - 1].port).toBe(MAX_PORTS);
    expect(tidy([])).toEqual([]);
  });

  test("the machine's ports include a service of the test, where the system's list can be read", async () => {
    const port = (await service('127.0.0.1'))!;
    r = await rig({ features: [browserMachine()] });
    const { ports } = await call(machineOf(r.session), browserProtocol, 'listening', {});
    expect(ports.map((p) => p.port)).toContain(port);
    const found = ports.find((p) => p.port === port);
    expect(found?.process?.length).toBeGreaterThan(0);
    expect(found?.pid).toBe(process.pid);
  });

  // The kernel's tables as /proc/net/tcp and tcp6 print them on a
  // little-endian machine.
  const PROC_TCP = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 11111 1 0000000000000000 100 0 0 10 0
   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 22222 1 0000000000000000 100 0 0 10 0
   2: 3500007F:0035 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 33333 1 0000000000000000 100 0 0 10 0
   3: 0F02000A:2382 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 44444 1 0000000000000000 100 0 0 10 0
   4: 0100007F:1538 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 55555 1 0000000000000000 100 0 0 10 0
   5: 0100007F:C350 0100007F:0BB8 01 00000000:00000000 00:00000000 00000000  1000        0 66666 1 0000000000000000 20 4 30 10 -1
   6: 0100007F:ZZZZ 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 77777 1 0000000000000000 100 0 0 10 0
   7: 0100007F0BB8 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 88888 1 0000000000000000 100 0 0 10 0
   8: 0100007F:0BB9 00000000:0000 0A
`;
  const PROC_TCP6 = `  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000000000000000000001000000:1451 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12121 1 0000000000000000 100 0 0 10 0
   1: 00000000000000000000000000000000:2328 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 23232 1 0000000000000000 100 0 0 10 0
   2: 0000000000000000FFFF00000100007F:2710 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 34343 1 0000000000000000 100 0 0 10 0
   3: 000080FE00000000FF005452FE563412:1F91 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 45454 1 0000000000000000 100 0 0 10 0
   4: 0000000000000000FFFF00000F02000A:1F92 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 56565 1 0000000000000000 100 0 0 10 0
`;

  test("the user's listening sockets a dial to loopback reaches, from the kernel's tables", () => {
    const got = new Map<string, number>();
    listeners(PROC_TCP, '1000', got);
    listeners(PROC_TCP6, '1000', got);
    expect(Object.fromEntries(got)).toEqual({ '11111': 3000, '22222': 8080, '33333': 53, '12121': 5201, '23232': 9000, '34343': 10000 });
    const root = new Map<string, number>();
    listeners(PROC_TCP, '0', root);
    expect(Object.fromEntries(root)).toEqual({ '55555': 5432 });
    const none = new Map<string, number>();
    listeners('', '1000', none);
    listeners(PROC_TCP.split('\n')[0] + '\n', '1000', none);
    expect(none.size).toBe(0);
  });

  test("the programs holding the sockets, from the user's processes' descriptors, read no further than their bound", async () => {
    // A /proc of a process of the user's holding socket 111 (as its fd 3).
    const root = mkdtempSync(join(tmpdir(), 'veldr-proc-'));
    try {
      mkdirSync(join(root, '100', 'fd'), { recursive: true });
      symlinkSync('/dev/null', join(root, '100', 'fd', '0'));
      symlinkSync('socket:[111]', join(root, '100', 'fd', '3'));
      writeFileSync(join(root, '100', 'comm'), 'srv\n');
      mkdirSync(join(root, 'self'));
      const none = new AbortController().signal;
      const uid = process.getuid!();
      expect(Object.fromEntries(await processes(new Map([['111', 8080]]), none, uid, { root }))).toEqual({
        '111': { process: 'srv', pid: 100 },
      });
      // Not the user's: not looked at.
      expect((await processes(new Map([['111', 8080]]), none, uid + 1, { root })).size).toBe(0);

      // Descriptors made up as they are read: no more than are left to
      // look at, and none of another process once none are.
      mkdirSync(join(root, '101', 'fd'), { recursive: true });
      const asked: Array<[string, number]> = [];
      const list = async (dir: string, max: number) => {
        asked.push([dir, max]);
        if (dir === root) return ['100', '101'].map((name) => ({ name, kind: 'dir' as const }));
        return Array.from({ length: max }, (_, i) => ({ name: String(i + 10), kind: 'link' as const }));
      };
      await processes(new Map([['999', 1]]), none, uid, { root, list, maxFds: 50 });
      expect(asked).toEqual([
        [root, MAX_PROCS],
        [`${root}/100/fd`, 50],
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('the addresses a dial to loopback reaches', () => {
    const want: Record<string, boolean> = {
      '0100007F': true, // 127.0.0.1
      '0101007F': true, // 127.0.1.1
      '00000000': true, // 0.0.0.0
      '0F02000A': false, // 10.0.2.15
      '0100A8C0': false, // 192.168.0.1
      '00000000000000000000000001000000': true, // ::1
      '00000000000000000000000000000000': true, // ::
      '0000000000000000FFFF00000100007F': true, // ::ffff:127.0.0.1
      '000080FE00000000FF005452FE563412': false, // fe80::...
      B80D0120000000000000000001000000: false, // 2001:db8::1
      '': false,
      '0100007': false,
      xyz: false,
      '0100007F00': false,
    };
    for (const [addr, w] of Object.entries(want)) expect([addr, reachable(addr)]).toEqual([addr, w]);
  });

  test("lsof's fields on macOS", () => {
    expect(
      parseLsof(
        'p1\ncnode\nn127.0.0.1:3000\nn*:8080\nn10.0.0.2:9000\np2\ncpython3\nn[::1]:5000\nn[fe80::1]:5001\nn[::ffff:127.0.0.1]:5002\nnbad\n',
      ),
    ).toEqual([
      { port: 3000, process: 'node' },
      { port: 8080, process: 'node' },
      { port: 5000, process: 'python3', pid: 2 },
      { port: 5002, process: 'python3', pid: 2 },
    ]);
    // The process of each port, kept with its program by tidy.
    expect(tidy(parseLsof('p4242\ncvite\nn*:5173\npx\ncodd\nn*:5174\n'))).toEqual([
      { port: 5173, process: 'vite', pid: 4242 },
      { port: 5174, process: 'odd' },
    ]);
  });
});

describe('stop', () => {
  test('ends only the process a new look finds on the port, never the node or its parent', async () => {
    let listed = [{ port: 3000, process: 'vite', pid: 4242 }, { port: 3001, process: 'node', pid: 77 }, { port: 3002 }];
    const ended: number[] = [];
    let fail: string | undefined;
    r = await rig({
      features: [
        browserMachine({
          listPorts: async () => listed,
          own: [77],
          terminate: (pid) => {
            if (fail) throw Object.assign(new Error(fail), { code: fail });
            ended.push(pid);
          },
        }),
      ],
    });
    const m = machineOf(r.session);
    const refused = async (params: { port: number; pid: number }) =>
      ((await call(m, browserProtocol, 'stop', params).catch((e: unknown) => e)) as Fail).code;

    expect(await call(m, browserProtocol, 'stop', { port: 3000, pid: 4242 })).toEqual({ pid: 4242, process: 'vite' });
    expect(ended).toEqual([4242]);
    // Nothing known on the port, another process than the page saw, the node's own.
    expect(await refused({ port: 3002, pid: 9 })).toBe('not_found');
    expect(await refused({ port: 4000, pid: 9 })).toBe('not_found');
    expect(await refused({ port: 3000, pid: 4243 })).toBe('stale');
    expect(await refused({ port: 3001, pid: 77 })).toBe('invalid_pid');
    // What the system says of the signal.
    fail = 'ESRCH';
    expect(await refused({ port: 3000, pid: 4242 })).toBe('not_found');
    fail = 'EPERM';
    expect(await refused({ port: 3000, pid: 4242 })).toBe('permission_denied');
    expect(ended).toEqual([4242]);
    // The look is a new one each time, not the cached list.
    fail = undefined;
    listed = [{ port: 3000, process: 'vite', pid: 5000 }];
    expect(await refused({ port: 3000, pid: 4242 })).toBe('stale');
  });

  test.skipIf(!process.env.EXTENDED_TESTS || process.platform === 'win32')(
    'stops a real listening child process discovered by OS port listing',
    async () => {
      const script = `
      const net = require('node:net');
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        process.stdout.write(JSON.stringify({ port: s.address().port, pid: process.pid }) + '\\n');
      });
    `;
      const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
      children.push(child);
      let exited = false;
      child.once('exit', () => {
        exited = true;
      });
      const line = await new Promise<string>((resolve, reject) => {
        let buf = '';
        child.stdout!.on('data', (chunk: Buffer) => {
          buf += chunk.toString();
          const nl = buf.indexOf('\n');
          if (nl >= 0) resolve(buf.slice(0, nl));
        });
        child.once('exit', (code) => reject(new Error(`child exited early: ${code}`)));
      });
      const info = JSON.parse(line) as { port: number; pid: number };
      r = await rig({ features: [browserMachine()] });
      const m = machineOf(r.session);
      const { ports } = await call(m, browserProtocol, 'listening', {});
      const found = ports.find((p) => p.port === info.port);
      expect(found?.pid).toBe(info.pid);
      const stopped = await call(m, browserProtocol, 'stop', { port: info.port, pid: info.pid });
      expect(stopped.pid).toBe(info.pid);
      await until(() => exited, 'child to exit', 5000);
      // Confirm the port refuses connections once the child has exited.
      const closed = await new Promise<boolean>((resolve) => {
        const sock = connect({ host: '127.0.0.1', port: info.port });
        sock.once('connect', () => {
          sock.destroy();
          resolve(false);
        });
        sock.once('error', () => resolve(true));
      });
      expect(closed).toBe(true);
    },
  );
});

// Self-signed ECDSA P-256 test certificate for loopback TLS probe tests.
const TEST_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg+mfAimGL9gAs1cJB
IDdThXsI674i+c8M2UOd+6CoNqehRANCAAQQCcVtTHr0L43Fs9iqWAXt4pNdeRhe
p8zqA7rn4M+oyHQOHTqOFyyUt70EXLtdJXkWYYENtGylbKH+BqeT3C56
-----END PRIVATE KEY-----`;

const TEST_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIBfDCCASOgAwIBAgIUdE3R4dXLhU78HhungskTdm2Fc68wCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTEzMDE2MTEyNFoXDTM2MTEyNzE2
MTEyNFowFDESMBAGA1UEAwwJbG9jYWxob3N0MFkwEwYHKoZIzj0CAQYIKoZIzj0D
AQcDQgAEEAnFbUx69C+NxbPYqlgF7eKTXXkYXqfM6gO65+DPqMh0Dh06jhcslLe9
BFy7XSV5FmGBDbRspWyh/gank9wueqNTMFEwHQYDVR0OBBYEFOebcDzGSsN+/nML
GbeAghdsTduyMB8GA1UdIwQYMBaAFOebcDzGSsN+/nMLGbeAghdsTduyMA8GA1Ud
EwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIgfV0wpYt/oIwcwtPN3ezocSqV
YCrn2cbrbRoO9PhN5IoCID1vRk/GArdALveY1if2uQ4EgdGmpQciEe6CuGdZmC0F
-----END CERTIFICATE-----`;

async function rawServer(handler: (c: Socket) => void, host = '127.0.0.1'): Promise<number | null> {
  return bindLoopback(
    () =>
      createServer((c) => {
        c.on('error', () => {});
        handler(c);
      }),
    host,
  );
}

describe('probe', () => {
  test('detects server banner, HTTP (GET with Host, 512 B cap), self-signed TLS, non-HTTP TCP, and silent timeouts', async () => {
    // 1. Server-initiated banner (e.g. SSH): must NOT receive HTTP probe.
    let bannerGotInput = false;
    const bannerPort = (await rawServer((c) => {
      c.write('SSH-2.0-OpenSSH_9.0\r\n');
      c.on('data', () => {
        bannerGotInput = true;
      });
    }))!;

    // 2. Plain HTTP server: records the exact request sent by probe.
    let httpReceived = '';
    const httpPort = (await rawServer((c) => {
      c.on('data', (d) => {
        httpReceived += d.toString('latin1');
        if (httpReceived.includes('\r\n\r\n')) {
          c.end('HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n');
        }
      });
    }))!;

    // 3. Large HTTP response (> 512 bytes) still classified cleanly without over-reading.
    const bigHttpPort = (await rawServer((c) => {
      c.once('data', () => {
        c.write('HTTP/1.0 200 OK\r\nX-Pad: ' + 'A'.repeat(16_384) + '\r\n\r\n');
      });
    }))!;

    // 4. Self-signed TLS server (HTTPS).
    const tlsSrv = createTLSServer({ key: TEST_TLS_KEY, cert: TEST_TLS_CERT }, (c) => {
      c.on('error', () => {});
      c.end();
    });
    await new Promise<void>((res) => tlsSrv.listen(0, '127.0.0.1', () => res()));
    servers.push(tlsSrv);
    const tlsPort = (tlsSrv.address() as AddressInfo).port;

    // 5. Non-HTTP, non-TLS request/response protocol (like Redis).
    const redisPort = (await rawServer((c) => {
      c.once('data', () => {
        c.end("-ERR unknown command 'HEAD'\r\n");
      });
    }))!;

    // 6. Silent blackhole TCP server (times out -> unknown).
    const silentPort = (await rawServer((_c) => {
      // keep open and never reply
    }))!;

    // 7. Unlisted listening port: must NEVER be dialed by probe.
    let unlistedDialed = false;
    const unlistedPort = (await rawServer((c) => {
      unlistedDialed = true;
      c.end('HTTP/1.1 200 OK\r\n\r\n');
    }))!;

    const listedPorts = [bannerPort, httpPort, bigHttpPort, tlsPort, redisPort, silentPort];
    r = await rig({
      features: [
        browserMachine({
          listPorts: async () => listedPorts.map((port) => ({ port })),
          probeBannerMs: 40,
          probePortMs: 200,
          probeTotalMs: 3_000,
        }),
      ],
    });

    const { results } = await call(machineOf(r.session), browserProtocol, 'probe', {
      ports: [...listedPorts, unlistedPort],
    });
    const byPort = Object.fromEntries(results.map((x) => [x.port, x.protocol]));
    expect(byPort).toEqual({
      [bannerPort]: 'other',
      [httpPort]: 'http',
      [bigHttpPort]: 'http',
      [tlsPort]: 'https',
      [redisPort]: 'other',
      [silentPort]: 'unknown',
    });
    expect(unlistedPort in byPort).toBe(false);
    expect(unlistedDialed).toBe(false);
    expect(bannerGotInput).toBe(false);
    // Exact HTTP probe request: GET / HTTP/1.0 with Host and Connection: close.
    expect(httpReceived).toBe('GET / HTTP/1.0\r\nHost: localhost\r\nConnection: close\r\n\r\n');
  });

  test('never dials ports owned by Claude IDE locks, coding agents, semver claude binaries, or MCP runtimes', async () => {
    const dialed = new Set<number>();
    const makeTrap = async () =>
      (await rawServer((c) => {
        const addr = c.localPort;
        if (addr) dialed.add(addr);
        c.end('HTTP/1.1 200 OK\r\n\r\n');
      }))!;
    const ideLockPort = await makeTrap();
    const claudeBinPort = await makeTrap();
    const semverPort = await makeTrap();
    const mcpNodePort = await makeTrap();
    const ownPidPort = await makeTrap();
    const holderPort = await makeTrap();
    const normalHttpPort = (await rawServer((c) => {
      c.once('data', () => c.end('HTTP/1.1 200 OK\r\n\r\n'));
    }))!;

    r = await rig({
      features: [
        browserMachine({
          listPorts: async () => [
            { port: ideLockPort, process: 'custom', pid: 40001 },
            { port: claudeBinPort, process: 'claude', pid: 40002 },
            { port: semverPort, process: '2.1.90', pid: 40003 },
            { port: mcpNodePort, process: 'node', pid: 40004 },
            { port: ownPidPort, process: 'bun', pid: 40005 },
            { port: holderPort, process: HOLDER_BIN },
            { port: normalHttpPort, process: 'node', pid: 40006 },
          ],
          own: [40005],
          readCmdlines: async () =>
            new Map([
              [40004, 'node /usr/local/lib/node_modules/@modelcontextprotocol/server-memory/dist/index.js'],
              [40006, 'node /app/server.js'],
            ]),
          probeBannerMs: 40,
          probePortMs: 400,
          probeTotalMs: 2_000,
        }),
      ],
    });
    mkdirSync(join(r.home, '.claude', 'ide'), { recursive: true });
    writeFileSync(join(r.home, '.claude', 'ide', `${ideLockPort}.lock`), JSON.stringify({ port: ideLockPort, pid: 99999 }));

    const { results } = await call(machineOf(r.session), browserProtocol, 'probe', {
      ports: [ideLockPort, claudeBinPort, semverPort, mcpNodePort, ownPidPort, holderPort, normalHttpPort],
    });
    expect(results).toEqual([{ port: normalHttpPort, protocol: 'http' }]);
    expect([...dialed]).toEqual([]);
  });

  test('probes IPv6 ::1 loopback services', async () => {
    const http6 = await rawServer((c) => {
      c.once('data', () => c.end('HTTP/1.1 405 Method Not Allowed\r\n\r\n'));
    }, '::1');
    if (http6 === null) return; // host without IPv6 loopback
    r = await rig({
      features: [
        browserMachine({
          listPorts: async () => [{ port: http6 }],
          probeBannerMs: 40,
          probePortMs: 500,
        }),
      ],
    });
    const { results } = await call(machineOf(r.session), browserProtocol, 'probe', {});
    expect(results).toEqual([{ port: http6, protocol: 'http' }]);
  });

  test('enforces max 64 ports, concurrency limit, and total budget', async () => {
    const concurrency = 4;
    const total = 12;
    let peak = 0;
    let released = 0;
    let flushing = false;
    const batch: Socket[] = [];
    const held: number[] = [];
    const flushBatch = () => {
      flushing = false;
      for (const s of batch.splice(0)) {
        released++;
        s.end('SSH-2.0-Slow\r\n');
      }
    };
    for (let i = 0; i < total; i++) {
      const p = (await rawServer((c) => {
        batch.push(c);
        if (batch.length > peak) peak = batch.length;
        if (!flushing && batch.length >= Math.min(concurrency, total - released)) {
          flushing = true;
          setTimeout(flushBatch, 0);
        }
      }))!;
      held.push(p);
    }

    // 1. Concurrency capped at configured 4 (default 8) and max 64 ports enforced.
    // Put extraFake above held ports (or use low ports separately) so held ports
    // are inside the first 64 sorted ports.
    const extraFake = Array.from({ length: 80 }, (_, i) => 65_000 + i).filter((p) => p <= 65535);
    const padLow = Array.from({ length: 80 - extraFake.length }, (_, i) => 1 + i);
    r = await rig({
      features: [
        browserMachine({
          listPorts: async () => [...held, ...extraFake].map((port) => ({ port })),
          probeBannerMs: 1_000,
          probePortMs: 2_000,
          probeTotalMs: 5_000,
          probeConcurrency: concurrency,
        }),
      ],
    });
    const { results } = await call(machineOf(r.session), browserProtocol, 'probe', { ports: held });
    expect(results.length).toBe(held.length);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(concurrency);
    for (const p of held) {
      expect(results.find((x) => x.port === p)?.protocol).toBe('other');
    }
    await r.close();

    // Max 64 ports cap when listening list exceeds 64 entries.
    const manyPorts = [...padLow, ...extraFake].slice(0, 80);
    r = await rig({
      features: [
        browserMachine({
          listPorts: async () => manyPorts.map((port) => ({ port })),
          probeBannerMs: 5,
          probePortMs: 50,
          probeTotalMs: 2_000,
          probeConcurrency: 8,
        }),
      ],
    });
    const capped = await call(machineOf(r.session), browserProtocol, 'probe', {});
    expect(capped.results.length).toBe(MAX_PROBE_PORTS);
    await r.close();

    // 2. Total budget stops slow probes and returns 'unknown' for unfinished ports.
    const slowPorts: number[] = [];
    for (let i = 0; i < 6; i++) {
      slowPorts.push((await rawServer((_c) => {}))!);
    }
    r = await rig({
      features: [
        browserMachine({
          listPorts: async () => slowPorts.map((port) => ({ port })),
          probeBannerMs: 200,
          probePortMs: 1_500,
          probeTotalMs: 40,
          probeConcurrency: 2,
        }),
      ],
    });
    const start = Date.now();
    const bounded = await call(machineOf(r.session), browserProtocol, 'probe', { ports: slowPorts });
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1_000);
    expect(bounded.results).toEqual(slowPorts.map((port) => ({ port, protocol: 'unknown' })));
  });
});
