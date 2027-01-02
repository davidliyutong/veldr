import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { MessagePortMain, WebContents } from 'electron';
import { KEEP_ALIVE_INTERVAL_MS, KEEP_ALIVE_MISSES, LocalExtensions, type ExtensionProcessLike } from './extensions';

class FakeExtensionProcess extends EventEmitter implements ExtensionProcessLike {
  readonly pid = 4242;
  readonly sent: unknown[] = [];
  killed = 0;

  postMessage(message: unknown): void {
    this.sent.push(message);
  }

  kill(): boolean {
    this.killed += 1;
    this.emit('exit');
    return true;
  }

  emitPong(): void {
    this.emit('message', 'pong');
  }
}

function fakePort(): MessagePortMain {
  return { close() {} } as unknown as MessagePortMain;
}

function fakeContents(id = 1): WebContents {
  const events = new EventEmitter();
  const mainFrame = {
    isDestroyed: () => false,
    postMessage() {},
  };
  return Object.assign(events, {
    id,
    mainFrame,
    session: { storagePath: '/tmp/ext-test' },
    isDestroyed: () => false,
  }) as unknown as WebContents;
}

test('LocalExtensions tolerates one missed heartbeat, resets on pong, and kills after KEEP_ALIVE_MISSES consecutive misses', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const children: FakeExtensionProcess[] = [];
  const ext = new LocalExtensions({
    fork: () => {
      const child = new FakeExtensionProcess();
      children.push(child);
      return child;
    },
    createChannel: () => ({ port1: fakePort(), port2: fakePort() }),
  });

  try {
    assert.equal(KEEP_ALIVE_MISSES, 2);
    const contents = fakeContents();
    await ext.connect(contents, 'test-ext', 'ticket-1', async () => new Uint8Array([1, 2, 3]));
    assert.equal(children.length, 1);
    const child = children[0]!;
    const pings = () => child.sent.filter((m) => m === 'ping').length;

    // Tick 1: sends initial ping.
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(pings(), 1);
    assert.equal(child.killed, 0);

    // Tick 2: 1st miss is tolerated (does not kill), sends another ping.
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(pings(), 2);
    assert.equal(child.killed, 0);

    // Pong arrives before the 2nd miss -> resets miss counter completely.
    child.emitPong();

    // Another single miss must still be tolerated.
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(pings(), 3);
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(pings(), 4);
    assert.equal(child.killed, 0);

    // Tick with no pong -> 2nd consecutive miss kills the child.
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(child.killed, 1);
    assert.deepEqual(ext.processes(contents), []);
  } finally {
    ext.dispose();
  }
});

test('LocalExtensions pauseHeartbeat/resumeHeartbeat prevents false kills across OS sleep/wake', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const children: FakeExtensionProcess[] = [];
  const ext = new LocalExtensions({
    fork: () => {
      const child = new FakeExtensionProcess();
      children.push(child);
      return child;
    },
    createChannel: () => ({ port1: fakePort(), port2: fakePort() }),
  });

  try {
    const contents = fakeContents();
    await ext.connect(contents, 'test-ext', 'ticket-1', async () => new Uint8Array([1, 2, 3]));
    const child = children[0]!;
    const pings = () => child.sent.filter((m) => m === 'ping').length;

    // Ping is in flight and already missed once right before OS suspend.
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(pings(), 2);
    assert.equal(child.killed, 0);

    // Suspend pauses heartbeat: even many intervals passing during sleep send no pings and never kill.
    ext.pauseHeartbeat();
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS * 20);
    assert.equal(pings(), 2);
    assert.equal(child.killed, 0);

    // Resume restarts heartbeat with a clean miss counter (full 2-miss budget after wake).
    ext.resumeHeartbeat();
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(pings(), 3);
    assert.equal(child.killed, 0);
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(pings(), 4);
    assert.equal(child.killed, 0);
    child.emitPong();

    // Still alive and tracked after wake recovery.
    assert.equal(ext.processes(contents).length, 1);

    // Two consecutive misses after wake still detect a genuinely hung host.
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(child.killed, 0);
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(child.killed, 1);
  } finally {
    ext.dispose();
  }
});

test('LocalExtensions launched while paused waits for resumeHeartbeat before probing', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const children: FakeExtensionProcess[] = [];
  const ext = new LocalExtensions({
    fork: () => {
      const child = new FakeExtensionProcess();
      children.push(child);
      return child;
    },
    createChannel: () => ({ port1: fakePort(), port2: fakePort() }),
  });

  try {
    ext.pauseHeartbeat();
    await ext.connect(fakeContents(), 'test-ext', 'ticket-1', async () => new Uint8Array([1, 2, 3]));
    const child = children[0]!;
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS * 10);
    assert.equal(child.sent.filter((m) => m === 'ping').length, 0);
    assert.equal(child.killed, 0);

    ext.resumeHeartbeat();
    t.mock.timers.tick(KEEP_ALIVE_INTERVAL_MS);
    assert.equal(child.sent.filter((m) => m === 'ping').length, 1);
    assert.equal(child.killed, 0);
  } finally {
    ext.dispose();
  }
});
