import { describe, expect, test } from 'bun:test';
import { closeSync, mkdtempSync, openSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NotRegular } from '#shared/host/regular.ts';
import {
  advancePrefix,
  advancePrefixSync,
  computePrefix,
  computePrefixSync,
  fileStatProof,
  hashRowSnapshot,
  isNewlineBoundary,
  mutableFileStamp,
  parsePrefixProof,
  sampleOffsets,
  sqliteStamp,
  verifyPrefix,
  verifyPrefixSync,
} from './version.ts';

function tempDir(prefix = 'version-'): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(posix.join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Overwrites bytes at `pos` in place without truncating or replacing the inode. */
function patchInPlace(path: string, pos: number, content: string | Buffer): void {
  const fd = openSync(path, 'r+');
  try {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : content;
    writeSync(fd, buf, 0, buf.length, pos);
  } finally {
    closeSync(fd);
  }
}

describe('version & prefix verification policies', () => {
  test('full PrefixProof detects a 1-byte mid-file edit even when the trailing 4 KiB before off is unchanged', async () => {
    const t = tempDir();
    try {
      const f = posix.join(t.dir, 'log.jsonl');
      const head = '{"id":1,"tokens":100}\n';
      const pad = '{"pad":"' + 'a'.repeat(5000) + '"}\n';
      const initial = head + pad;
      writeFileSync(f, initial, 'utf8');
      const off = Buffer.byteLength(initial);

      let fh = await open(f, 'r');
      let proof;
      try {
        proof = await computePrefix(fh, off, { requireNewline: true });
        expect(proof?.mode).toBe('full');
        expect(proof?.off).toBe(off);
      } finally {
        await fh.close();
      }

      // Pure append verifies and advances incrementally without re-reading [0, off).
      const extra = '{"id":2,"tokens":200}\n';
      writeFileSync(f, initial + extra, 'utf8');
      fh = await open(f, 'r');
      try {
        const ok = await verifyPrefix(fh, off, proof, { requireNewline: true });
        expect(ok.ok).toBe(true);
        if (!ok.ok) throw new Error('expected ok');
        expect(ok.hash).toBeDefined();
        const nextOff = off + Buffer.byteLength(extra);
        const nextProof = await advancePrefix(fh, off, nextOff, ok.hash, { requireNewline: true });
        const freshProof = await computePrefix(fh, nextOff, { requireNewline: true });
        expect(nextProof).toEqual(freshProof);
      } finally {
        await fh.close();
      }

      // In-place 1-byte edit at offset 17 (5000+ bytes before off; last 4 KiB tail untouched!).
      patchInPlace(f, head.indexOf('100'), '900');
      fh = await open(f, 'r');
      try {
        const failed = await verifyPrefix(fh, off, proof, { requireNewline: true });
        expect(failed.ok).toBe(false);
      } finally {
        await fh.close();
      }
    } finally {
      t.cleanup();
    }
  });

  test('sampled PrefixProof transitions above maxFullPrefixBytes and catches head, interior, and tail edits', async () => {
    const t = tempDir();
    try {
      const f = posix.join(t.dir, 'huge.jsonl');
      const line = '{"x":"' + '0'.repeat(120) + '"}\n'; // 128 bytes
      const lines = Array.from({ length: 128 }, (_, i) => line.replace('"0', `"${String(i % 10)}`)).join('');
      writeFileSync(f, lines, 'utf8');
      const off = Buffer.byteLength(lines); // 16384 bytes
      const opts = { maxFullPrefixBytes: 4096, windowBytes: 256, anchors: 8, requireNewline: true };

      const offsets = sampleOffsets(off, 256, 8);
      expect(offsets[0]).toBe(0);
      expect(offsets.at(-1)).toBe(off - 256);
      expect(offsets.length).toBe(8);

      const fh = await open(f, 'r');
      try {
        const proof = await computePrefix(fh, off, opts);
        expect(proof?.mode).toBe('sampled');
        expect((await verifyPrefix(fh, off, proof, opts)).ok).toBe(true);

        // Append a trailing line so size > off; anchor edits must still be caught even alongside growth.
        writeFileSync(f, lines + line, 'utf8');
        expect((await verifyPrefix(fh, off, proof, opts)).ok).toBe(true);

        // Edit at head anchor -> caught.
        patchInPlace(f, 10, 'Z');
        expect((await verifyPrefix(fh, off, proof, opts)).ok).toBe(false);
        patchInPlace(f, 10, '0');
        expect((await verifyPrefix(fh, off, proof, opts)).ok).toBe(true);

        // Edit at an interior anchor -> caught.
        const midAnchor = offsets[Math.floor(offsets.length / 2)]!;
        patchInPlace(f, midAnchor + 16, 'Q');
        expect((await verifyPrefix(fh, off, proof, opts)).ok).toBe(false);
        patchInPlace(f, midAnchor + 16, '0');
        expect((await verifyPrefix(fh, off, proof, opts)).ok).toBe(true);

        // Edit at tail anchor -> caught.
        patchInPlace(f, off - 10, 'W');
        expect((await verifyPrefix(fh, off, proof, opts)).ok).toBe(false);
      } finally {
        await fh.close();
      }
    } finally {
      t.cleanup();
    }
  });

  test('sampled PrefixProof invalidates on non-anchor in-place edit (ctime change without growth) and inode replacement while allowing pure appends', async () => {
    const t = tempDir();
    try {
      const f = posix.join(t.dir, 'compact.jsonl');
      const line = '{"x":"' + '0'.repeat(120) + '"}\n'; // 128 bytes
      const lines = Array.from({ length: 128 }, (_, i) => line.replace('"0', `"${String(i % 10)}`)).join('');
      writeFileSync(f, lines, 'utf8');
      const off = Buffer.byteLength(lines); // 16384 bytes
      const opts = { maxFullPrefixBytes: 4096, windowBytes: 256, anchors: 8, requireNewline: true };

      const offsets = sampleOffsets(off, 256, 8);
      // Pick a byte offset strictly between anchor 0 and anchor 1 (outside every sampled window).
      const gapOffset = offsets[0]! + 256 + 64;
      expect(offsets.some((pos) => gapOffset >= pos && gapOffset < pos + 256)).toBe(false);

      let fh = await open(f, 'r');
      let proof;
      let beforeStat;
      try {
        beforeStat = await fh.stat({ bigint: true });
        proof = await computePrefix(fh, off, opts);
        expect(proof?.mode).toBe('sampled');
        expect((await verifyPrefix(fh, off, proof, opts)).ok).toBe(true);
      } finally {
        await fh.close();
      }

      // 1. In-place edit at the non-anchor offset (same size, ctime advances) -> invalidated.
      patchInPlace(f, gapOffset, 'X');
      fh = await open(f, 'r');
      try {
        const bumped = Object.create(beforeStat, {
          ctimeNs: { value: beforeStat.ctimeNs + 1n },
          isFile: { value: () => true },
        });
        const wrapped = Object.assign(fh, { stat: async () => bumped });
        expect((await verifyPrefix(wrapped, off, proof, opts)).ok).toBe(false);
      } finally {
        await fh.close();
      }

      // 2. Atomic replacement (inode change, e.g. Claude /compact) keeping all anchor windows identical -> invalidated.
      const tmp = posix.join(t.dir, 'compact.jsonl.tmp');
      const buf = Buffer.from(lines, 'utf8');
      buf[gapOffset] = 'Y'.charCodeAt(0);
      writeFileSync(tmp, buf);
      renameSync(tmp, f);
      fh = await open(f, 'r');
      try {
        expect((await verifyPrefix(fh, off, proof, opts)).ok).toBe(false);
      } finally {
        await fh.close();
      }
      // Sync verification catches inode change too.
      let fd = openSync(f, 'r');
      try {
        expect(verifyPrefixSync(fd, off, proof, opts).ok).toBe(false);
      } finally {
        closeSync(fd);
      }

      // 3. Recompute on current file, then pure append (size grows, ctime advances, same inode) -> still valid!
      fh = await open(f, 'r');
      let freshProof;
      try {
        freshProof = await computePrefix(fh, off, opts);
        expect(freshProof?.mode).toBe('sampled');
      } finally {
        await fh.close();
      }
      writeFileSync(f, Buffer.concat([buf, Buffer.from(line, 'utf8')]));
      fh = await open(f, 'r');
      try {
        expect((await verifyPrefix(fh, off, freshProof, opts)).ok).toBe(true);
      } finally {
        await fh.close();
      }
    } finally {
      t.cleanup();
    }
  });

  test('synchronous prefix verification matches async proofs and detects in-place rewrites', () => {
    const t = tempDir();
    try {
      const f = posix.join(t.dir, 'sync.jsonl');
      const part1 = '{"a":1}\n' + '{"b":"' + 'z'.repeat(4500) + '"}\n';
      const part2 = '{"c":3}\n';
      writeFileSync(f, part1, 'utf8');
      const off1 = Buffer.byteLength(part1);

      let fd = openSync(f, 'r');
      const p1 = computePrefixSync(fd, off1, { requireNewline: false });
      closeSync(fd);
      expect(p1?.mode).toBe('full');

      writeFileSync(f, part1 + part2, 'utf8');
      const off2 = off1 + Buffer.byteLength(part2);
      fd = openSync(f, 'r');
      try {
        const v = verifyPrefixSync(fd, off1, p1, { requireNewline: false });
        expect(v.ok).toBe(true);
        if (!v.ok) throw new Error('expected ok');
        const advanced = advancePrefixSync(fd, off1, off2, v.hash, { requireNewline: false });
        const fresh = computePrefixSync(fd, off2, { requireNewline: false });
        expect(advanced).toEqual(fresh);
      } finally {
        closeSync(fd);
      }

      patchInPlace(f, 5, '9');
      fd = openSync(f, 'r');
      try {
        expect(verifyPrefixSync(fd, off1, p1, { requireNewline: false }).ok).toBe(false);
      } finally {
        closeSync(fd);
      }
    } finally {
      t.cleanup();
    }
  });

  test('parsePrefixProof validates serialized proofs and rejects malformed data', () => {
    const hex = 'a'.repeat(64);
    expect(parsePrefixProof({ mode: 'full', off: 12, sha256: hex })).toEqual({ mode: 'full', off: 12, sha256: hex });
    expect(parsePrefixProof({ mode: 'sampled', off: 99999, window: 4096, anchors: 16, sha256: hex })).toEqual({
      mode: 'sampled',
      off: 99999,
      window: 4096,
      anchors: 16,
      sha256: hex,
    });
    expect(parsePrefixProof(null)).toBeUndefined();
    expect(parsePrefixProof({ mode: 'full', off: 0, sha256: hex })).toBeUndefined();
    expect(parsePrefixProof({ mode: 'full', off: 10, sha256: 'not-hex' })).toBeUndefined();
    expect(parsePrefixProof({ mode: 'sampled', off: 10, window: 0, anchors: 16, sha256: hex })).toBeUndefined();
    expect(parsePrefixProof({ mode: 'sampled', off: 10, window: 4096, anchors: 1, sha256: hex })).toBeUndefined();
  });

  test('mutableFileStamp catches same-size same-mtime in-place edits and refuses symlinks', async () => {
    const t = tempDir();
    try {
      const f = posix.join(t.dir, 'state.json');
      writeFileSync(f, '{"cwd":"/work/alpha"}', 'utf8');
      const fixedTime = new Date(1_700_000_000_000);
      utimesSync(f, fixedTime, fixedTime);
      const s1 = await mutableFileStamp(f, 4096);
      expect(s1).not.toBe('-');

      // Same-length in-place rewrite with mtime restored to identical timestamp!
      patchInPlace(f, '{"cwd":"/work/'.length, 'bravo');
      utimesSync(f, fixedTime, fixedTime);
      const s2 = await mutableFileStamp(f, 4096);
      expect(s2).not.toBe(s1);

      const link = posix.join(t.dir, 'link.json');
      symlinkSync(f, link);
      expect(await mutableFileStamp(link, 4096)).toBe('-');
      expect(await mutableFileStamp(posix.join(t.dir, 'missing.json'), 4096)).toBe('-');
    } finally {
      t.cleanup();
    }
  });

  test('sqliteStamp catches same-size same-mtime main-DB updates and WAL restart commits with identical WAL size & mtime', async () => {
    const t = tempDir();
    try {
      const p = posix.join(t.dir, 'test.db');
      const db = new DatabaseSync(p);
      db.exec('CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)');
      db.prepare('INSERT INTO kv VALUES (?, ?)').run('a', 'value-0001');
      db.close();

      const fixed = new Date(1_700_000_000_000);
      utimesSync(p, fixed, fixed);
      const beforeSize = statSync(p).size;
      const st1 = await sqliteStamp(p);
      expect(st1.wal).toBe(false);

      // In-place same-size UPDATE with identical mtime restored!
      const db2 = new DatabaseSync(p);
      db2.prepare('UPDATE kv SET v = ? WHERE k = ?').run('value-0002', 'a');
      db2.close();
      utimesSync(p, fixed, fixed);
      expect(statSync(p).size).toBe(beforeSize);
      const st2 = await sqliteStamp(p);
      expect(st2.stamp).not.toBe(st1.stamp);

      // WAL mode: checkpoint(RESTART) keeps -wal size, then commit new frame with same -wal size & mtime.
      const w = new DatabaseSync(p);
      try {
        w.exec('PRAGMA journal_mode = WAL');
        w.exec('PRAGMA wal_autocheckpoint = 0');
        w.prepare('UPDATE kv SET v = ? WHERE k = ?').run('value-0003', 'a');
        w.prepare('UPDATE kv SET v = ? WHERE k = ?').run('value-0004', 'a');
        w.exec('PRAGMA wal_checkpoint(RESTART)');
        w.prepare('UPDATE kv SET v = ? WHERE k = ?').run('value-0005', 'a');
        const walPath = `${p}-wal`;
        const shmPath = `${p}-shm`;
        const walSize = statSync(walPath).size;
        utimesSync(p, fixed, fixed);
        utimesSync(walPath, fixed, fixed);
        utimesSync(shmPath, fixed, fixed);
        const w1 = await sqliteStamp(p);
        expect(w1.wal).toBe(true);

        // Second commit after RESTART overwrites frame 2 without growing -wal!
        w.prepare('UPDATE kv SET v = ? WHERE k = ?').run('value-0006', 'a');
        expect(statSync(walPath).size).toBe(walSize);
        utimesSync(p, fixed, fixed);
        utimesSync(walPath, fixed, fixed);
        utimesSync(shmPath, fixed, fixed);
        const w2 = await sqliteStamp(p);
        expect(w2.stamp).not.toBe(w1.stamp);
      } finally {
        w.close();
      }

      // Symlink refusal.
      const link = posix.join(t.dir, 'link.db');
      symlinkSync(p, link);
      await expect(sqliteStamp(link)).rejects.toBeInstanceOf(NotRegular);
    } finally {
      t.cleanup();
    }
  });

  test('isNewlineBoundary, fileStatProof, and hashRowSnapshot helpers', async () => {
    const t = tempDir();
    try {
      const f = posix.join(t.dir, 'b.jsonl');
      writeFileSync(f, 'abc\ndef', 'utf8');
      const fh = await open(f, 'r');
      try {
        expect(await isNewlineBoundary(fh, 4)).toBe(true);
        expect(await isNewlineBoundary(fh, 3)).toBe(false);
        expect(await isNewlineBoundary(fh, 7)).toBe(false);
        const fp = fileStatProof(await fh.stat({ bigint: true }));
        expect(fp.size).toBe(7);
        expect(fp.stamp.startsWith(fp.identity + ':')).toBe(true);
      } finally {
        await fh.close();
      }
      expect(hashRowSnapshot(['a', 'bc'])).not.toBe(hashRowSnapshot(['ab', 'c']));
    } finally {
      t.cleanup();
    }
  });
});
