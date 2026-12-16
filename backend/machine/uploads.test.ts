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
import { copyUploadSource, LeasedUploadStore, receiveChunks } from './uploads.ts';

const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');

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

describe('LeasedUploadStore & pending leases', () => {
  test('rechecks the resolved upload directory before accepting the stream', async () => {
    const { hostDir, baseDir, targetDir } = uploadDirs();
    const link = join(targetDir, 'link');
    symlinkSync(baseDir, link);
    const store = new LeasedUploadStore({ hostDir, baseDir });
    const target = join(realpathSync(baseDir), 'protected');
    await expect(
      store.receiveAndCommit({
        path: join(link, 'protected'),
        chunks: chunkReaderOf(Buffer.from('data')),
        limit: 16,
        checkDir: (resolved) => {
          if (resolved === target) throw new Fail('refused', 403, 'protected');
        },
      }),
    ).rejects.toMatchObject({ code: 'refused' });
    expect(readdirSync(baseDir)).toEqual([]);
  });

  test.each(['resume', 'abort', 'expire', 'query'] as const)('%s leaves a replacement at a leased name untouched', async (action) => {
    const { hostDir, targetDir } = uploadDirs();
    const store = new LeasedUploadStore({ hostDir });
    const uploadId = 'lease-replaced';
    const req = { uploadId, path: join(targetDir, 'file'), totalBytes: 8, limit: 16 };
    await expect(store.receiveAndCommit({ ...req, chunks: chunkReaderOf(Buffer.from('data')) })).rejects.toMatchObject({
      code: 'incomplete',
    });
    const note = (await readLeaseNote(hostDir, uploadId))!;
    renameSync(note.path, note.path + '.old');
    writeFileSync(note.path, 'peer');
    if (action === 'resume') {
      await expect(store.receiveAndCommit({ ...req, offset: 4, chunks: chunkReaderOf(Buffer.from('more')) })).rejects.toMatchObject({
        code: 'upload_mismatch',
      });
    } else if (action === 'abort') await store.abort(uploadId);
    else if (action === 'expire') await sweepPending(hostDir, discard, note.leaseUntil);
    else expect(await store.query(uploadId)).toBeNull();
    expect(readFileSync(note.path, 'utf8')).toEqual('peer');
    expect(existsSync(req.path)).toBe(false);
    expect(await readLeaseNote(hostDir, uploadId)).toBeNull();
  });

  test.each(['abort', 'expiry', 'quota'] as const)('%s cannot retire the next writer of the same id', async (action) => {
    const { hostDir, targetDir } = uploadDirs();
    const uploadId = 'handoff-id';
    const req = { uploadId, path: join(targetDir, 'file'), totalBytes: 8, limit: 16 };
    const first = new LeasedUploadStore({ hostDir, now: () => 0, leaseMs: 100 });
    await expect(first.receiveAndCommit({ ...req, chunks: chunkReaderOf(Buffer.from('old!')) })).rejects.toMatchObject({
      code: 'incomplete',
    });

    const store = new LeasedUploadStore({ hostDir, now: () => (action === 'expiry' ? 100 : 1), maxStagedBytes: 0 });
    const pending = action === 'abort' ? store.abort(uploadId) : action === 'expiry' ? store.query(uploadId) : store.sweep();
    const resume = action === 'quota';
    // The old operation has yielded on disk. Start its successor without
    // waiting, then hold the stream until the cleanup has returned.
    await store.receiveAndCommit({
      ...req,
      offset: resume ? 4 : 0,
      chunks: chunkReaderOf(Buffer.from(resume ? 'more' : 'new data')),
      onReady: async () => {
        expect(await pending).toBe(action === 'abort' ? true : action === 'expiry' ? null : undefined);
        expect((await store.query(uploadId))?.offset).toBe(resume ? 4 : 0);
      },
    });
    expect(readFileSync(req.path, 'utf8')).toBe(resume ? 'old!more' : 'new data');
    expect(store.isActive(uploadId)).toBe(false);
  });

  test('abort can cancel a waiting body, but cannot undo a started in-place commit', async () => {
    const { hostDir, targetDir } = uploadDirs();
    const store = new LeasedUploadStore({ hostDir });
    const uploadId = 'commit-id';
    const path = join(targetDir, 'file');
    const link = path + '.link';
    writeFileSync(path, 'old');
    linkSync(path, link);
    const req = { uploadId, path, limit: 16, mode: 'overwrite' as const };
    await expect(
      store.receiveAndCommit({
        ...req,
        chunks: chunkReaderOf(Buffer.from('cancelled')),
        onReady: async () => {
          expect(await store.abort(uploadId)).toBe(true);
          expect(await readLeaseNote(hostDir, uploadId)).toBeNull();
        },
      }),
    ).rejects.toMatchObject({ code: 'cancelled' });
    expect(readFileSync(link, 'utf8')).toBe('old');
    await store.receiveAndCommit({
      ...req,
      chunks: chunkReaderOf(Buffer.from('new')),
      fill: async (fd, src) => {
        expect(await store.abort(uploadId)).toBe(false);
        await copyUploadSource(fd, src);
      },
    });
    expect(readFileSync(link, 'utf8')).toBe('new');
    expect(await store.query(uploadId)).toBeNull();
  });

  test('20 MiB upload cut at 13 MiB survives writer PID exit + sweepPending and resumes to exact SHA-256', async () => {
    const { hostDir, baseDir, targetDir } = uploadDirs();

    const total = 20 << 20;
    const cutoff = 13 << 20;
    const payload = Buffer.allocUnsafe(total);
    for (let i = 0; i < total; i += 4096) payload.writeUInt32BE(i, i);
    const expectedHash = sha256(payload);

    let clock = 1_700_000_000_000;
    const uploadId = 'upload-resume-test-0001';
    const fp = `v1:${total}:1000:abcd`;
    const targetPath = join(targetDir, 'dataset.bin');

    const store1 = new LeasedUploadStore({ hostDir, baseDir, now: () => clock });
    await expect(
      store1.receiveAndCommit({
        path: targetPath,
        mode: 'overwrite',
        chunks: chunkReaderOf(payload.subarray(0, cutoff), { cut: true }),
        limit: total + 1024,
        uploadId,
        offset: 0,
        totalBytes: total,
        sourceFingerprint: fp,
      }),
    ).rejects.toThrow();

    // Target file must NOT exist yet; staged temp file must exist with 0600 mode.
    expect(existsSync(targetPath)).toBe(false);
    const noteBefore = await readLeaseNote(hostDir, uploadId);
    expect(noteBefore).not.toBeNull();
    expect(noteBefore!.uploadId).toBe(uploadId);
    expect(existsSync(noteBefore!.path)).toBe(true);
    expect(statSync(noteBefore!.path).size).toBe(cutoff);
    if (process.platform !== 'win32') {
      expect(statSync(noteBefore!.path).mode & 0o777).toBe(0o600);
    }

    // Simulate 15s idle node exit: rewrite note with a guaranteed-dead PID,
    // advance clock by 30s (still well inside 24h lease), and run sweepPending().
    await writeLeaseNote(hostDir, {
      ...noteBefore!,
      pid: 999_999_999,
      start: 'dead-start-token',
    });
    clock += 30_000;
    await sweepPending(hostDir, discard, clock);

    // Staged partial file and lease note survive node restart!
    expect(existsSync(noteBefore!.path)).toBe(true);
    expect(await readLeaseNote(hostDir, uploadId)).not.toBeNull();

    // A brand-new LeasedUploadStore (new node process) queries offset and resumes the remaining 7 MiB.
    const store2 = new LeasedUploadStore({ hostDir, baseDir, now: () => clock });
    const lease = await store2.query(uploadId);
    expect(lease).not.toBeNull();
    expect(lease!.offset).toBe(cutoff);
    expect(lease!.totalBytes).toBe(total);
    expect(lease!.leaseExpiresAt).toBeGreaterThan(clock);

    const committed = await store2.receiveAndCommit({
      path: targetPath,
      mode: 'overwrite',
      chunks: chunkReaderOf(payload.subarray(cutoff)),
      limit: total + 1024,
      uploadId,
      offset: lease!.offset,
      prefixCheckCancelled: () => false,
      onReady: async (ready) => {
        expect(ready?.prefixSha256).toBe(sha256(payload.subarray(0, cutoff)));
      },
      totalBytes: total,
      sourceFingerprint: fp,
    });

    expect(committed.path).toBe(targetPath);
    expect(committed.stat.size).toBe(total);
    expect(sha256(readFileSync(committed.path))).toBe(expectedHash);
    expect(await readLeaseNote(hostDir, uploadId)).toBeNull();
    expect(readdirSync(targetDir)).toEqual(['dataset.bin']);
  });

  test('sweepPending removes expired leases and LRU-evicts oldest leases over quota; abort() destroys immediately', async () => {
    const { hostDir, baseDir, targetDir } = uploadDirs();

    let clock = 2_000_000_000_000;
    const leaseMs = 60_000;
    const store = new LeasedUploadStore({ hostDir, baseDir, leaseMs, maxStagedBytes: 100_000, now: () => clock });

    // Create 2 interrupted uploads of 600 bytes each (total 1200 > 1000 quota).
    const data = Buffer.alloc(1024, 0x42);
    await expect(
      store.receiveAndCommit({
        path: join(targetDir, 'a.bin'),
        chunks: chunkReaderOf(data.subarray(0, 600), { cut: true }),
        limit: 4096,
        uploadId: 'lease-older-00001',
        totalBytes: 1024,
        offset: 0,
      }),
    ).rejects.toThrow();
    const olderNote = (await readLeaseNote(hostDir, 'lease-older-00001'))!;
    expect(olderNote).not.toBeNull();

    clock += 10_000;
    await expect(
      store.receiveAndCommit({
        path: join(targetDir, 'b.bin'),
        chunks: chunkReaderOf(data.subarray(0, 600), { cut: true }),
        limit: 4096,
        uploadId: 'lease-newer-00002',
        totalBytes: 1024,
        offset: 0,
      }),
    ).rejects.toThrow();
    const newerNote = (await readLeaseNote(hostDir, 'lease-newer-00002'))!;
    expect(newerNote).not.toBeNull();

    // Quota sweep (1000 bytes cap) evicts the oldest leaseUntil first, keeping the newer one.
    await sweepPending(hostDir, discard, clock, { maxStagedBytes: 1000 });
    expect(existsSync(olderNote.path)).toBe(false);
    expect(await readLeaseNote(hostDir, 'lease-older-00001')).toBeNull();
    expect(existsSync(newerNote.path)).toBe(true);
    expect(await readLeaseNote(hostDir, 'lease-newer-00002')).not.toBeNull();

    // Explicit abort() immediately deletes staged partial and note.
    expect(await store.abort('lease-newer-00002')).toBe(true);
    expect(existsSync(newerNote.path)).toBe(false);
    expect(await store.query('lease-newer-00002')).toBeNull();

    // Expired lease is swept once now >= leaseUntil.
    await expect(
      store.receiveAndCommit({
        path: join(targetDir, 'c.bin'),
        chunks: chunkReaderOf(data.subarray(0, 400), { cut: true }),
        limit: 4096,
        uploadId: 'lease-expire-0003',
        totalBytes: 1024,
        offset: 0,
      }),
    ).rejects.toThrow();
    const expNote = (await readLeaseNote(hostDir, 'lease-expire-0003'))!;
    clock += leaseMs + 1;
    await sweepPending(hostDir, discard, clock, { maxStagedBytes: 10_000 });
    expect(existsSync(expNote.path)).toBe(false);
    expect(await readLeaseNote(hostDir, 'lease-expire-0003')).toBeNull();
  });

  test('offset mismatch and source fingerprint mismatch fail with 409 codes without corrupting partial file', async () => {
    const { hostDir, baseDir, targetDir } = uploadDirs();

    const store = new LeasedUploadStore({ hostDir, baseDir });
    const data = Buffer.alloc(4096, 0x55);
    const targetPath = join(targetDir, 'f.bin');
    await expect(
      store.receiveAndCommit({
        path: targetPath,
        chunks: chunkReaderOf(data.subarray(0, 1024), { cut: true }),
        limit: 8192,
        uploadId: 'lease-check-00001',
        totalBytes: 4096,
        offset: 0,
        sourceFingerprint: 'fp-original',
      }),
    ).rejects.toThrow();

    const errOffset = await store
      .receiveAndCommit({
        path: targetPath,
        chunks: chunkReaderOf(data.subarray(2048)),
        limit: 8192,
        uploadId: 'lease-check-00001',
        totalBytes: 4096,
        offset: 2048,
        sourceFingerprint: 'fp-original',
      })
      .catch((e) => e);
    expect([errOffset.code, errOffset.status]).toEqual(['offset_mismatch', 409]);

    const errFp = await store
      .receiveAndCommit({
        path: targetPath,
        chunks: chunkReaderOf(data.subarray(1024)),
        limit: 8192,
        uploadId: 'lease-check-00001',
        totalBytes: 4096,
        offset: 1024,
        sourceFingerprint: 'fp-mutated',
      })
      .catch((e) => e);
    expect([errFp.code, errFp.status]).toEqual(['upload_mismatch', 409]);

    // Original partial file is untouched at 1024 bytes.
    expect((await store.query('lease-check-00001'))?.offset).toBe(1024);
  });

  test('post-interrupt and incomplete-upload quota sweeps run after clearing active status', async () => {
    const { hostDir, baseDir, targetDir } = uploadDirs();

    let clock = 3_000_000_000_000;
    // Tight 500-byte quota: a single 600-byte interrupted upload must itself be
    // eligible for eviction once its active token is cleared (not skipped as active).
    const store = new LeasedUploadStore({ hostDir, baseDir, maxStagedBytes: 500, now: () => clock });
    const data = Buffer.alloc(1024, 0x33);

    await expect(
      store.receiveAndCommit({
        path: join(targetDir, 'over-quota-cut.bin'),
        chunks: chunkReaderOf(data.subarray(0, 600), { cut: true }),
        limit: 4096,
        uploadId: 'lease-over-cut001',
        totalBytes: 1024,
        offset: 0,
      }),
    ).rejects.toThrow();
    // Because sweep ran after active.delete(), the 600-byte staged file was evicted under the 500-byte cap.
    expect(await readLeaseNote(hostDir, 'lease-over-cut001')).toBeNull();
    expect(readdirSync(targetDir)).toEqual([]);

    // Same for the `incomplete` (clean EOF with size < totalBytes) branch:
    // keep a 400-byte partial first, then another 400-byte incomplete upload
    // (total 800 > 500) must trigger quota sweep and evict the older lease.
    await expect(
      store.receiveAndCommit({
        path: join(targetDir, 'inc-old.bin'),
        chunks: chunkReaderOf(data.subarray(0, 400), { cut: false }),
        limit: 4096,
        uploadId: 'lease-inc-old0001',
        totalBytes: 1024,
        offset: 0,
      }),
    ).rejects.toMatchObject({ code: 'incomplete', status: 409 });
    const oldIncNote = await readLeaseNote(hostDir, 'lease-inc-old0001');
    expect(oldIncNote).not.toBeNull();

    clock += 5_000;
    await expect(
      store.receiveAndCommit({
        path: join(targetDir, 'inc-new.bin'),
        chunks: chunkReaderOf(data.subarray(0, 400), { cut: false }),
        limit: 4096,
        uploadId: 'lease-inc-new0002',
        totalBytes: 1024,
        offset: 0,
      }),
    ).rejects.toMatchObject({ code: 'incomplete', status: 409 });

    expect(await readLeaseNote(hostDir, 'lease-inc-old0001')).toBeNull();
    expect(existsSync(oldIncNote!.path)).toBe(false);
    expect(await readLeaseNote(hostDir, 'lease-inc-new0002')).not.toBeNull();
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
    const root = tempDir('fsops-unique-');
    const hostDir = join(root, 'host');
    const targetDir = join(root, 'work');
    mkdirSync(hostDir, { recursive: true, mode: 0o700 });
    mkdirSync(targetDir, { recursive: true, mode: 0o700 });
    const existingPath = join(targetDir, 'secret.txt');
    writeFileSync(existingPath, 'do-not-clobber');

    const store = new LeasedUploadStore({ hostDir });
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
