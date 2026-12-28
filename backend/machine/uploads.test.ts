// Tests for LeasedUploadStore, pending lease survival/expiry/LRU quota
// eviction, duplex earlyReply ENOSPC fast-fail, and legacy hub drain compat.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { duplexPair, PassThrough } from 'node:stream';
import { ChunkReader, ChunkWriter, Op, readLine, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import { Fail } from '#shared/lib/fail.ts';
import { discard } from '#shared/lib/log.ts';
import { Reader } from '#shared/lib/streamio.ts';
import { Session as Yamux } from '#shared/proto/yamux.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { sendChunks } from '#kernel/http/body.ts';
import { serveFS } from './fsops.ts';
import type { Conn } from './stream.ts';
import { readLeaseNote, sweepPending, writeLeaseNote } from './pending.ts';
import { fileStamp } from './sys/file-stamp.ts';
import { copyUploadSource, LeasedUploadStore, openWriteTarget, receiveChunks } from './uploads.ts';

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

type ReceiveOpts = Omit<Parameters<LeasedUploadStore['receiveAndCommit']>[0], 'chunks'>;
type StoreOpts = NonNullable<ConstructorParameters<typeof LeasedUploadStore>[0]>;

/** Builds a ChunkReader containing framed chunks of `data`, optionally cut off
 * cleanly (EOF without the end marker, simulating a dropped connection). */
function chunkReaderOf(data: Buffer, opts: { cut?: boolean; chunkSize?: number } = {}): ChunkReader {
  const pt = new PassThrough();
  const cw = new ChunkWriter(pt);
  const chunkSize = opts.chunkSize ?? 256 << 10;
  void (async () => {
    for (let off = 0; off < data.length; off += chunkSize) {
      await cw.write(data.subarray(off, Math.min(off + chunkSize, data.length)));
    }
    if (!opts.cut) await cw.finish();
    pt.end();
  })();
  return new ChunkReader(new Reader(pt));
}

function uploadDirs() {
  const root = tempDir('uploads-');
  const hostDir = join(root, 'host');
  const baseDir = join(root, 'data');
  const targetDir = join(root, 'work');
  for (const dir of [hostDir, baseDir, targetDir]) mkdirSync(dir, { mode: 0o700 });
  return { hostDir, baseDir, targetDir };
}

/** Sends `data` through `store.receiveAndCommit`, optionally cutting the stream without an end marker. */
function sendUpload(store: LeasedUploadStore, data: Buffer | string, opts: ReceiveOpts & { cut?: boolean }) {
  const { cut, ...rest } = opts;
  const buf = typeof data === 'string' ? Buffer.from(data) : data;
  return store.receiveAndCommit({ ...rest, chunks: chunkReaderOf(buf, { cut }) });
}

/** Stages a failing/interrupted upload, asserts its rejection, and returns its persisted lease note. */
async function stageInterrupted(
  store: LeasedUploadStore,
  hostDir: string,
  data: Buffer | string,
  opts: ReceiveOpts & { cut?: boolean; expectErr?: Record<string, unknown> },
) {
  const { expectErr, ...rest } = opts;
  const rejects = expect(sendUpload(store, data, rest)).rejects;
  if (expectErr) await rejects.toMatchObject(expectErr);
  else await rejects.toThrow();
  return rest.uploadId ? readLeaseNote(hostDir, rest.uploadId) : null;
}

/** Creates isolated upload directories with a controllable fake clock and store factory. */
function uploadFixture(opts: { useBaseDir?: boolean; leaseMs?: number; maxStagedBytes?: number; startClock?: number } = {}) {
  const dirs = uploadDirs();
  let clock = opts.startClock ?? 1_700_000_000_000;
  const makeStore = (overrides: Omit<StoreOpts, 'hostDir' | 'baseDir'> = {}) =>
    new LeasedUploadStore({
      hostDir: dirs.hostDir,
      ...(opts.useBaseDir ? { baseDir: dirs.baseDir } : {}),
      ...(opts.leaseMs !== undefined ? { leaseMs: opts.leaseMs } : {}),
      ...(opts.maxStagedBytes !== undefined ? { maxStagedBytes: opts.maxStagedBytes } : {}),
      now: () => clock,
      ...overrides,
    });
  return {
    ...dirs,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    store: makeStore(),
    makeStore,
  };
}

describe('LeasedUploadStore & pending leases', () => {
  test('a new host cannot publish a stage while the previous writer still owns its descriptor', async () => {
    const { targetDir, store, makeStore } = uploadFixture();
    const next = makeStore();
    const opts = { path: join(targetDir, 'data'), limit: 10, totalBytes: 6, uploadId: 'transfer-lock' };
    await expect(
      sendUpload(store, 'abc', {
        ...opts,
        cut: true,
        onReady: async () => {
          await expect(sendUpload(next, 'bad', opts)).rejects.toMatchObject({ code: 'busy' });
          expect(existsSync(opts.path)).toBe(false);
        },
      }),
    ).rejects.toThrow();
    await sendUpload(next, 'def', { ...opts, offset: 3 });
    expect(readFileSync(opts.path, 'utf8')).toBe('abcdef');
  });
  test('rechecks the resolved upload directory before accepting the stream', async () => {
    const { baseDir, targetDir, store } = uploadFixture({ useBaseDir: true });
    const link = join(targetDir, 'link');
    symlinkSync(baseDir, link);
    const target = join(realpathSync(baseDir), 'protected');
    await expect(
      sendUpload(store, 'data', {
        path: join(link, 'protected'),
        limit: 16,
        checkDir: (resolved) => {
          if (resolved === target) throw new Fail('refused', 403, 'protected');
        },
      }),
    ).rejects.toMatchObject({ code: 'refused' });
    expect(readdirSync(baseDir)).toEqual([]);
  });

  test.each(['resume', 'abort', 'expire', 'query'] as const)('%s leaves a replacement at a leased name untouched', async (action) => {
    const { hostDir, targetDir, store } = uploadFixture();
    const uploadId = 'lease-replaced';
    const req = { uploadId, path: join(targetDir, 'file'), totalBytes: 8, limit: 16 };
    const note = (await stageInterrupted(store, hostDir, 'data', { ...req, expectErr: { code: 'incomplete' } }))!;
    renameSync(note.path, note.path + '.old');
    writeFileSync(note.path, 'peer');
    if (action === 'resume') {
      await expect(sendUpload(store, 'more', { ...req, offset: 4 })).rejects.toMatchObject({ code: 'upload_mismatch' });
    } else if (action === 'abort') await store.abort(uploadId);
    else if (action === 'expire') await sweepPending(hostDir, discard, note.leaseUntil);
    else expect(await store.query(uploadId)).toBeNull();
    expect(readFileSync(note.path, 'utf8')).toEqual('peer');
    expect(existsSync(req.path)).toBe(false);
    expect(await readLeaseNote(hostDir, uploadId)).toBeNull();
  });

  test.each(['abort', 'expiry', 'quota'] as const)('%s cannot retire the next writer of the same id', async (action) => {
    const { hostDir, targetDir, makeStore } = uploadFixture();
    const uploadId = 'handoff-id';
    const req = { uploadId, path: join(targetDir, 'file'), totalBytes: 8, limit: 16 };
    const first = makeStore({ now: () => 0, leaseMs: 100 });
    await stageInterrupted(first, hostDir, 'old!', { ...req, expectErr: { code: 'incomplete' } });

    const store = makeStore({ now: () => (action === 'expiry' ? 100 : 1), maxStagedBytes: 0 });
    const pending = action === 'abort' ? store.abort(uploadId) : action === 'expiry' ? store.query(uploadId) : store.sweep();
    const resume = action === 'quota';
    // The old operation has yielded on disk. Start its successor without
    // waiting, then hold the stream until the cleanup has returned.
    await sendUpload(store, resume ? 'more' : 'new data', {
      ...req,
      offset: resume ? 4 : 0,
      onReady: async () => {
        expect(await pending).toBe(action === 'abort' ? true : action === 'expiry' ? null : undefined);
        expect((await store.query(uploadId))?.offset).toBe(resume ? 4 : 0);
      },
    });
    expect(readFileSync(req.path, 'utf8')).toBe(resume ? 'old!more' : 'new data');
    expect(store.isActive(uploadId)).toBe(false);
  });

  test('abort can cancel a waiting body, but cannot undo a started in-place commit', async () => {
    const { hostDir, targetDir, store } = uploadFixture();
    const uploadId = 'commit-id';
    const path = join(targetDir, 'file');
    const link = path + '.link';
    writeFileSync(path, 'old');
    linkSync(path, link);
    const req = { uploadId, path, limit: 16, mode: 'overwrite' as const };
    await expect(
      sendUpload(store, 'cancelled', {
        ...req,
        onReady: async () => {
          expect(await store.abort(uploadId)).toBe(true);
          expect(await readLeaseNote(hostDir, uploadId)).toBeNull();
        },
      }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(readFileSync(link, 'utf8')).toBe('old');
    await sendUpload(store, 'new', {
      ...req,
      fill: async (fd, src) => {
        expect(await store.abort(uploadId)).toBe(false);
        await copyUploadSource(fd, src);
      },
    });
    expect(readFileSync(link, 'utf8')).toBe('new');
    expect((await store.query(uploadId))?.commit).toEqual({ state: 'committed', path });
  });

  test('20 MiB upload cut at 13 MiB survives writer PID exit + sweepPending and resumes to exact SHA-256', async () => {
    const fx = uploadFixture({ useBaseDir: true });

    const total = 20 << 20;
    const cutoff = 13 << 20;
    const payload = Buffer.allocUnsafe(total);
    for (let i = 0; i < total; i += 4096) payload.writeUInt32BE(i, i);
    const expectedHash = sha256(payload);

    const uploadId = 'upload-resume-test-0001';
    const fp = `v1:${total}:1000:abcd`;
    const targetPath = join(fx.targetDir, 'dataset.bin');
    const baseReq = {
      path: targetPath,
      mode: 'overwrite' as const,
      limit: total + 1024,
      uploadId,
      totalBytes: total,
      sourceFingerprint: fp,
    };

    const noteBefore = await stageInterrupted(fx.store, fx.hostDir, payload.subarray(0, cutoff), {
      ...baseReq,
      offset: 0,
      cut: true,
    });

    // Target file must NOT exist yet; staged temp file must exist with 0600 mode.
    expect(existsSync(targetPath)).toBe(false);
    expect(noteBefore).not.toBeNull();
    expect(noteBefore!.uploadId).toBe(uploadId);
    expect(existsSync(noteBefore!.path)).toBe(true);
    expect(statSync(noteBefore!.path).size).toBe(cutoff);
    if (process.platform !== 'win32') {
      expect(statSync(noteBefore!.path).mode & 0o777).toBe(0o600);
    }

    // Simulate 15s idle node exit: rewrite note with a guaranteed-dead PID,
    // advance clock by 30s (still well inside 24h lease), and run sweepPending().
    await writeLeaseNote(fx.hostDir, {
      ...noteBefore!,
      pid: 999_999_999,
      start: 'dead-start-token',
    });
    fx.advance(30_000);
    await sweepPending(fx.hostDir, discard, fx.now());

    // Staged partial file and lease note survive node restart!
    expect(existsSync(noteBefore!.path)).toBe(true);
    expect(await readLeaseNote(fx.hostDir, uploadId)).not.toBeNull();

    // A brand-new LeasedUploadStore (new node process) queries offset and resumes the remaining 7 MiB.
    const store2 = fx.makeStore();
    const lease = await store2.query(uploadId);
    expect(lease).not.toBeNull();
    expect(lease!.offset).toBe(cutoff);
    expect(lease!.totalBytes).toBe(total);
    expect(lease!.leaseExpiresAt).toBeGreaterThan(fx.now());

    const committed = await sendUpload(store2, payload.subarray(cutoff), {
      ...baseReq,
      offset: lease!.offset,
      verifyPrefix: new PassThrough(),
      onReady: async (ready) => {
        expect(ready?.prefixSha256).toBe(sha256(payload.subarray(0, cutoff)));
      },
    });

    expect(committed.path).toBe(targetPath);
    expect(committed.stat.size).toBe(total);
    expect(sha256(readFileSync(committed.path))).toBe(expectedHash);
    expect((await fx.makeStore().query(uploadId))?.commit).toEqual({ state: 'committed', path: join(fx.targetDir, 'dataset.bin') });
    expect(readdirSync(fx.targetDir)).toEqual(['dataset.bin']);
  });

  test('a lost receipt is reconciled by the published inode, including a numbered destination', async () => {
    const { targetDir, hostDir, store, makeStore, advance } = uploadFixture({ leaseMs: 100 });
    const path = join(targetDir, 'same.txt');
    writeFileSync(path, 'previous');
    const uploadId = 'lost-receipt';
    const opts = { uploadId, path, limit: 32 };
    const result = await sendUpload(store, 'verified', opts);
    const expected = join(targetDir, 'same-1.txt');
    expect(result.path).toBe(expected);
    const next = makeStore();
    expect((await next.query(uploadId))?.commit).toEqual({ state: 'committed', path: expected });
    const note = (await readLeaseNote(hostDir, uploadId))!;
    // A writer killed after rename left only the pre-publication record.
    await writeLeaseNote(hostDir, { ...note, commit: { state: 'pending', path: expected } });
    expect((await next.query(uploadId))?.commit).toEqual({ state: 'committed', path: expected });
    expect(await next.abort(uploadId)).toBe(false);
    await expect(sendUpload(next, 'verified', opts)).rejects.toMatchObject({ code: 'upload_committed' });
    expect(readdirSync(targetDir).sort()).toEqual(['same-1.txt', 'same.txt']);
    renameSync(expected, expected + '.old');
    writeFileSync(expected, 'replaced');
    expect((await next.query(uploadId))?.commit).toEqual({ state: 'unknown' });
    advance(101);
    await next.sweep();
    expect(await next.query(uploadId)).toBeNull();
    expect(readFileSync(expected, 'utf8')).toBe('replaced');
  });

  test('sweepPending removes expired leases and LRU-evicts oldest leases over quota; abort() destroys immediately', async () => {
    const leaseMs = 60_000;
    const fx = uploadFixture({ useBaseDir: true, leaseMs, maxStagedBytes: 100_000, startClock: 2_000_000_000_000 });

    // Create 2 interrupted uploads of 600 bytes each (total 1200 > 1000 quota).
    const data = Buffer.alloc(1024, 0x42);
    const stage = (name: string, uploadId: string, bytes: number) =>
      stageInterrupted(fx.store, fx.hostDir, data.subarray(0, bytes), {
        path: join(fx.targetDir, name),
        limit: 4096,
        uploadId,
        totalBytes: 1024,
        offset: 0,
        cut: true,
      });

    const olderNote = (await stage('a.bin', 'lease-older-00001', 600))!;
    expect(olderNote).not.toBeNull();

    fx.advance(10_000);
    const newerNote = (await stage('b.bin', 'lease-newer-00002', 600))!;
    expect(newerNote).not.toBeNull();

    // Quota sweep (1000 bytes cap) evicts the oldest leaseUntil first, keeping the newer one.
    await sweepPending(fx.hostDir, discard, fx.now(), { maxStagedBytes: 1000 });
    expect(existsSync(olderNote.path)).toBe(false);
    expect(await readLeaseNote(fx.hostDir, 'lease-older-00001')).toBeNull();
    expect(existsSync(newerNote.path)).toBe(true);
    expect(await readLeaseNote(fx.hostDir, 'lease-newer-00002')).not.toBeNull();

    // Explicit abort() immediately deletes staged partial and note.
    expect(await fx.store.abort('lease-newer-00002')).toBe(true);
    expect(existsSync(newerNote.path)).toBe(false);
    expect(await fx.store.query('lease-newer-00002')).toBeNull();

    // Expired lease is swept once now >= leaseUntil.
    const expNote = (await stage('c.bin', 'lease-expire-0003', 400))!;
    fx.advance(leaseMs + 1);
    await sweepPending(fx.hostDir, discard, fx.now(), { maxStagedBytes: 10_000 });
    expect(existsSync(expNote.path)).toBe(false);
    expect(await readLeaseNote(fx.hostDir, 'lease-expire-0003')).toBeNull();
  });

  test('offset mismatch and source fingerprint mismatch fail with 409 codes without corrupting partial file', async () => {
    const { hostDir, targetDir, store } = uploadFixture({ useBaseDir: true });
    const data = Buffer.alloc(4096, 0x55);
    const baseReq = {
      path: join(targetDir, 'f.bin'),
      limit: 8192,
      uploadId: 'lease-check-00001',
      totalBytes: 4096,
      sourceFingerprint: 'fp-original',
    };
    await stageInterrupted(store, hostDir, data.subarray(0, 1024), { ...baseReq, offset: 0, cut: true });

    await expect(sendUpload(store, data.subarray(2048), { ...baseReq, offset: 2048 })).rejects.toMatchObject({
      code: 'offset_mismatch',
      status: 409,
    });

    await expect(
      sendUpload(store, data.subarray(1024), { ...baseReq, offset: 1024, sourceFingerprint: 'fp-mutated' }),
    ).rejects.toMatchObject({
      code: 'upload_mismatch',
      status: 409,
    });

    // Omitting sourceFingerprint on resume of a fingerprinted lease fails closed.
    const { sourceFingerprint: _omitted, ...noFp } = baseReq;
    await expect(sendUpload(store, data.subarray(1024), { ...noFp, offset: 1024 })).rejects.toMatchObject({
      code: 'upload_mismatch',
      status: 409,
    });

    // Switching conflict mode (rename -> overwrite) on resume fails closed.
    await expect(sendUpload(store, data.subarray(1024), { ...baseReq, offset: 1024, mode: 'overwrite' })).rejects.toMatchObject({
      code: 'upload_mismatch',
      status: 409,
    });

    // Original partial file is untouched at 1024 bytes.
    expect((await store.query('lease-check-00001'))?.offset).toBe(1024);
  });

  test('post-interrupt and incomplete-upload quota sweeps run after clearing active status', async () => {
    // Tight 500-byte quota: a single 600-byte interrupted upload must itself be
    // eligible for eviction once its active token is cleared (not skipped as active).
    const fx = uploadFixture({ useBaseDir: true, maxStagedBytes: 500, startClock: 3_000_000_000_000 });
    const data = Buffer.alloc(1024, 0x33);

    const cutNote = await stageInterrupted(fx.store, fx.hostDir, data.subarray(0, 600), {
      path: join(fx.targetDir, 'over-quota-cut.bin'),
      limit: 4096,
      uploadId: 'lease-over-cut001',
      totalBytes: 1024,
      offset: 0,
      cut: true,
    });
    // Because sweep ran after active.delete(), the 600-byte staged file was evicted under the 500-byte cap.
    expect(cutNote).toBeNull();
    expect(readdirSync(fx.targetDir)).toEqual([]);

    // Same for the `incomplete` (clean EOF with size < totalBytes) branch:
    // keep a 400-byte partial first, then another 400-byte incomplete upload
    // (total 800 > 500) must trigger quota sweep and evict the older lease.
    const oldIncNote = await stageInterrupted(fx.store, fx.hostDir, data.subarray(0, 400), {
      path: join(fx.targetDir, 'inc-old.bin'),
      limit: 4096,
      uploadId: 'lease-inc-old0001',
      totalBytes: 1024,
      offset: 0,
      cut: false,
      expectErr: { code: 'incomplete', status: 409 },
    });
    expect(oldIncNote).not.toBeNull();

    fx.advance(5_000);
    const newIncNote = await stageInterrupted(fx.store, fx.hostDir, data.subarray(0, 400), {
      path: join(fx.targetDir, 'inc-new.bin'),
      limit: 4096,
      uploadId: 'lease-inc-new0002',
      totalBytes: 1024,
      offset: 0,
      cut: false,
      expectErr: { code: 'incomplete', status: 409 },
    });

    expect(await readLeaseNote(fx.hostDir, 'lease-inc-old0001')).toBeNull();
    expect(existsSync(oldIncNote!.path)).toBe(false);
    expect(newIncNote).not.toBeNull();
  });

  test('concurrent same-name rename uploads claim distinct names without clobbering or interleaving bytes', async () => {
    const { targetDir, store } = uploadFixture();
    const target = join(targetDir, 'same.txt');
    let readyCount = 0;
    let releaseBoth!: () => void;
    const bothReady = new Promise<void>((r) => (releaseBoth = r));
    const waitBoth = async () => {
      if (++readyCount === 2) releaseBoth();
      await bothReady;
    };

    const [a, b] = await Promise.all([
      sendUpload(store, 'AAAA', { path: target, mode: 'rename', limit: 64, onReady: waitBoth }),
      sendUpload(store, 'BBBB', { path: target, mode: 'rename', limit: 64, onReady: waitBoth }),
    ]);
    expect([a.path, b.path].sort()).toEqual([join(targetDir, 'same-1.txt'), join(targetDir, 'same.txt')]);
    expect([readFileSync(a.path, 'utf8'), readFileSync(b.path, 'utf8')].sort()).toEqual(['AAAA', 'BBBB']);
    expect(readdirSync(targetDir).sort()).toEqual(['same-1.txt', 'same.txt']);
  });

  test('interleaved leased same-name uploads keep independent staged data and preserve the completed sibling', async () => {
    const { hostDir, targetDir, store } = uploadFixture();
    const target = join(targetDir, 'report.bin');

    await stageInterrupted(store, hostDir, 'AAAA', {
      path: target,
      mode: 'rename',
      limit: 64,
      uploadId: 'same-name-lease-a',
      totalBytes: 8,
      sourceFingerprint: 'fp-a',
      cut: true,
    });

    const sibling = await sendUpload(store, 'BBBBBBBB', {
      path: target,
      mode: 'rename',
      limit: 64,
      uploadId: 'same-name-lease-b',
      totalBytes: 8,
      sourceFingerprint: 'fp-b',
    });
    expect(sibling.path).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe('BBBBBBBB');

    const resumed = await sendUpload(store, 'aaaa', {
      path: target,
      mode: 'rename',
      limit: 64,
      uploadId: 'same-name-lease-a',
      offset: 4,
      totalBytes: 8,
      sourceFingerprint: 'fp-a',
    });
    expect(resumed.path).toBe(join(targetDir, 'report-1.bin'));
    expect(readFileSync(target, 'utf8')).toBe('BBBBBBBB');
    expect(readFileSync(resumed.path, 'utf8')).toBe('AAAAaaaa');
  });

  test('concurrent same-name overwrite rejects the displaced writer with conflict, and same-length same-mtime overwrite updates fileStamp', async () => {
    const { targetDir, store } = uploadFixture();
    const target = join(targetDir, 'target.txt');
    const fixed = new Date(1_700_000_000_000);
    writeFileSync(target, 'v000');
    utimesSync(target, fixed, fixed);

    // Barrier right after opening v000's inode so both concurrent overwrite uploads hold the same target descriptor before either commits.
    let opened = 0;
    const bothOpened = Promise.withResolvers<void>();
    const openTarget = async (p: string) => {
      const fd = await openWriteTarget(p);
      if (++opened === 2) bothOpened.resolve();
      await bothOpened.promise;
      return fd;
    };
    const first = sendUpload(store, 'v111', { path: target, mode: 'overwrite', mtimeMs: fixed.getTime(), limit: 64, openTarget });
    const second = sendUpload(store, 'v222', { path: target, mode: 'overwrite', mtimeMs: fixed.getTime(), limit: 64, openTarget });

    const results = await Promise.allSettled([first, second]);
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<typeof first>> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ code: 'conflict', status: 409 });

    // Single-link same-length, same-mtime overwrite swaps inodes (distinct fileStamp); hard-linked overwrite rewrites the shared inode in place.
    const stampBefore = fileStamp(statSync(target));
    const swapped = await sendUpload(store, 'v333', { path: target, mode: 'overwrite', mtimeMs: fixed.getTime(), limit: 64 });
    expect([swapped.stat.size, Math.floor(swapped.stat.mtimeMs)]).toEqual([4, fixed.getTime()]);
    expect(fileStamp(swapped.stat)).not.toBe(stampBefore);
    expect(readFileSync(target, 'utf8')).toBe('v333');

    const alias = join(targetDir, 'target-link.txt');
    linkSync(target, alias);
    const inPlace = await sendUpload(store, 'v444', { path: target, mode: 'overwrite', mtimeMs: fixed.getTime(), limit: 64 });
    expect([inPlace.stat.size, Math.floor(inPlace.stat.mtimeMs)]).toEqual([4, fixed.getTime()]);
    expect(fileStamp(inPlace.stat)).toBe(fileStamp(statSync(target)));
    expect(inPlace.stat.ino).toBe(statSync(alias).ino);
    expect([readFileSync(target, 'utf8'), readFileSync(alias, 'utf8')]).toEqual(['v444', 'v444']);
  });
});

async function upload(serve: (conn: Conn) => Promise<void>, send: (conn: Conn) => Promise<Reply>): Promise<Reply> {
  const [a, b] = duplexPair();
  const client = new Yamux(a, true);
  const server = new Yamux(b, false);
  try {
    const [request, response] = await Promise.all([client.open(), server.accept()]);
    const [reply] = await Promise.all([
      send({ stream: request, reader: new Reader(request) }),
      serve({ stream: response, reader: new Reader(response) }).finally(() => response.end()),
    ]);
    return reply;
  } finally {
    client.close();
    server.close();
  }
}

describe('duplex earlyReply ENOSPC fast-fail and legacy hub drain compatibility', () => {
  const failure = { ok: false, code: 'no_space', error: 'no space left on device' } satisfies Reply;
  const fullDisk =
    (earlyStop: boolean, failAt: number) =>
    async ({ reader, stream }: Conn) => {
      let written = 0;
      const receiving = receiveChunks(
        new ChunkReader(reader),
        200 << 20,
        (chunk) => {
          written += chunk.byteLength;
          if (written >= failAt) throw Object.assign(new Error(failure.error), { code: 'ENOSPC' });
        },
        { earlyStop },
      );
      await expect(receiving).rejects.toMatchObject({ code: 'ENOSPC' });
      await writeLine(stream, failure);
    };

  test('earlyReply stops pulling the HTTP body when the machine runs out of space', async () => {
    let pulledBytes = 0;
    const totalToSend = 100 << 20;
    const chunk = Buffer.alloc(64 << 10, 0x61);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulledBytes >= totalToSend) {
          controller.close();
          return;
        }
        pulledBytes += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });

    const req = new Request('http://hub/upload', {
      method: 'POST',
      body,
      ...({ duplex: 'half' } as object),
    });
    const reply = await upload(fullDisk(true, 1 << 20), (conn) => sendChunks(conn, req, 200 << 20, { earlyReply: true }));
    expect(reply).toEqual(failure);
    // Must stop well before draining the remaining ~99 MiB.
    expect(pulledBytes).toBeLessThan(10 << 20);
  });

  test('a legacy hub finishes sending before reading the no_space reply', async () => {
    const reply = await upload(fullDisk(false, 256 << 10), async ({ stream, reader }) => {
      // Drain all 2 MiB, well beyond the initial 256 KiB yamux window.
      const writer = new ChunkWriter(stream);
      const block = Buffer.alloc(64 << 10, 0x62);
      for (let i = 0; i < 32; i++) await writer.write(block);
      await writer.finish();
      return readLine<Reply>(reader);
    });
    expect(reply).toEqual(failure);
  });
});

describe('serveFsWrite unique non-replace enforcement', () => {
  function runFsWrite(header: Header, path: string, body: string, hostDir: string, store: LeasedUploadStore) {
    return upload(
      (conn) => serveFS(conn, header, path, undefined, hostDir, store),
      async ({ stream, reader }) => {
        const ready = await readLine<Reply>(reader);
        if (!ready.ok) return ready;
        const writer = new ChunkWriter(stream);
        await writer.write(Buffer.from(body, 'utf8'));
        await writer.finish();
        return readLine<Reply>(reader);
      },
    );
  }

  test('ignores upload_mode: overwrite whenever h.unique is true', async () => {
    const { hostDir, targetDir, store } = uploadFixture();
    const existingPath = join(targetDir, 'secret.txt');
    writeFileSync(existingPath, 'do-not-clobber');

    const rep = await runFsWrite(
      { op: Op.FsWrite, path: existingPath, unique: true, upload_mode: 'overwrite' },
      existingPath,
      'attacker-data',
      hostDir,
      store,
    );

    expect(rep.ok).toBe(true);
    expect(rep.stat?.path).toBe(join(targetDir, 'secret-1.txt'));
    expect(readFileSync(existingPath, 'utf8')).toBe('do-not-clobber');
    expect(readFileSync(join(targetDir, 'secret-1.txt'), 'utf8')).toBe('attacker-data');

    // Non-overwrite mode ('fail') is still honored when h.unique is true.
    const failRep = await runFsWrite(
      { op: Op.FsWrite, path: existingPath, unique: true, upload_mode: 'fail' },
      existingPath,
      'fail-data',
      hostDir,
      store,
    );
    expect(failRep.ok).toBe(false);
    expect(failRep.code).toBe('exists');
    expect(readFileSync(existingPath, 'utf8')).toBe('do-not-clobber');
  });
});
