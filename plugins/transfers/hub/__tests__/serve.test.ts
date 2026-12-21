import { expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { Op, type Header, type Reply, type Stat } from '../../../../backend/shared/proto/agentproto/index.ts';
import type { MuxStream } from '../../../../backend/shared/proto/mux.ts';
import { Reader } from '../../../../backend/shared/lib/streamio.ts';
import type { Transfer } from '../../../../backend/kernel/http/body.ts';
import type { Machine } from '../../../../backend/kernel/machines/machine.ts';
import type { AgentStream } from '../../../../backend/kernel/machines/transport/session.ts';
import { attachment, fileEtag, matchesIfNoneMatch, matchesIfRange, parseRange, serveFile, TransferFail } from '../serve.ts';

test('parseRange', () => {
  const cases: Array<[string, number, { start: number; length: number } | null]> = [
    ['bytes=0-', 100, { start: 0, length: 100 }],
    ['bytes=10-19', 100, { start: 10, length: 10 }],
    ['bytes=90-200', 100, { start: 90, length: 10 }],
    ['bytes=-10', 100, { start: 90, length: 10 }],
    ['bytes=-500', 100, { start: 0, length: 100 }],
    ['bytes=+5-', 100, null],
    ['bytes=100-', 100, null],
    ['bytes=5-1', 100, null],
    ['bytes=0-1,5-6', 100, null],
    ['bytes=-0', 100, null],
    ['bytes=--5', 100, null],
    ['bytes=a-', 100, null],
    ['bytes=5', 100, null],
    ['items=0-1', 100, null],
    ['bytes=0-', 0, null],
  ];
  for (const [h, size, want] of cases) expect([h, size, parseRange(h, size)]).toEqual([h, size, want]);
});

test('attachment names: a token, quoted ASCII, RFC 2231 for the rest', () => {
  expect(attachment('proj.zip')).toBe('attachment; filename=proj.zip');
  expect(attachment('notes é.md')).toBe("attachment; filename*=utf-8''notes%20%C3%A9.md");
  expect(attachment('my file "x".txt')).toBe('attachment; filename="my file \\"x\\".txt"');
  expect(attachment("it's (1).txt")).toBe('attachment; filename="it\'s (1).txt"');
});

test('fileEtag emits a weak validator when an old node omits stamp and inode so If-Range fails closed', () => {
  const base = { name: 'a.bin', size: 10, mode: 0o644, mtime: 1_700_000_000_000, is_dir: false };
  const stamp = 'a'.repeat(32);
  const strongStamp = fileEtag({ ...base, stamp });
  expect(strongStamp).toBe(`"${stamp}-a-${base.mtime.toString(16)}"`);
  expect(matchesIfRange(strongStamp, strongStamp, base.mtime)).toBe(true);

  const strongIno = fileEtag({ ...base, ino: 42 });
  expect(strongIno).toBe(`"2a-a-${base.mtime.toString(16)}"`);
  expect(matchesIfRange(strongIno, strongIno, base.mtime)).toBe(true);

  for (const legacy of [base, { ...base, ino: 0 }]) {
    const weak = fileEtag(legacy);
    expect(weak).toBe(`W/"a-${base.mtime.toString(16)}"`);
    expect(matchesIfRange(weak, weak, base.mtime)).toBe(false);
    expect(matchesIfNoneMatch(weak, weak)).toBe(true);
  }
});

interface FakeOpenResult {
  stat: Stat;
  body: string;
}

function fakeFsReadMachine(responses: FakeOpenResult[]) {
  const opens: Header[] = [];
  const conns: Array<{ released: boolean; stream: PassThrough }> = [];
  const machine = {
    async open(h: Header): Promise<{ reply: Reply; conn: AgentStream }> {
      expect(h.op).toBe(Op.FsRead);
      opens.push(h);
      const next = responses[opens.length - 1];
      if (!next) throw new Error(`unexpected FsRead #${opens.length}`);
      const stream = new PassThrough();
      const start = h.offset ?? 0;
      const slice = h.length && h.length > 0 ? next.body.slice(start, start + h.length) : next.body.slice(start);
      if (slice.length > 0) stream.write(Buffer.from(slice, 'utf8'));
      stream.end();
      const reader = new Reader(stream);
      const record = { released: false, stream };
      const origRelease = reader.release.bind(reader);
      reader.release = () => {
        record.released = true;
        return origRelease();
      };
      conns.push(record);
      return {
        reply: { ok: true, stat: next.stat },
        conn: { stream: stream as unknown as MuxStream, reader },
      };
    },
  } as unknown as Machine;
  return { machine, opens, conns };
}

function recordTransfer(req: Request) {
  const ranges: Array<[number, number, number]> = [];
  const ended: string[] = [];
  const failed: string[] = [];
  const transfer: Transfer = {
    request: req.signal,
    range: (start, length, total) => void ranges.push([start, length, total]),
    ended: (how) => void ended.push(how),
    fail: (code) => void failed.push(code),
  };
  return { transfer, ranges, ended, failed };
}

test('serveFile falls back to a full 200 download when file changes between stat and FsRead on Range + If-Range', async () => {
  const statA: Stat = {
    name: 'data.bin',
    path: '/data.bin',
    size: 10,
    mode: 0o644,
    mtime: 1_700_000_000_000,
    stamp: 'a'.repeat(32),
    is_dir: false,
  };
  const statB: Stat = {
    ...statA,
    stamp: 'b'.repeat(32),
  };
  const bodyB = 'BBBBBBBBBB';
  const { machine, opens, conns } = fakeFsReadMachine([
    { stat: statB, body: bodyB },
    { stat: statB, body: bodyB },
  ]);
  const req = new Request('http://hub/download', {
    headers: { Range: 'bytes=5-', 'If-Range': fileEtag(statA) },
  });
  const { transfer, ranges, ended, failed } = recordTransfer(req);

  const res = await serveFile(machine, req, statA, true, transfer);
  expect(res.status).toBe(200);
  expect(res.headers.get('ETag')).toBe(fileEtag(statB));
  expect(res.headers.get('Content-Range')).toBeNull();
  expect(res.headers.get('Content-Length')).toBe('10');
  expect(await res.text()).toBe(bodyB);
  expect(opens).toEqual([
    { op: Op.FsRead, path: '/data.bin', offset: 5, length: 5 },
    { op: Op.FsRead, path: '/data.bin', offset: 0, length: 0 },
  ]);
  expect(conns[0]).toMatchObject({ released: true });
  expect(conns[0].stream.destroyed).toBe(true);
  expect(ranges).toEqual([[0, 10, 10]]);
  expect(ended).toEqual(['complete']);
  expect(failed).toEqual([]);
});

test('serveFile returns 200 from the second open without 409 when Range + If-Range sees A -> B -> C', async () => {
  const base: Stat = {
    name: 'data.bin',
    path: '/data.bin',
    size: 10,
    mode: 0o644,
    mtime: 1_700_000_000_000,
    stamp: 'a'.repeat(32),
    is_dir: false,
  };
  const statB: Stat = { ...base, size: 12, mtime: 1_700_000_001_000, stamp: 'b'.repeat(32) };
  const statC: Stat = { ...base, size: 14, mtime: 1_700_000_002_000, stamp: 'c'.repeat(32) };
  const bodyC = 'CCCCCCCCCCCCCC';
  const { machine, opens, conns } = fakeFsReadMachine([
    { stat: statB, body: 'BBBBBBBBBBBB' },
    { stat: statC, body: bodyC },
  ]);
  const req = new Request('http://hub/download', {
    headers: { Range: 'bytes=5-', 'If-Range': fileEtag(base) },
  });
  const { transfer, ranges, ended, failed } = recordTransfer(req);

  const res = await serveFile(machine, req, base, true, transfer);
  expect(res.status).toBe(200);
  expect(res.headers.get('ETag')).toBe(fileEtag(statC));
  expect(res.headers.get('Last-Modified')).toBe(new Date(statC.mtime).toUTCString());
  expect(res.headers.get('Content-Length')).toBe('14');
  expect(res.headers.get('Content-Range')).toBeNull();
  expect(await res.text()).toBe(bodyC);
  expect(opens).toEqual([
    { op: Op.FsRead, path: '/data.bin', offset: 5, length: 5 },
    { op: Op.FsRead, path: '/data.bin', offset: 0, length: 0 },
  ]);
  expect(conns[0]).toMatchObject({ released: true });
  expect(conns[0].stream.destroyed).toBe(true);
  expect(ranges).toEqual([[0, 14, 14]]);
  expect(ended).toEqual(['complete']);
  expect(failed).toEqual([]);
});

test('serveFile serves an actively growing file in one open on unconditional download', async () => {
  const statA: Stat = {
    name: 'note.txt',
    path: '/note.txt',
    size: 10,
    mode: 0o644,
    mtime: 1_700_000_000_000,
    stamp: 'a'.repeat(32),
    is_dir: false,
  };
  const statB: Stat = {
    ...statA,
    size: 12,
    mtime: 1_700_000_005_000,
    stamp: 'b'.repeat(32),
  };
  const statC: Stat = {
    ...statA,
    size: 15,
    mtime: 1_700_000_010_000,
    stamp: 'c'.repeat(32),
  };
  const bodyB = 'BBBBBBBBBBBB';
  const { machine, opens } = fakeFsReadMachine([
    { stat: statB, body: bodyB },
    { stat: statC, body: 'CCCCCCCCCCCCCCC' },
  ]);
  const req = new Request('http://hub/download');
  const { transfer, ranges, ended, failed } = recordTransfer(req);

  const res = await serveFile(machine, req, statA, true, transfer);
  expect(res.status).toBe(200);
  expect(res.headers.get('ETag')).toBe(fileEtag(statB));
  expect(res.headers.get('Content-Length')).toBe('12');
  expect(res.headers.get('Last-Modified')).toBe(new Date(statB.mtime).toUTCString());
  expect(await res.text()).toBe(bodyB);
  expect(opens).toEqual([{ op: Op.FsRead, path: '/note.txt', offset: 0, length: 0 }]);
  expect(ranges).toEqual([[0, 12, 12]]);
  expect(ended).toEqual(['complete']);
  expect(failed).toEqual([]);
});

test('serveFile serves Range without If-Range in one open using opened reply.stat on a growing file', async () => {
  const statA: Stat = {
    name: 'grow.log',
    path: '/grow.log',
    size: 10,
    mode: 0o644,
    mtime: 1_700_000_000_000,
    stamp: 'a'.repeat(32),
    is_dir: false,
  };
  const statB: Stat = {
    ...statA,
    size: 15,
    mtime: 1_700_000_005_000,
    stamp: 'b'.repeat(32),
  };
  const statC: Stat = {
    ...statA,
    size: 20,
    mtime: 1_700_000_010_000,
    stamp: 'c'.repeat(32),
  };
  const { machine, opens } = fakeFsReadMachine([
    { stat: statB, body: '0123456789abcde' },
    { stat: statC, body: '0123456789abcdefghij' },
  ]);
  const req = new Request('http://hub/download', { headers: { Range: 'bytes=0-4' } });
  const { transfer, ranges, ended, failed } = recordTransfer(req);

  const res = await serveFile(machine, req, statA, false, transfer);
  expect(res.status).toBe(206);
  expect(res.headers.get('ETag')).toBe(fileEtag(statB));
  expect(res.headers.get('Last-Modified')).toBe(new Date(statB.mtime).toUTCString());
  expect(res.headers.get('Content-Length')).toBe('5');
  expect(res.headers.get('Content-Range')).toBe('bytes 0-4/15');
  expect(await res.text()).toBe('01234');
  expect(opens).toEqual([{ op: Op.FsRead, path: '/grow.log', offset: 0, length: 5 }]);
  expect(ranges).toEqual([[0, 5, 15]]);
  expect(ended).toEqual(['complete']);
  expect(failed).toEqual([]);
});

test('serveFile clamps or returns 416 against opened reply.stat when Range without If-Range sees a shrunk file', async () => {
  const statA: Stat = {
    name: 'shrink.log',
    path: '/shrink.log',
    size: 10,
    mode: 0o644,
    mtime: 1_700_000_000_000,
    stamp: 'a'.repeat(32),
    is_dir: false,
  };

  // Shrank partially: still satisfiable, clamped to reply.stat.size - start.
  const statMid: Stat = { ...statA, size: 6, mtime: 1_700_000_005_000, stamp: 'b'.repeat(32) };
  {
    const { machine, opens } = fakeFsReadMachine([{ stat: statMid, body: 'abcdef' }]);
    const req = new Request('http://hub/download', { headers: { Range: 'bytes=2-9' } });
    const { transfer, ranges, ended, failed } = recordTransfer(req);

    const res = await serveFile(machine, req, statA, false, transfer);
    expect(res.status).toBe(206);
    expect(res.headers.get('ETag')).toBe(fileEtag(statMid));
    expect(res.headers.get('Content-Length')).toBe('4');
    expect(res.headers.get('Content-Range')).toBe('bytes 2-5/6');
    expect(await res.text()).toBe('cdef');
    expect(opens).toEqual([{ op: Op.FsRead, path: '/shrink.log', offset: 2, length: 8 }]);
    expect(ranges).toEqual([[2, 4, 6]]);
    expect(ended).toEqual(['complete']);
    expect(failed).toEqual([]);
  }

  // Shrank past start: 416 with opened size and stream closed.
  const statSmall: Stat = { ...statA, size: 4, mtime: 1_700_000_006_000, stamp: 'c'.repeat(32) };
  {
    const { machine, opens, conns } = fakeFsReadMachine([{ stat: statSmall, body: 'abcd' }]);
    const req = new Request('http://hub/download', { headers: { Range: 'bytes=6-9' } });
    const { transfer, ranges, ended, failed } = recordTransfer(req);

    const res = await serveFile(machine, req, statA, true, transfer);
    expect(res.status).toBe(416);
    expect(res.headers.get('ETag')).toBe(fileEtag(statSmall));
    expect(res.headers.get('Content-Range')).toBe('bytes */4');
    expect(res.headers.get('Content-Disposition')).toBeNull();
    expect(await res.text()).toBe('invalid range\n');
    expect(opens).toEqual([{ op: Op.FsRead, path: '/shrink.log', offset: 6, length: 4 }]);
    expect(conns[0]).toMatchObject({ released: true });
    expect(conns[0].stream.destroyed).toBe(true);
    expect(ranges).toEqual([]);
    expect(ended).toEqual(['broken']);
    expect(failed).toEqual(['changed']);
  }
});

test('matchesIfRange rejects HTTP-date If-Range for legacy weak ETags and for recent mtimes per RFC 9110 §8.8.2.2', async () => {
  const mtime = 1_700_000_000_000;
  const dateHeader = new Date(mtime).toUTCString();
  const legacyStat: Stat = { name: 'a.bin', path: '/a.bin', size: 10, mode: 0o644, mtime, is_dir: false };
  const weakEtag = fileEtag(legacyStat);
  expect(weakEtag.startsWith('W/')).toBe(true);

  // Legacy node (weak ETag): HTTP-date If-Range fails closed even when mtime is old.
  expect(matchesIfRange(dateHeader, weakEtag, mtime, mtime + 120_000)).toBe(false);

  // Strong ETag: HTTP-date If-Range requires mtime at least 60 s old.
  const strongEtag = fileEtag({ ...legacyStat, stamp: 'a'.repeat(32) });
  expect(matchesIfRange(dateHeader, strongEtag, mtime, mtime + 59_999)).toBe(false);
  expect(matchesIfRange(dateHeader, strongEtag, mtime, mtime + 60_000)).toBe(true);

  // End-to-end through serveFile: Range + HTTP-date If-Range on a legacy node falls back to full 200.
  const { machine, opens } = fakeFsReadMachine([{ stat: legacyStat, body: '0123456789' }]);
  const req = new Request('http://hub/download', { headers: { Range: 'bytes=5-', 'If-Range': dateHeader } });
  const { transfer, ranges, ended, failed } = recordTransfer(req);
  const res = await serveFile(machine, req, legacyStat, true, transfer);
  expect(res.status).toBe(200);
  expect(res.headers.get('Content-Range')).toBeNull();
  expect(await res.text()).toBe('0123456789');
  expect(opens).toEqual([{ op: Op.FsRead, path: '/a.bin', offset: 0, length: 0 }]);
  expect(ranges).toEqual([[0, 10, 10]]);
  expect(ended).toEqual(['complete']);
  expect(failed).toEqual([]);
});

test('serveFile enforces maxSize against opened reply.stat when a file grows past the limit before openRead', async () => {
  const statSmall: Stat = {
    name: 'grow.txt',
    path: '/grow.txt',
    size: 10,
    mode: 0o644,
    mtime: 1_700_000_000_000,
    stamp: 'a'.repeat(32),
    is_dir: false,
  };
  const statTooLarge: Stat = {
    ...statSmall,
    size: 15,
    mtime: 1_700_000_005_000,
    stamp: 'b'.repeat(32),
  };

  // 1. Conditional GET (If-None-Match miss) where the file grows past maxSize before openRead.
  {
    const { machine, conns } = fakeFsReadMachine([{ stat: statTooLarge, body: '0123456789abcde' }]);
    const req = new Request('http://hub/file', { headers: { 'If-None-Match': '"other-etag"' } });
    const { transfer, failed } = recordTransfer(req);
    let caught: unknown;
    try {
      await serveFile(machine, req, statSmall, false, transfer, 10);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TransferFail);
    expect(caught).toMatchObject({ status: 413, code: 'too_large' });
    expect(conns[0]).toMatchObject({ released: true });
    expect(conns[0].stream.destroyed).toBe(true);
    expect(failed).toEqual(['too_large']);
  }

  // 2. Range + If-Range fallback to full 200 where the second open exceeds maxSize.
  {
    const statChangedSameSize: Stat = { ...statSmall, stamp: 'c'.repeat(32) };
    const { machine, conns } = fakeFsReadMachine([
      { stat: statChangedSameSize, body: '0123456789' },
      { stat: statTooLarge, body: '0123456789abcde' },
    ]);
    const req = new Request('http://hub/file', { headers: { Range: 'bytes=5-', 'If-Range': fileEtag(statSmall) } });
    const { transfer, failed } = recordTransfer(req);
    let caught: unknown;
    try {
      await serveFile(machine, req, statSmall, false, transfer, 10);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(TransferFail);
    expect(caught).toMatchObject({ status: 413, code: 'too_large' });
    expect(conns[0]).toMatchObject({ released: true });
    expect(conns[0].stream.destroyed).toBe(true);
    expect(conns[1]).toMatchObject({ released: true });
    expect(conns[1].stream.destroyed).toBe(true);
    expect(failed).toEqual(['too_large']);
  }
});
