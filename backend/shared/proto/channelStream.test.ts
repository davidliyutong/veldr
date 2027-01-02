import { expect, test } from 'bun:test';
import { ChannelStream } from './channelStream.ts';

/** Two streams joined by an in-memory channel that keeps message order. */
function pair() {
  let open = true;
  const ends: ChannelStream[] = [];
  let inFlight = 0;
  let peak = 0;
  const end = (peer: number) =>
    new ChannelStream({
      send(data) {
        const size = typeof data === 'string' ? 0 : data.byteLength;
        peak = Math.max(peak, (inFlight += size));
        queueMicrotask(() => {
          if (open) ends[peer]!.receive(data);
          inFlight -= size;
        });
      },
      close() {
        queueMicrotask(() => {
          if (!open) return;
          open = false;
          ends[peer]!.channelClosed();
        });
      },
    });
  ends.push(end(1), end(0));
  for (const s of ends) s.on('error', () => {});
  return { a: ends[0]!, b: ends[1]!, peak: () => peak };
}

/** Everything up to the peer's end; the other direction stays open. */
const collect = (s: ChannelStream) =>
  new Promise<Buffer>((resolve, reject) => {
    const parts: Buffer[] = [];
    s.on('data', (c: Buffer) => parts.push(c))
      .once('end', () => resolve(Buffer.concat(parts)))
      .once('error', reject);
  });

test('a request can end before its reply, which arrives whole', async () => {
  const { a, b } = pair();
  const body = Buffer.alloc(3 << 20, 'x');
  a.end('ask');
  expect((await collect(b)).toString()).toBe('ask');
  b.end(body);
  expect((await collect(a)).equals(body)).toBe(true);
});

test('a reader that stops holds the writer to one window', async () => {
  const { a, b } = pair();
  let written = false;
  a.write(Buffer.alloc(4 << 20), () => (written = true));
  await new Promise<void>((r) => setImmediate(r));
  expect(written).toBe(false);
  expect(b.readableLength).toBeLessThanOrEqual(1 << 20);
  b.resume();
  await new Promise<void>((r) => a.write('', () => r()));
  expect(written).toBe(true);
});

test('a channel closed in the middle fails the stream, and bytes beyond the window are refused', async () => {
  const { a, b } = pair();
  const failed = new Promise<Error>((r) => b.once('error', r));
  a.destroy();
  expect((await failed).message).toBe('channel closed');
  const c = pair().a;
  const overflow = new Promise<Error>((r) => c.once('error', r));
  c.receive(new Uint8Array((1 << 20) + 1));
  expect((await overflow).message).toContain('overflow');
});
