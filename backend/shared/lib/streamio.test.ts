import { describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { EOFError, Reader, write } from './streamio.ts';

function feed(...parts: string[]): PassThrough {
  const p = new PassThrough();
  (async () => {
    for (const s of parts) {
      p.write(s);
      await new Promise((r) => setTimeout(r, 0));
    }
    p.end();
  })();
  return p;
}

test('lines across chunks, then exact bytes, then the rest for other code', async () => {
  const r = new Reader(feed('{"a"', ':1}\n{"b":2}\nxy', 'zREST', 'OF IT'));
  expect(JSON.parse(await r.line(100))).toEqual({ a: 1 });
  expect(JSON.parse(await r.line(100))).toEqual({ b: 2 });
  expect((await r.exactly(3)).toString()).toBe('xyz');
  const s = r.release();
  let rest = '';
  for await (const c of s) rest += c;
  expect(rest).toBe('REST' + 'OF IT');
});

test('a line at the end without a newline, then EOF', async () => {
  const r = new Reader(feed('one\ntwo'));
  expect(await r.line(10)).toBe('one');
  expect(await r.line(10)).toBe('two');
  expect(r.line(10)).rejects.toBeInstanceOf(EOFError);
});

test('exactly fails at a short stream', async () => {
  const r = new Reader(feed('ab'));
  const e = await r.exactly(3).catch((e) => e);
  expect(e).toBeInstanceOf(EOFError);
  expect((e as EOFError).unexpected).toBe(true);
});

test('lines are bounded', async () => {
  const r = new Reader(feed('x'.repeat(50), 'y'.repeat(50), '\n'));
  expect(r.line(64)).rejects.toThrow('line too long');
});

test('release hands on what was read ahead, also after the stream ended', async () => {
  const ended = new PassThrough();
  ended.end('head\nbody');
  const r1 = new Reader(ended);
  expect(await r1.line(10)).toBe('head');
  let got = '';
  for await (const c of r1.release()) got += c;
  expect(got).toBe('body');

  const live = new PassThrough();
  live.write('head\nfirst ');
  const r2 = new Reader(live);
  expect(await r2.line(10)).toBe('head');
  const s = r2.release();
  setTimeout(() => live.end('second'), 0);
  got = '';
  for await (const c of s) got += c;
  expect(got).toBe('first second');
});

describe('write', () => {
  test('fails at once on a destroyed or ended stream', async () => {
    const d = new PassThrough();
    d.destroy();
    await expect(write(d, 'x')).rejects.toThrow('stream closed');
    const e = new PassThrough();
    e.end();
    await expect(write(e, 'x')).rejects.toThrow('stream closed');
  });

  test('fails when the stream is destroyed while backed up', async () => {
    const w = new PassThrough({ highWaterMark: 1 });
    const p = write(w, Buffer.alloc(64));
    w.destroy();
    await expect(p).rejects.toThrow();
  });

  test('resolves after drain', async () => {
    const w = new PassThrough({ highWaterMark: 1 });
    const p = write(w, Buffer.alloc(64));
    w.resume();
    await p;
  });
});

describe('cursor Reader: readHeader, releaseRaw, unread, single-chunk line', () => {
  test('readHeader fast-paths zero-copy subarray, handles split chunks, clean EOF, and partial EOF', async () => {
    const p = new PassThrough();
    const big = Buffer.from('012345678ABCDEFGHIrest');
    p.end(big);
    const r = new Reader(p);
    const h1 = await r.readHeader(9);
    expect(h1?.toString()).toBe('012345678');
    const h2 = await r.readHeader(9);
    expect(h2?.toString()).toBe('ABCDEFGHI');
    // Both headers were sliced directly from the same backing buffer without concat.
    expect(h1!.buffer).toBe(h2!.buffer);
    expect((await r.readHeader(4))?.toString()).toBe('rest');
    // Clean EOF at byte 0 returns null.
    expect(await r.readHeader(9)).toBeNull();

    // Header split across multiple chunks.
    const rSplit = new Reader(feed('012', '345', '678tail'));
    expect((await rSplit.readHeader(9))?.toString()).toBe('012345678');
    expect(rSplit.releaseRaw().toString()).toBe('tail');

    // Partial EOF (1..len-1 bytes) throws unexpected EOFError.
    const rShort = new Reader(feed('0123', '45'));
    const err = await rShort.readHeader(9).catch((e) => e);
    expect(err).toBeInstanceOf(EOFError);
    expect((err as EOFError).unexpected).toBe(true);
  });

  test('releaseRaw and unread honor the active headOff cursor accurately', async () => {
    const p = new PassThrough();
    p.end('line1\nline2\nTAIL');
    const r = new Reader(p);
    expect(await r.line(100)).toBe('line1');
    // unread while headOff > 0 must preserve exact order.
    r.unread(Buffer.from('PREFIX:'));
    expect(await r.line(100)).toBe('PREFIX:line2');
    expect(r.releaseRaw().toString()).toBe('TAIL');
    expect(r.releaseRaw().length).toBe(0);

    // Multi-chunk pending drained by releaseRaw.
    const p2 = new PassThrough();
    p2.end('abcdef');
    const r2 = new Reader(p2);
    expect((await r2.exactly(2)).toString()).toBe('ab');
    r2.unread(Buffer.from('XY'));
    expect(r2.releaseRaw().toString()).toBe('XYcdef');
  });

  test('single-chunk line handles empty lines, exact max bound, and UTF-8', async () => {
    const p = new PassThrough();
    p.end('\nhello\n你好世界\n12345\n');
    const r = new Reader(p);
    expect(await r.line(0)).toBe('');
    expect(await r.line(5)).toBe('hello');
    expect(await r.line(20)).toBe('你好世界');
    expect(await r.line(5)).toBe('12345');
    await expect(r.line(5)).rejects.toBeInstanceOf(EOFError);
  });
});
