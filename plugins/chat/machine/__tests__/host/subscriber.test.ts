import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import { Subscriber, type SubscriberLimits } from '../../host/subscriber.ts';

class FakeSocket extends EventEmitter {
  writes: string[] = [];
  ended = false;
  destroyed = false;
  private backpressured = false;

  pauseWrites(on: boolean): void {
    this.backpressured = on;
    if (!on && !this.destroyed) this.emit('drain');
  }

  write(chunk: string): boolean {
    if (this.destroyed) return false;
    this.writes.push(chunk);
    return !this.backpressured;
  }

  end(): void {
    this.ended = true;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

const LIMITS: SubscriberLimits = { events: 8, bytes: 1024, batch: 16, writeMs: 5_000 };

describe('Subscriber lifecycle', () => {
  test('finish drains head and queued lines, ignores later pushes, and ends the socket cleanly', async () => {
    const sock = new FakeSocket();
    sock.pauseWrites(true);
    const sub = new Subscriber(sock as unknown as Socket, null, LIMITS);
    sub.head = ['head\n'];
    expect(sub.push('first\n')).toBe(true);
    sub.finish();
    // Pushes after finish are ignored; gone remains false until draining completes.
    expect(sub.gone).toBe(false);
    expect(sub.push('ignored\n', true)).toBe(true);

    const running = sub.run();
    await new Promise((r) => setTimeout(r, 0));
    expect(sock.writes).toEqual(['head\n']);
    expect(sub.gone).toBe(false);

    sock.pauseWrites(false);
    await running;
    await sub.done;
    expect(sock.writes).toEqual(['head\n', 'first\n']);
    expect(sock.ended).toBe(true);
    expect(sock.destroyed).toBe(false);
    expect(sub.gone).toBe(true);
  });

  test('drop during drain discards remaining queue and destroys the socket instead of ending it', async () => {
    const sock = new FakeSocket();
    sock.pauseWrites(true);
    const sub = new Subscriber(sock as unknown as Socket, null, LIMITS);
    sub.head = ['head\n'];
    sub.push('queued\n');
    sub.finish();

    const running = sub.run();
    await new Promise((r) => setTimeout(r, 0));
    expect(sock.writes).toEqual(['head\n']);

    sub.drop();
    await running;
    await sub.done;
    expect(sock.writes).toEqual(['head\n']);
    expect(sock.ended).toBe(false);
    expect(sock.destroyed).toBe(true);
    expect(sub.gone).toBe(true);

    // Late finish/push after drop stay no-ops.
    sub.finish();
    expect(sub.push('late\n', true)).toBe(true);
  });

  test('paused forwards only control lines while receiving and stops on finish', async () => {
    const sock = new FakeSocket();
    const sub = new Subscriber(sock as unknown as Socket, null, LIMITS);
    sub.paused = true;
    expect(sub.push('timeline\n', false)).toBe(true);
    expect(sub.push('control\n', true)).toBe(true);
    sub.finish();
    expect(sub.push('late-control\n', true)).toBe(true);

    await sub.run();
    expect(sock.writes).toEqual(['control\n']);
    expect(sock.ended).toBe(true);
    expect(sub.gone).toBe(true);
  });
});
