import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { getLoadedNativeAddonSync, resolveNativeAddonSync } from '../../../backend/shared/native/index';
import { extended } from '../extended';
import { listenLocalLoopback, RemoteForwardEntry } from './loopback';

const native = { devDir: resolve('../dist/native') };
async function accept(listener: Awaited<ReturnType<typeof listenLocalLoopback>>, clients: Socket[]) {
  const peer = createConnection({ host: '127.0.0.1', port: listener.local, allowHalfOpen: true });
  clients.push(peer);
  const [socket] = await Promise.all([listener.servers[0]!.accept(), once(peer, 'connect')]);
  assert.ok(socket);
  return { peer, socket };
}

extended('the native loopback splice preserves each FIN, data before authorization and cancellation', async (t) => {
  if (!resolveNativeAddonSync(native)) return t.skip('native addon not built');
  assert.ok(getLoadedNativeAddonSync(native));
  const listener = await listenLocalLoopback(1);
  assert.ok(listener.local >= 1024);
  const clients: Socket[] = [];
  const entry = new RemoteForwardEntry({ hubId: 'hub', deviceId: 'device', m: 'box', port: 1 }, listener, Date.now(), { mode: 'auto' });
  t.after(() => {
    entry.end();
    for (const client of clients) client.destroy();
  });
  await assert.rejects(() => listenLocalLoopback(listener.local, { strict: true }), { code: 'port_in_use' });

  for (const reverse of [false, true]) {
    const local = await accept(listener, clients);
    const remote = await accept(listener, clients);
    const [first, last] = reverse ? [remote, local] : [local, remote];
    const body = Buffer.alloc(192 * 1024 + 13, reverse ? 0xa6 : 0x79);
    first.peer.end(body);
    const done = entry.connect(
      local.socket,
      {
        async takeNativeSpliceHandle() {
          return remote.socket.handle;
        },
        cancel() {
          remote.socket.close();
          assert.fail('half-close cancelled the stream');
        },
      },
      Date.now,
    );
    assert.deepEqual(await buffer(last.peer.iterator({ destroyOnReturn: false })), body);
    last.peer.end('after FIN');
    assert.equal(String(await buffer(first.peer)), 'after FIN');
    await done;
    assert.equal(entry.count, 0);
    remote.socket.close();
  }

  const pending = await accept(listener, clients);
  const gate = Promise.withResolvers<number>();
  let cancelled = 0;
  const done = entry.connect(
    pending.socket,
    {
      takeNativeSpliceHandle: () => gate.promise,
      cancel: () => {
        cancelled++;
      },
    },
    Date.now,
  );
  const closed = once(pending.peer, 'end');
  pending.peer.resume();
  entry.suspend();
  entry.resume(Date.now());
  gate.resolve(123);
  await Promise.all([done, closed]);
  assert.equal(entry.count, 0);
  assert.equal(cancelled, 1);
  const waiting = listener.servers[0]!.accept();
  entry.end();
  assert.equal(await waiting, null);
});
