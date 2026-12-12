import { afterEach, describe, expect, jest, test } from 'bun:test';
import { FrameType } from './frame';
import { keepAlive, probePeer } from './liveness';
import { createMemoryTransportPair } from './memory';
import { Multiplexer } from './mux';

const closers: Array<() => void> = [];
afterEach(() => {
  jest.useRealTimers();
  while (closers.length > 0) closers.pop()!();
});

/** Two multiplexers over a memory link; dropPings stops the client's
 * PINGs and PONGs (as a peer gone silent would), and silent drops everything. */
function pair() {
  const { client, server, link } = createMemoryTransportPair();
  const hub = new Multiplexer(server, { role: 'responder' });
  const peer = new Multiplexer(client, { role: 'initiator' });
  closers.push(() => {
    hub.close('test done');
    peer.close('test done');
  });
  return {
    hub,
    peer,
    dropPings: () => link.intercept((_from, _lane, msg) => (msg[0] === FrameType.PING ? null : msg)),
    silent: () => link.intercept(() => null),
  };
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

describe('a hublink peer’s liveness', () => {
  test('a peer answers the PING by itself', async () => {
    const { hub } = pair();
    expect(await probePeer(hub, 500)).toBe(true);
  });

  test('a silent peer fails the probe, and a closed multiplexer is not alive', async () => {
    jest.useFakeTimers();
    const { hub, silent } = pair();
    silent();
    const p = probePeer(hub, 20);
    jest.advanceTimersByTime(25);
    expect(await p).toBe(false);
    hub.close('gone');
    expect(await probePeer(hub, 20)).toBe(false);
  });

  test('frames from the peer while the PONG is held back count as alive', async () => {
    jest.useFakeTimers();
    const { hub, peer, dropPings } = pair();
    dropPings();
    const probe = probePeer(hub, 60);
    peer.openStream({ kind: 'request', payload: new Uint8Array([1]) });
    await flushMicrotasks();
    jest.advanceTimersByTime(65);
    expect(await probe).toBe(true);
  });

  test('keepAlive calls onDead after the misses in a row, and not while the peer answers', async () => {
    jest.useFakeTimers();
    const live = pair();
    const dead = pair();
    let liveDead = 0;
    let deadDead = 0;
    const stopLive = keepAlive(live.hub, { intervalMs: 5, timeoutMs: 15, misses: 2, onDead: () => liveDead++ });
    closers.push(stopLive);
    keepAlive(dead.hub, { intervalMs: 5, timeoutMs: 15, misses: 2, onDead: () => deadDead++ });
    dead.silent();
    // Advance across interval + timeout cycles: 2 misses = (5+15)*2 = 40ms.
    for (let i = 0; i < 10; i++) {
      jest.advanceTimersByTime(5);
      await flushMicrotasks();
    }
    expect(deadDead).toBe(1);
    for (let i = 0; i < 12; i++) {
      jest.advanceTimersByTime(5);
      await flushMicrotasks();
    }
    expect(deadDead).toBe(1);
    expect(liveDead).toBe(0);
  });
});
