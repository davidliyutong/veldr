// Bundled only against 048d92e0, never linked into a desktop package.
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { MessageChannelMain } from 'electron';
import { batchedElectronPort, openHublinkForward } from '../../backend/shared/proto/hublink/bridge.ts';
import { HubHost, stdioChild, verifyKey } from '../../desktop/src/hub.ts';
import { APP_ORIGIN, APP_HOST } from '../../desktop/src/origin.ts';
import { listenLocalLoopback, pipeSocketAndStream, RemoteForwardEntry } from '../../desktop/src/remoteForwards/loopback.ts';

export const workspaceReport = null;
export async function localProbe(core, windowProbe) {
  const home = join(process.env.HOME, 'machine');
  const env = { HOME: home, PATH: '/usr/bin:/bin', SHELL: '/bin/sh', LANG: 'C' };
  const signal = AbortSignal.timeout(45000);
  const hub = new HubHost({
    start: { origin: APP_ORIGIN, instance: 'dev', nodeInstance: 'dev', localMachineOnly: true, agentDir: home, verifyKey: verifyKey() },
    spawner: {
      fork: () => stdioChild(spawn(core, ['desktop'], { env, cwd: home }), batchedElectronPort),
      pair: () => {
        const { port1, port2 } = new MessageChannelMain();
        return [port1, port2];
      },
      port: batchedElectronPort,
    },
    lost: (err) => {
      throw err;
    },
    maxRestarts: 0,
    log: (s) => process.stderr.write(s),
  });
  try {
    await hub.start();
    for (;;) {
      const machines = await (await hub.fetch('/api/machines')).json();
      if (machines.some((m) => m.id === 'local' && m.status === 'ready')) break;
      await delay(100, undefined, { signal });
    }
    await windowProbe(
      'stdio',
      home,
      signal,
      null,
      {
        request: (req, origin) => hub.request(req, origin),
        connectChannel: ({ url }, port) =>
          hub.connect(
            {
              url,
              headers: [
                ['host', APP_HOST],
                ['upgrade', 'websocket'],
                ['connection', 'Upgrade'],
              ],
            },
            port,
          ),
      },
      false,
    );
  } finally {
    await hub.stop();
    const stopped = spawnSync(core, ['node', 'stop', '--terminal-core', '--instance', 'dev'], { env, cwd: home, timeout: 20000 });
    assert.equal(stopped.status, 0);
  }
}

// The original listener hands a node:net socket to pipeSocketAndStream.
// Count its own MuxStream callbacks and require a reply after FIN.
export async function checkForward(session, hubId, deviceId) {
  const input = Buffer.alloc((512 << 10) + 19, 0x77);
  const reply = Buffer.alloc((256 << 10) + 53, 0x91);
  const sent = [],
    received = [];
  const signal = AbortSignal.timeout(15000);
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on('data', (chunk) => sent.push(chunk));
    socket.once('end', () => socket.end(reply));
  });
  server.listen(0, '127.0.0.1');
  let entry, client;
  try {
    await once(server, 'listening', { signal });
    const { port } = server.address();
    const listener = await listenLocalLoopback(0);
    entry = new RemoteForwardEntry({ m: 'local', hubId, deviceId, port }, listener, Date.now(), { mode: 'manual' });
    const accepted = once(listener.servers[0], 'connection', { signal });
    const start = performance.now();
    client = connect(listener.local, '127.0.0.1');
    client.on('data', (chunk) => received.push(chunk));
    const closed = once(client, 'end', { signal });
    client.end(input);
    const [socket] = await accepted;
    const stream = openHublinkForward(session, 'local', port);
    entry.sockets.add(socket);
    entry.streams.add(stream);
    pipeSocketAndStream(entry, socket, stream, { now: Date.now, useEveryMs: 1000, onAutoUsed() {} });
    await closed;
    const elapsedMs = performance.now() - start;
    assert.ok(Buffer.concat(sent).equals(input));
    assert.ok(Buffer.concat(received).equals(reply));
    return { sent: input.length, received: reply.length, elapsedMs };
  } finally {
    entry?.end();
    client?.destroy();
    server.close();
  }
}
