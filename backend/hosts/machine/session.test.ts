import { describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import type { Socket } from 'node:net';
import type { MuxStream } from '#shared/proto/mux.ts';
import { MachineSession } from './session.ts';

function fakeControl(): { socket: Socket; writes: string[] } {
  const writes: string[] = [];
  const stream = new PassThrough();
  const originalWrite = stream.write.bind(stream);
  stream.write = ((chunk: Uint8Array | string, ...rest: unknown[]) => {
    writes.push(String(chunk));
    return (originalWrite as (...args: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof stream.write;
  return { socket: stream as unknown as Socket, writes };
}

function fakeStream(): MuxStream {
  return new PassThrough() as unknown as MuxStream;
}

describe('MachineSession', () => {
  test('delivers queued and awaited accepted streams and pairs opened streams by request id', async () => {
    const { socket, writes } = fakeControl();
    const session = new MachineSession(socket, 'yamux');

    const queued = fakeStream();
    session.attach(queued);
    expect(await session.accept()).toBe(queued);

    const pendingAccept = session.accept();
    const incoming = fakeStream();
    session.attach(incoming);
    expect(await pendingAccept).toBe(incoming);

    const opening = session.open();
    expect(writes).toEqual(['1\n']);
    const reverse = fakeStream();
    session.attach(reverse, 1);
    expect(await opening).toBe(reverse);

    const stray = fakeStream();
    session.attach(stray, 999);
    expect(stray.destroyed).toBe(true);

    session.close();
    expect(queued.destroyed).toBe(true);
    expect(incoming.destroyed).toBe(true);
    expect(reverse.destroyed).toBe(true);
  });

  test('close rejects pending waiters, destroys streams, and clears retained queues and waiters', async () => {
    const { socket } = fakeControl();
    const session = new MachineSession(socket, 'quic');

    const queued = fakeStream();
    session.attach(queued);

    const open1 = session.open().then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    const open2 = session.open().then(
      () => 'resolved',
      (e: Error) => e.message,
    );
    // Drain queued stream, then queue another before closing.
    expect(await session.accept()).toBe(queued);
    const queued2 = fakeStream();
    session.attach(queued2);
    // Verify a separate session with a pending accept() waiter.
    const { socket: socket2 } = fakeControl();
    const session2 = new MachineSession(socket2, 'yamux');
    const pendingAccept = session2.accept().then(
      () => 'resolved',
      (e: Error) => e.message,
    );

    session.close();
    session2.close();
    // Repeated close must be idempotent.
    session.close();
    session2.close();

    expect(await open1).toBe('machine session closed');
    expect(await open2).toBe('machine session closed');
    expect(await pendingAccept).toBe('machine session closed');

    expect(queued.destroyed).toBe(true);
    expect(queued2.destroyed).toBe(true);
    expect(session.closed).toBe(true);
    expect(session2.closed).toBe(true);

    await expect(session.accept()).rejects.toThrow('machine session closed');
    await expect(session.open()).rejects.toThrow('machine session unavailable');

    const late = fakeStream();
    session.attach(late);
    expect(late.destroyed).toBe(true);
  });
});
