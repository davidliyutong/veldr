// Unit tests for backend/shared/artifacts/downloader.ts:
//   - HTTP Range + strong If-Range resume via .part + .part.json
//   - Safe 200 OK fallback on If-Range mismatch
//   - Self-healing when a pre-existing .part is corrupted
//   - SHA-512 SRI verification & mismatch cleanup
//   - Manual redirect refusal
//   - Tarball refusal() traversal & escaping symlink guards
//   - pruneArtifactCache 24h .part retention without following symlinks
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import {
  ArtifactChecksumError,
  DEFAULT_CACHE_RETENTION_MS,
  DEFAULT_PART_RETENTION_MS,
  downloadArtifactResumable,
  pruneArtifactCache,
  refusal,
} from './downloader.ts';

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const sha512Sri = (b: Uint8Array) => `sha512-${createHash('sha512').update(b).digest('base64')}`;

describe('shared/artifacts/downloader', () => {
  let srv: Server;
  let baseUrl = '';
  let currentBody = Buffer.from('A'.repeat(65_536) + 'B'.repeat(65_536));
  let currentEtag = '"etag-v1"';
  let cutFirstAt = -1;
  let requests: Array<{ url: string; range?: string; ifRange?: string }> = [];

  beforeAll(async () => {
    srv = createServer((req: IncomingMessage, res: ServerResponse) => {
      requests.push({
        url: req.url ?? '',
        range: typeof req.headers.range === 'string' ? req.headers.range : undefined,
        ifRange: typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined,
      });
      if (req.url === '/redirect') {
        res.writeHead(302, { Location: `${baseUrl}/artifact.bin` });
        res.end();
        return;
      }
      const range = typeof req.headers.range === 'string' ? req.headers.range : undefined;
      const ifRange = typeof req.headers['if-range'] === 'string' ? req.headers['if-range'] : undefined;
      const rangeAllowed = !ifRange || ifRange === currentEtag;
      if (range && rangeAllowed) {
        const m = /^bytes=(\d+)-$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          if (start >= currentBody.length) {
            res.writeHead(416, { 'Content-Range': `bytes */${currentBody.length}` });
            res.end();
            return;
          }
          const slice = currentBody.subarray(start);
          res.writeHead(206, {
            ETag: currentEtag,
            'Accept-Ranges': 'bytes',
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${start}-${currentBody.length - 1}/${currentBody.length}`,
          });
          res.end(slice);
          return;
        }
      }
      if (cutFirstAt > 0) {
        const cut = cutFirstAt;
        cutFirstAt = -1;
        res.writeHead(200, {
          ETag: currentEtag,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(currentBody.length),
        });
        res.write(currentBody.subarray(0, cut), () => {
          // Close prematurely after flushing cut bytes, before Content-Length is satisfied.
          res.socket?.end();
        });
        return;
      }
      res.writeHead(200, {
        ETag: currentEtag,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(currentBody.length),
      });
      res.end(currentBody);
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
    const addr = srv.address();
    if (!addr || typeof addr === 'string') throw new Error('expected tcp address');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  });

  test('one transfer lifetime covers a late response and a stalled body without publishing either', async () => {
    const dest = join(tempDir('dl-lifetime-'), 'artifact');
    const opts = { url: 'https://example.org/data', dest, maxBytes: 32, removePartOnAbort: true };
    writeFileSync(dest, 'previous');
    const reason = new Error('transfer ended');

    const headers = new AbortController();
    const started = Promise.withResolvers<void>();
    const late = Promise.withResolvers<Response>();
    const discarded = Promise.withResolvers<void>();
    const pending = downloadArtifactResumable({
      ...opts,
      signal: headers.signal,
      fetch: () => {
        started.resolve();
        return late.promise;
      },
    });
    await started.promise;
    headers.abort(reason);
    await expect(pending).rejects.toBe(reason);
    late.resolve(
      new Response(
        new ReadableStream({
          cancel() {
            discarded.resolve();
          },
        }),
      ),
    );
    await discarded.promise;

    const reading = new AbortController();
    const waiting = Promise.withResolvers<void>();
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull() {
          waiting.resolve();
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const transfer = downloadArtifactResumable({ ...opts, signal: reading.signal, fetch: async () => new Response(stream) });
    await waiting.promise;
    // Even old partials and their metadata belong to the live writer.
    await pruneArtifactCache(dirname(dest), { nowMs: Date.now() + DEFAULT_CACHE_RETENTION_MS + 60_000 });
    expect(existsSync(dest + '.part')).toBe(true);
    expect(existsSync(dest + '.part.json')).toBe(true);
    reading.abort(reason);
    await expect(transfer).rejects.toBe(reason);
    expect(cancelled).toBe(true);
    expect(readFileSync(dest, 'utf8')).toBe('previous');
    expect(existsSync(dest + '.part')).toBe(false);
    expect(existsSync(dest + '.part.json')).toBe(false);
  });

  test('download failures keep the HTTP status without echoing upstream credentials', async () => {
    const dest = join(tempDir('dl-errors-'), 'artifact');
    const opts = { url: 'https://example.org/data?key=private', dest, maxBytes: 32 };
    await expect(
      downloadArtifactResumable({
        ...opts,
        fetch: async () => {
          throw new Error('private');
        },
      }),
    ).rejects.toMatchObject({
      message: 'GET https://example.org/data failed',
    });
    await expect(
      downloadArtifactResumable({ ...opts, fetch: async () => new Response(null, { status: 503, statusText: 'private' }) }),
    ).rejects.toMatchObject({
      message: 'GET https://example.org/data: 503',
      httpStatus: 503,
    });
  });

  test('resumes interrupted download via Range + strong If-Range and verifies SHA-256', async () => {
    const dir = tempDir('dl-resume-');
    const dest = join(dir, 'model.gguf');
    currentBody = Buffer.alloc(128 << 10);
    for (let i = 0; i < currentBody.length; i += 4) currentBody.writeUInt32BE(i, i);
    currentEtag = '"model-strong-1"';
    const expected = sha256(currentBody);
    requests = [];

    // First attempt delivers 64 KiB then drops mid-stream: preserves .part and .part.json (0600).
    const cutFetch = async () => {
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent) {
            sent = true;
            c.enqueue(currentBody.subarray(0, 64 << 10));
          } else {
            c.error(new TypeError('connection reset'));
          }
        },
      });
      return new Response(body, {
        status: 200,
        headers: {
          ETag: currentEtag,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(currentBody.length),
        },
      });
    };
    await expect(
      downloadArtifactResumable({
        url: `${baseUrl}/model.gguf`,
        dest,
        maxBytes: 1 << 20,
        expectedSha256: expected,
        fetch: cutFetch,
      }),
    ).rejects.toThrow();

    expect(existsSync(dest)).toBe(false);
    expect(existsSync(`${dest}.part`)).toBe(true);
    expect(existsSync(`${dest}.part.json`)).toBe(true);
    expect(statSync(`${dest}.part`).size).toBe(64 << 10);
    if (process.platform !== 'win32') {
      expect(statSync(`${dest}.part`).mode & 0o777).toBe(0o600);
    }

    // Second attempt hits the real HTTP server with Range + strong If-Range and finishes via 206.
    const progress: number[] = [];
    const res = await downloadArtifactResumable({
      url: `${baseUrl}/model.gguf`,
      dest,
      maxBytes: 1 << 20,
      expectedSha256: expected,
      onProgress: (r) => progress.push(r),
    });

    expect(res.resumedFrom).toBe(64 << 10);
    expect(res.bytes).toBe(currentBody.length);
    expect(res.sha256).toBe(expected);
    expect(readFileSync(dest).equals(currentBody)).toBe(true);
    expect(existsSync(`${dest}.part`)).toBe(false);
    expect(existsSync(`${dest}.part.json`)).toBe(false);
    expect(requests.at(-1)).toMatchObject({
      range: `bytes=${64 << 10}-`,
      ifRange: '"model-strong-1"',
    });
    expect(progress[0]).toBe(64 << 10);
    expect(progress.at(-1)).toBe(currentBody.length);
  });

  test('falls back safely to 200 OK when If-Range mismatches after remote artifact changes', async () => {
    const dir = tempDir('dl-ifrange-');
    const dest = join(dir, 'runtime.tar.gz');
    const v1Body = Buffer.from('V1'.repeat(16_384));
    currentEtag = '"rt-v1"';
    requests = [];

    // Seed partial from v1 with strong ETag "rt-v1".
    writeFileSync(`${dest}.part`, v1Body.subarray(0, 8192), { mode: 0o600 });
    writeFileSync(`${dest}.part.json`, JSON.stringify({ url: `${baseUrl}/runtime.tar.gz`, etag: '"rt-v1"', updatedAt: Date.now() }), {
      mode: 0o600,
    });

    // Remote file changes to v2 with a new ETag -> server rejects Range on If-Range mismatch and sends 200 OK.
    currentBody = Buffer.from('V2'.repeat(16_384));
    currentEtag = '"rt-v2"';
    const res = await downloadArtifactResumable({
      url: `${baseUrl}/runtime.tar.gz`,
      dest,
      maxBytes: 1 << 20,
      expectedSha256: sha256(currentBody),
    });

    expect(res.resumedFrom).toBe(0);
    expect(requests.at(-1)).toMatchObject({ range: 'bytes=8192-', ifRange: '"rt-v1"' });
    expect(readFileSync(dest).equals(currentBody)).toBe(true);
  });

  test('self-heals when a pre-existing .part prefix is corrupted on disk', async () => {
    const dir = tempDir('dl-heal-');
    const dest = join(dir, 'healed.bin');
    currentBody = Buffer.from('GOOD-DATA-'.repeat(4096));
    currentEtag = '"heal-1"';
    requests = [];

    // Plant corrupted prefix matching URL + ETag so resume tries 206 first.
    writeFileSync(`${dest}.part`, Buffer.alloc(4096, 0xff), { mode: 0o600 });
    writeFileSync(`${dest}.part.json`, JSON.stringify({ url: `${baseUrl}/healed.bin`, etag: currentEtag, updatedAt: Date.now() }), {
      mode: 0o600,
    });

    const res = await downloadArtifactResumable({
      url: `${baseUrl}/healed.bin`,
      dest,
      maxBytes: 1 << 20,
      expectedSha256: sha256(currentBody),
    });

    // Combined digest failed on first pass -> deleted corrupt .part -> retried cleanly from 0!
    expect(res.resumedFrom).toBe(0);
    expect(readFileSync(dest).equals(currentBody)).toBe(true);
    expect(requests.length).toBe(2);
    expect(requests[0]!.range).toBe('bytes=4096-');
    expect(requests[1]!.range).toBeUndefined();
  });

  test('verifies SHA-512 SRI and cleans .part on checksum mismatch or redirect refusal', async () => {
    const dir = tempDir('dl-sri-');
    const dest = join(dir, 'sdk.tgz');
    currentBody = Buffer.from('sdk-tarball-content');
    currentEtag = '"sdk-1"';
    const goodSri = sha512Sri(currentBody);

    const ok = await downloadArtifactResumable({
      url: `${baseUrl}/sdk.tgz`,
      dest,
      maxBytes: 1 << 20,
      expectedSha512Sri: goodSri,
      computeSha256: false,
    });
    expect(ok.sha512Sri).toBe(goodSri);

    const badDest = join(dir, 'bad.tgz');
    const err = await downloadArtifactResumable({
      url: `${baseUrl}/sdk.tgz`,
      dest: badDest,
      maxBytes: 1 << 20,
      expectedSha512Sri: `sha512-${Buffer.alloc(64, 1).toString('base64')}`,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ArtifactChecksumError);
    expect(existsSync(badDest)).toBe(false);
    expect(existsSync(`${badDest}.part`)).toBe(false);

    // Manual redirect policy refuses 302.
    const redirErr = await downloadArtifactResumable({
      url: `${baseUrl}/redirect`,
      dest: join(dir, 'redir.bin'),
      maxBytes: 1 << 20,
      redirect: 'manual',
    }).catch((e) => e);
    expect(redirErr.code).toBe('redirect_refused');
  });

  test('tarball refusal() and pruneArtifactCache respect bounds and never follow symlinks', async () => {
    expect(refusal('/etc/passwd', 'File')).toContain('absolute');
    expect(refusal('pkg/../../escape', 'File')).toContain('..');
    expect(refusal('pkg/link', 'SymbolicLink', '../../outside')).toContain('leaving');
    expect(refusal('pkg/fifo', 'FIFO')).toContain('type FIFO');
    expect(refusal('pkg/bin/app', 'File')).toBe('');
    expect(refusal('pkg/bin/link', 'SymbolicLink', './app')).toBe('');
    // Windows backslash separators and drive prefixes are rejected in both entry names and linkpaths.
    expect(refusal('pkg\\..\\evil', 'File')).toContain('\\');
    expect(refusal('pkg/a\\b', 'File')).toContain('\\');
    expect(refusal('C:/Windows/win.ini', 'File')).toContain('absolute');
    expect(refusal('c:evil.txt', 'File')).toContain('absolute');
    expect(refusal('pkg/C:/evil.txt', 'File')).toContain('absolute');
    expect(refusal('pkg/D:evil.txt', 'File')).toContain('absolute');
    expect(refusal('pkg/link', 'SymbolicLink', '..\\outside')).toContain('\\');
    expect(refusal('pkg/link', 'SymbolicLink', 'C:/Windows/win.ini')).toContain('absolute');
    expect(refusal('pkg/link', 'SymbolicLink', 'c:foo')).toContain('absolute');
    expect(refusal('pkg/hard', 'Link', 'pkg\\a')).toContain('leaving');
    expect(refusal('pkg/hard', 'Link', 'C:/a')).toContain('leaving');
    expect(refusal('pkg/hard', 'Link', 'pkg/D:a')).toContain('leaving');

    const dir = tempDir('dl-prune-');
    const outside = join(tempDir('dl-outside-'), 'secret.txt');
    writeFileSync(outside, 'keep me');
    const now = 1_800_000_000_000;
    const oldPart = join(dir, 'a.part');
    const freshPart = join(dir, 'b.part');
    const oldArtifact = join(dir, 'c.tar.gz');
    const freshArtifact = join(dir, 'd.tar.gz');
    const linkPart = join(dir, 'evil.part');

    writeFileSync(oldPart, 'x');
    writeFileSync(freshPart, 'x');
    writeFileSync(oldArtifact, 'x');
    writeFileSync(freshArtifact, 'x');
    symlinkSync(outside, linkPart);

    const oldPartTime = new Date(now - DEFAULT_PART_RETENTION_MS - 60_000);
    const freshPartTime = new Date(now - 60_000);
    const oldArtTime = new Date(now - DEFAULT_CACHE_RETENTION_MS - 60_000);
    const freshArtTime = new Date(now - 2 * 24 * 60 * 60_000);
    utimesSync(oldPart, oldPartTime, oldPartTime);
    utimesSync(freshPart, freshPartTime, freshPartTime);
    utimesSync(oldArtifact, oldArtTime, oldArtTime);
    utimesSync(freshArtifact, freshArtTime, freshArtTime);

    const { removed } = await pruneArtifactCache(dir, { nowMs: now });
    expect(removed).toBeGreaterThanOrEqual(2);
    expect(existsSync(oldPart)).toBe(false);
    expect(existsSync(oldArtifact)).toBe(false);
    expect(existsSync(freshPart)).toBe(true);
    expect(existsSync(freshArtifact)).toBe(true);
    // Symlink target outside cache is untouched.
    expect(readFileSync(outside, 'utf8')).toBe('keep me');
    expect(mkdirSync).toBeDefined();
  });

  test('neither a transfer nor a sweep can claim a directory at the partial file path', async () => {
    const dir = tempDir('dl-foreign-');
    const dest = join(dir, 'asset');
    const part = dest + '.part';
    mkdirSync(part);
    const file = join(part, 'keep');
    writeFileSync(file, 'unrelated');
    await expect(
      downloadArtifactResumable({ url: 'https://example.org/data', dest, maxBytes: 32, fetch: async () => new Response('payload') }),
    ).rejects.toMatchObject({ code: 'io' });
    await pruneArtifactCache(dir, { nowMs: Date.now() + DEFAULT_CACHE_RETENTION_MS + 1 });
    expect(readFileSync(file, 'utf8')).toBe('unrelated');
  });

  test('savePartMeta unlinks temporary sidecar file on rename error', async () => {
    const dir = tempDir('dl-meta-tmp-');
    const dest = join(dir, 'pkg.bin');
    const metaPath = `${dest}.part.json`;
    // Blocking rename(tmp, metaPath) with a non-empty directory triggers savePartMeta failure deterministically.
    mkdirSync(metaPath);
    writeFileSync(join(metaPath, 'blocker'), 'x');
    currentBody = Buffer.from('small-payload');
    currentEtag = '"meta-err-1"';

    await expect(
      downloadArtifactResumable({
        url: `${baseUrl}/pkg.bin`,
        dest,
        maxBytes: 1 << 20,
      }),
    ).rejects.toThrow();

    expect(readdirSync(dir).filter((name) => name.includes('.tmp.'))).toEqual([]);
  });

  test('honors removePartOnAbort when signal aborts during verification or finalization', async () => {
    const dir = tempDir('dl-abort-verify-');
    currentBody = Buffer.alloc(1 << 20, 0x41);
    currentEtag = '"abort-verify-1"';
    const expected = sha256(currentBody);

    // 1. Resumed 416 already-complete path: aborting inside onVerifying / hashFileAsync removes .part & .part.json.
    const dest416 = join(dir, 'full416.bin');
    writeFileSync(`${dest416}.part`, currentBody, { mode: 0o600 });
    writeFileSync(`${dest416}.part.json`, JSON.stringify({ url: `${baseUrl}/full416.bin`, etag: currentEtag, updatedAt: Date.now() }), {
      mode: 0o600,
    });
    const ac416 = new AbortController();
    await expect(
      downloadArtifactResumable({
        url: `${baseUrl}/full416.bin`,
        dest: dest416,
        maxBytes: 2 << 20,
        expectedSha256: expected,
        signal: ac416.signal,
        removePartOnAbort: true,
        onVerifying: () => ac416.abort(new Error('user cancelled during 416 verify')),
      }),
    ).rejects.toThrow('user cancelled during 416 verify');
    expect(existsSync(dest416)).toBe(false);
    expect(existsSync(`${dest416}.part`)).toBe(false);
    expect(existsSync(`${dest416}.part.json`)).toBe(false);

    // 2. Resumed 206 path: aborting mid-hashFileAsync removes .part & .part.json.
    const dest206 = join(dir, 'resumed206.bin');
    writeFileSync(`${dest206}.part`, currentBody.subarray(0, 512 << 10), { mode: 0o600 });
    writeFileSync(`${dest206}.part.json`, JSON.stringify({ url: `${baseUrl}/resumed206.bin`, etag: currentEtag, updatedAt: Date.now() }), {
      mode: 0o600,
    });
    const ac206 = new AbortController();
    await expect(
      downloadArtifactResumable({
        url: `${baseUrl}/resumed206.bin`,
        dest: dest206,
        maxBytes: 2 << 20,
        expectedSha256: expected,
        signal: ac206.signal,
        removePartOnAbort: true,
        onVerifying: () => {
          queueMicrotask(() => ac206.abort(new Error('user cancelled during 206 hash')));
        },
      }),
    ).rejects.toThrow('user cancelled during 206 hash');
    expect(existsSync(dest206)).toBe(false);
    expect(existsSync(`${dest206}.part`)).toBe(false);
    expect(existsSync(`${dest206}.part.json`)).toBe(false);

    // 3. Fresh 200 path: aborting during finalization removes .part when removePartOnAbort=true and preserves it when false.
    const dest200Remove = join(dir, 'fresh-remove.bin');
    const acRemove = new AbortController();
    await expect(
      downloadArtifactResumable({
        url: `${baseUrl}/fresh-remove.bin`,
        dest: dest200Remove,
        maxBytes: 2 << 20,
        expectedSha256: expected,
        signal: acRemove.signal,
        removePartOnAbort: true,
        onVerifying: () => acRemove.abort(new Error('abort fresh remove')),
      }),
    ).rejects.toThrow('abort fresh remove');
    expect(existsSync(dest200Remove)).toBe(false);
    expect(existsSync(`${dest200Remove}.part`)).toBe(false);
    expect(existsSync(`${dest200Remove}.part.json`)).toBe(false);

    const dest200Keep = join(dir, 'fresh-keep.bin');
    const acKeep = new AbortController();
    await expect(
      downloadArtifactResumable({
        url: `${baseUrl}/fresh-keep.bin`,
        dest: dest200Keep,
        maxBytes: 2 << 20,
        expectedSha256: expected,
        signal: acKeep.signal,
        removePartOnAbort: false,
        onVerifying: () => acKeep.abort(new Error('abort fresh keep')),
      }),
    ).rejects.toThrow('abort fresh keep');
    expect(existsSync(dest200Keep)).toBe(false);
    expect(existsSync(`${dest200Keep}.part`)).toBe(true);
    expect(existsSync(`${dest200Keep}.part.json`)).toBe(true);
  });

  test('416 cannot promote a partial without proof of completeness', async () => {
    const dir = tempDir('dl-416-');
    const url = 'https://artifacts.example.test/file.bin';
    for (const totalBytes of [9, 3, undefined]) {
      const dest = join(dir, String(totalBytes));
      writeFileSync(`${dest}.part`, 'abc');
      writeFileSync(`${dest}.part.json`, JSON.stringify({ url, totalBytes }));
      const ranges: (string | null)[] = [];
      await downloadArtifactResumable({
        url,
        dest,
        maxBytes: 1024,
        fetch: async (_u, init) => {
          const range = new Headers(init?.headers).get('range');
          ranges.push(range);
          return range ? new Response(null, { status: 416, headers: { 'Content-Range': 'bytes */3' } }) : new Response('new bytes');
        },
      });
      expect(ranges).toEqual(['bytes=3-', null]);
      expect(readFileSync(dest, 'utf8')).toBe('new bytes');
    }
  });

  test('without a pinned digest, a changed validator forces a fresh download even for a complete range', async () => {
    const dest = join(tempDir('dl-206-validator-'), 'asset');
    const url = 'https://artifacts.example.test/file.bin';
    writeFileSync(`${dest}.part`, 'old');
    writeFileSync(`${dest}.part.json`, JSON.stringify({ url, etag: '"v1"', totalBytes: 6 }));
    await downloadArtifactResumable({
      url,
      dest,
      maxBytes: 1024,
      fetch: async (_u, init) =>
        new Headers(init?.headers).has('range')
          ? new Response('123', { status: 206, headers: { ETag: '"v2"', 'Content-Range': 'bytes 3-5/6' } })
          : new Response('new123'),
    });
    expect(readFileSync(dest, 'utf8')).toBe('new123');
  });

  test('rejects 206 sub-range (bytes 3-5/9) and truncated 206 bodies even without expected checksums', async () => {
    const dir = tempDir('dl-206-subrange-');
    const full = Buffer.from('012345678'); // 9 bytes
    const url = 'https://artifacts.example.test/file.bin';

    // Case 1: Server replies 206 bytes 3-5/9 with Content-Length: 3 on Range: bytes=3-,
    // then replies 200 OK with full 9 bytes when retried fresh without Range.
    // Must NEVER commit the 6-byte partial file even with no expectedSha256/expectedSha512Sri.
    const dest1 = join(dir, 'subrange-fallback.bin');
    writeFileSync(`${dest1}.part`, full.subarray(0, 3), { mode: 0o600 });
    writeFileSync(`${dest1}.part.json`, JSON.stringify({ url, etag: '"v1"', totalBytes: 9, updatedAt: Date.now() }), { mode: 0o600 });
    let seen1: Array<string | null> = [];
    const res1 = await downloadArtifactResumable({
      url,
      dest: dest1,
      maxBytes: 1024,
      fetch: async (_u, init) => {
        const range = new Headers(init?.headers).get('range');
        seen1.push(range);
        if (range) {
          return new Response(full.subarray(3, 6), {
            status: 206,
            headers: { ETag: '"v1"', 'Content-Range': 'bytes 3-5/9', 'Content-Length': '3' },
          });
        }
        return new Response(full, {
          status: 200,
          headers: { ETag: '"v1"', 'Content-Length': '9' },
        });
      },
    });
    expect(seen1).toEqual(['bytes=3-', null]);
    expect(res1.bytes).toBe(9);
    expect(res1.resumedFrom).toBe(0);
    expect(readFileSync(dest1).toString('utf8')).toBe('012345678');

    // Case 2: Server stubbornly replies 206 bytes 3-5/9 even on retry without Range -> fails, never commits 6 bytes.
    const dest2 = join(dir, 'subrange-stubborn.bin');
    writeFileSync(`${dest2}.part`, full.subarray(0, 3), { mode: 0o600 });
    writeFileSync(`${dest2}.part.json`, JSON.stringify({ url, etag: '"v1"', totalBytes: 9, updatedAt: Date.now() }), { mode: 0o600 });
    await expect(
      downloadArtifactResumable({
        url,
        dest: dest2,
        maxBytes: 1024,
        fetch: async () =>
          new Response(full.subarray(3, 6), {
            status: 206,
            headers: { ETag: '"v1"', 'Content-Range': 'bytes 3-5/9', 'Content-Length': '3' },
          }),
      }),
    ).rejects.toThrow();
    expect(existsSync(dest2)).toBe(false);

    // Case 3: Server claims 206 bytes 3-8/9 (omitting Content-Length) but stream ends after only 3 bytes -> fails, never commits.
    const dest3 = join(dir, 'short-206-body.bin');
    writeFileSync(`${dest3}.part`, full.subarray(0, 3), { mode: 0o600 });
    writeFileSync(`${dest3}.part.json`, JSON.stringify({ url, etag: '"v1"', totalBytes: 9, updatedAt: Date.now() }), { mode: 0o600 });
    await expect(
      downloadArtifactResumable({
        url,
        dest: dest3,
        maxBytes: 1024,
        fetch: async () =>
          new Response(full.subarray(3, 6), {
            status: 206,
            headers: { ETag: '"v1"', 'Content-Range': 'bytes 3-8/9' },
          }),
      }),
    ).rejects.toThrow();
    expect(existsSync(dest3)).toBe(false);
  });
});
