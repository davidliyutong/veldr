// The TCP peer deliberately waits for FIN before sending its reply. Use
// the real desktop listener and entry so a lost half-close cannot pass.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { connect, createServer, type Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import { openHublinkForward, type StreamOpener } from '../../backend/shared/proto/hublink/bridge.ts';
import { listenLocalLoopback, RemoteForwardEntry } from '../../desktop/src/remoteForwards/loopback.ts';

export async function checkForward(session: StreamOpener, hubId: string, deviceId: string, machine = 'local') {
  const input = Buffer.alloc((512 << 10) + 19, 0x77);
  const output = Buffer.alloc((256 << 10) + 53, 0x91);
  const read: Buffer[] = [];
  const written: Buffer[] = [];
  let target: Socket | undefined, client: Socket | undefined, entry: RemoteForwardEntry | undefined;
  const done = Promise.withResolvers<void>();
  const abort = AbortSignal.timeout(15000);
  abort.addEventListener('abort', () => done.reject(Error('forward timed out')), { once: true });
  const server = createServer({ allowHalfOpen: true }, (s) => {
    target = s;
    s.on('data', (chunk) => read.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    s.on('error', done.reject);
    s.once('end', () => s.end(output));
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr !== 'string');
    const listener = await listenLocalLoopback(0);
    entry = new RemoteForwardEntry({ m: machine, hubId, deviceId, port: addr.port }, listener, Date.now(), { mode: 'manual' });
    const pending = listener.servers[0]!.accept();
    const start = performance.now();
    client = connect(listener.local, '127.0.0.1');
    client.on('error', done.reject);
    client.on('data', (chunk) => written.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk));
    client.once('end', () => done.resolve());
    client.end(input);
    const accepted = await Promise.race([pending, done.promise]);
    assert.ok(accepted);
    const closed = entry.connect(accepted, openHublinkForward(session, machine, addr.port), Date.now);
    await done.promise;
    const elapsedMs = performance.now() - start;
    await closed;
    assert.equal(entry.count, 0);
    assert.ok(Buffer.concat(read).equals(input), 'lost bytes to target');
    assert.ok(Buffer.concat(written).equals(output), 'lost reply after FIN');
    return { sent: input.length, received: output.length, elapsedMs };
  } finally {
    entry?.end();
    client?.destroy();
    target?.destroy();
    server.close();
  }
}
