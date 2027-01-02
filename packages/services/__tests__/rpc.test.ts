import { expect, test } from 'vitest';
import { RpcPeer, type BinaryPort, type Method } from '../src/rpc';

function transport() {
  let read!: (bytes: Uint8Array) => void;
  let close!: () => void;
  const chunks: Uint8Array[] = [];
  const port: BinaryPort = {
    listen: (receive, closed) => {
      read = receive;
      close = closed;
    },
    send: (data) => {
      chunks.push(data);
    },
    close: () => {},
  };
  return { port, chunks, receive: (bytes: Uint8Array) => read(bytes), disconnect: () => close() };
}

test('RPC batches events, reassembles fragmented binary requests and permits an awaited reverse call', async () => {
  const a = transport(),
    b = transport();
  type Main = { double: Method<number, number> };
  type Ext = { process: Method<number, number> };
  const events: number[] = [];
  const main = new RpcPeer<Ext, Main, number>(a.port, { double: (x) => ({ value: x * 2 }) });
  const ext: RpcPeer<Main, Ext, never, number> = new RpcPeer<Main, Ext, never, number>(
    b.port,
    {
      async process(x, { bytes }) {
        const { value } = await ext.call('double', x);
        return { value, bytes };
      },
    },
    { event: (n) => events.push(n) },
  );
  main.notify(12);
  main.notify(34);
  const pending = main.call('process', 17, { bytes: Uint8Array.of(0, 255, 1) });
  await Promise.resolve();
  expect(a.chunks).toHaveLength(1);
  for (const byte of a.chunks.shift()!) b.receive(Uint8Array.of(byte));
  expect(events).toEqual([12, 34]);
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
    for (const chunk of b.chunks.splice(0)) a.receive(chunk);
    for (const chunk of a.chunks.splice(0)) b.receive(chunk);
  }
  expect(await pending).toEqual({ value: 34, bytes: Uint8Array.of(0, 255, 1) });
  main.close();
  ext.close();
});

test('a full sending window waits for the receiver and a lost pipe releases callers', async () => {
  const a = transport(),
    b = transport();
  type Input = { data: Method<number> };
  const main = new RpcPeer<Input, {}>(a.port, {});
  const ext = new RpcPeer<{}, Input>(b.port, { data: () => ({ value: undefined }) });
  await expect(main.call('data', 0, { bytes: new Uint8Array(8 << 20) })).rejects.toThrow('rpc_overflow');
  const body = new Uint8Array(1 << 20);
  const first = main.call('data', 1, { bytes: body });
  const second = main.call('data', 2, { bytes: body });
  await Promise.resolve();
  expect(a.chunks).toHaveLength(1);
  b.receive(a.chunks.shift()!);
  await Promise.resolve();
  expect(a.chunks).toHaveLength(0);
  a.receive(b.chunks.shift()!);
  await Promise.resolve();
  expect(a.chunks).toHaveLength(1);
  a.disconnect();
  await expect(first).rejects.toThrow('rpc_closed');
  await expect(second).rejects.toThrow('rpc_closed');
  ext.close();
});

test('a full set of pending transfers leaves room for its own cleanup', async () => {
  const a = transport();
  const main = new RpcPeer<{ hold: Method<null>; release: Method<null> }, {}>(a.port, {}, { reserveFor: (name) => name === 'release' });
  const held = Array.from({ length: 256 }, () => main.call('hold', null).catch((e) => e.message));
  const release = main.call('release', null);
  main.close();
  await expect(release).rejects.toThrow('rpc_closed');
  const result = await Promise.all(held);
  expect(result).toContain('rpc_busy');
  expect(result).toContain('rpc_closed');
});

test('cancellation reaches a peer before the lease returns and malformed lengths fail closed', async () => {
  const a = transport(),
    b = transport();
  type Input = { work: Method<boolean> };
  const main = new RpcPeer<Input, {}>(a.port, {});
  let finish!: () => void;
  let cancelled = false;
  const ext = new RpcPeer<{}, Input>(b.port, {
    async work(_, { signal }) {
      signal.addEventListener('abort', () => {
        cancelled = true;
      });
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return { value: undefined };
    },
  });
  const abort = new AbortController();
  const pending = main.call('work', true, { signal: abort.signal });
  await Promise.resolve();
  b.receive(a.chunks.shift()!);
  abort.abort();
  await Promise.resolve();
  b.receive(a.chunks.shift()!);
  expect(cancelled).toBe(true);
  finish();
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
    for (const chunk of b.chunks.splice(0)) a.receive(chunk);
  }
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  a.receive(new Uint8Array(8).fill(255));
  expect(main.closed).toBe(true);
  ext.close();
});
