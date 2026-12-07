import { afterEach, describe, expect, test } from 'bun:test';
import { FrameType } from './frame';
import { keepAlive, probePeer } from './liveness';
import { createMemoryTransportPair } from './memory';
import { Multiplexer } from './mux';

const closers: Array<() => void> = [];
afterEach(() => {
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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('a hublink peer’s liveness', () => {
  test('a peer answers the PING by itself', async () => {
    const { hub } = pair();
    expect(await probePeer(hub, 500)).toBe(true);
  });

  test('a silent peer fails the probe, and a closed multiplexer is not alive', async () => {
    const { hub, silent } = pair();
    silent();
    expect(await probePeer(hub, 20)).toBe(false);
    hub.close('gone');
    expect(await probePeer(hub, 20)).toBe(false);
  });

  test('frames from the peer while the PONG is held back count as alive', async () => {
    const { hub, peer, dropPings } = pair();
    dropPings();
    const probe = probePeer(hub, 60);
    peer.openStream({ kind: 'request', payload: new Uint8Array([1]) });
    expect(await probe).toBe(true);
  });

  test('keepAlive calls onDead after the misses in a row, and not while the peer answers', async () => {
    const live = pair();
    const dead = pair();
    let liveDead = 0;
    let deadDead = 0;
    const stopLive = keepAlive(live.hub, { intervalMs: 5, timeoutMs: 15, misses: 2, onDead: () => liveDead++ });
    closers.push(stopLive);
    keepAlive(dead.hub, { intervalMs: 5, timeoutMs: 15, misses: 2, onDead: () => deadDead++ });
    dead.silent();
    const deadline = Date.now() + 2_000;
    while (deadDead === 0 && Date.now() < deadline) await sleep(5);
    expect(deadDead).toBe(1);
    await sleep(60);
    expect(deadDead).toBe(1);
    expect(liveDead).toBe(0);
  });
});
