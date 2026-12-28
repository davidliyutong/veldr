// Exercise the desktop's own loopback port through a second user's SSH
// machine. Only ssh.sh can populate the networkless, two-user fixture.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { smokeDesktop, type DesktopProbe } from '../../backend/scripts/desktop-smoke.ts';
import { waitForResult } from '../../backend/shared/lib/wait.ts';
import { DATA_DIR_NAME } from '../../backend/shared/lib/brand.ts';
import { children, waitForLocal } from './workspace.ts';

assert.equal(process.platform, 'linux');
assert.ok(existsSync('/.dockerenv'));
assert.equal(readFileSync('/tmp/ssh-fixture', 'utf8').trim(), 'isolated');
assert.equal(process.env.HOME, '/home/probe');

const check: DesktopProbe = async (_home, request, signal, _channel, core) => {
  const call = async <T>(method: string, path: string, body?: object) => {
    const res = await request(method, path, body ? Buffer.from(JSON.stringify(body)) : undefined, [['content-type', 'application/json']]);
    const text = await res.text();
    assert.ok(res.ok, method + ' ' + path + ' ' + res.status + ' ' + text.slice(0, 120));
    return (text ? JSON.parse(text) : null) as T;
  };
  await waitForLocal(request, signal);
  await call('POST', '/api/machines', { target: '127.0.0.1', label: 'machine' });
  async function ready() {
    for (let i = 0; ; i++) {
      const list = await call<Array<{ id: string; status: string }>>('GET', '/api/machines');
      const machine = list.find((m) => m.id !== 'local');
      if (machine?.status === 'ready') return machine.id;
      if (i > 240) throw Error('machine not ready: ' + machine?.status);
      await delay(150, undefined, { signal });
    }
  }
  const machine = await ready();
  const input = Buffer.alloc((512 << 10) + 19, 0x77);
  const output = Buffer.alloc((256 << 10) + 53, 0x91);
  const target = createServer({ allowHalfOpen: true });
  target.listen(0, '127.0.0.1');
  await once(target, 'listening', { signal });
  const addr = target.address();
  assert.ok(addr && typeof addr !== 'string');
  const path = '/api/m/' + machine + '/p/browser/forwards/' + addr.port;
  const sockets = new Set<Socket>();
  try {
    const { local } = await call<{ local: number }>('PUT', path, { mode: 'manual' });
    assert.ok(local >= 1024 && local !== addr.port);
    const open = async () => {
      const accepted = once(target, 'connection', { signal });
      const client = connect({ host: '127.0.0.1', port: local });
      sockets.add(client);
      const [server] = await Promise.race([
        accepted,
        once(client, 'error', { signal }).then(() => {
          throw Error('local connection rejected');
        }),
      ]);
      const peer = server as Socket;
      sockets.add(peer);
      peer.on('error', () => {});
      return { client, peer };
    };
    const { client, peer } = await open();
    const read: Buffer[] = [],
      reply: Buffer[] = [];
    peer.on('data', (bytes) => read.push(Buffer.from(bytes)));
    peer.on('end', () => peer.end(output));
    client.on('data', (bytes) => reply.push(Buffer.from(bytes)));
    const closed = once(client, 'close', { signal });
    client.end(input);
    await closed;
    assert.ok(Buffer.concat(read).equals(input));
    assert.ok(Buffer.concat(reply).equals(output));
    let info = await core.report(true);
    while (!info.traffic.forward) {
      await delay(50, undefined, { signal });
      info = await core.report(true);
    }
    assert.equal(info.traffic.forward, input.length + output.length);
    assert.equal(info.traffic.workspaceChunks, 0);
    assert.equal(info.traffic.workspaceBinary, 0);
    assert.ok(info.nodes?.some((n) => n.traffic?.forward === info.traffic.forward));
    const dropped = async () => {
      const { client, peer } = await open();
      peer.once('end', () => peer.end());
      peer.resume();
      client.resume();
      return { closed: Promise.all([client, peer].map((s) => new Promise<void>((resolve) => s.on('close', () => resolve())))) };
    };
    const old = await dropped();
    const pid = info.workspace;
    assert.ok(pid && children(core.pid).some((c) => c.pid === pid && /(^|\/)runtime$/.test(c.exe)));
    const restored = core.nextReady(pid);
    process.kill(pid, 'SIGKILL');
    await waitForResult(Promise.all([old.closed, restored]), signal);
    assert.equal(await ready(), machine);
    for (;;) {
      const list = await call<{ forwards: { local: number }[] }>('GET', '/api/p/browser/forwards');
      if (list.forwards.some((f) => f.local === local)) break;
      await delay(100, undefined, { signal });
    }
    const next = await dropped();
    await call('DELETE', path);
    const rebound = await call<{ local: number }>('PUT', path, { mode: 'manual', local });
    assert.equal(rebound.local, local);
    await waitForResult(next.closed, signal);
    await call('DELETE', path);
    console.log(
      JSON.stringify({
        sent: input.length,
        received: output.length,
        retired: true,
        restored: true,
        traffic: info.traffic,
        nodes: info.nodes,
      }),
    );
  } finally {
    for (const socket of sockets) socket.destroy();
    target.close();
  }
};
await smokeDesktop(process.argv[2]!, undefined, check, undefined, (home, env) => {
  const ssh = join(home, '.ssh');
  mkdirSync(ssh, { mode: 0o700 });
  copyFileSync('/tmp/config', join(ssh, 'config'));
  copyFileSync('/tmp/trusted', join(ssh, 'known_hosts'));
  const base = join(home, DATA_DIR_NAME + '-dev');
  mkdirSync(base, { recursive: true, mode: 0o700 });
  copyFileSync('/tmp/trusted', join(base, 'known_hosts'));
  writeFileSync(join(home, 'ssh'), '#!/bin/sh\nexec /usr/bin/ssh -F /tmp/config "$@"\n', { mode: 0o700 });
  env.PATH = home + ':/usr/bin:/bin';
});
