// The transfers through a hub whose machine's agent serves the real file
// system (testdata/agent.ts), behind Bun.serve: what a browser gets.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  readFileSync,
  rmSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { SLUG } from '../../../../backend/shared/lib/brand.ts';
import { write } from '../../../../backend/shared/lib/streamio.ts';
import { Op, writeLine } from '../../../../backend/shared/proto/agentproto/index.ts';
import { AgentError, closeStream } from '../../../../backend/kernel/machines/transport/session.ts';
import {
  agentDialer,
  localSpec,
  running,
  sshSpec,
  TEST_INFO,
  testHub,
  testMachines,
  testPeer,
  waitFor,
} from '../../../../backend/kernel/testing.ts';
import { statStatus } from '../../../../backend/kernel/http/fileCopy.ts';
import { ERROR_CODE_HEADER, offline } from '../../../../backend/kernel/fail.ts';
import { filesPlugin } from '../../../files/hub/index.ts';
import { transfersPlugin } from '../index.ts';
import { serveFile, TransferFail } from '../serve.ts';
import { fsAgent } from '../../../files/tests/fixtures/testdata/agent.ts';
import { filesHub, testPage, type FilesHub } from '../../../files/tests/fixtures/testdata/hub.ts';

// Machines speak POSIX paths even when the hub runs on Windows; fsAgent maps
// REMOTE onto the temporary host directory `dir`.
const REMOTE = '/test-files';
let dir: string;
let fc: FilesHub;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'files-transfers-'));
  mkdirSync(join(dir, 'proj', 'sub'), { recursive: true });
  writeFileSync(join(dir, 'proj', 'a.txt'), 'alpha');
  writeFileSync(join(dir, 'proj', 'sub', 'b.txt'), 'beta');
  writeFileSync(join(dir, 'notes é.md'), '# notes');
  // Sparse: more than the connections buffer.
  writeFileSync(join(dir, 'big.bin'), '');
  truncateSync(join(dir, 'big.bin'), 64 << 20);
  mkdirSync(join(dir, 'bigdir'));
  writeFileSync(join(dir, 'bigdir', 'big.bin'), '');
  truncateSync(join(dir, 'bigdir', 'big.bin'), 64 << 20);
  mkdirSync(join(dir, 'uploads'));
  fc = await filesHub({ root: { posix: REMOTE, local: dir }, info: { ...TEST_INFO, upload_dir: `${REMOTE}/uploads` } });
});

afterAll(async () => {
  await fc.stop();
  rmSync(dir, { recursive: true, force: true });
});

const query = (o: Record<string, string | string[]>) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) for (const x of [v].flat()) q.append(k, x);
  return q.toString();
};
const at = (path: string) => posix.join(REMOTE, path);
const diskAt = (path: string) => join(dir, ...path.split('/'));
const fromRemote = (remotePath: string) => join(dir, ...remotePath.slice(REMOTE.length + 1).split('/'));

const bodyReader = (res: Response) => res.body!.getReader();
type BodyReader = ReturnType<typeof bodyReader>;

/** Reads a body until 1 MiB came, then hands the reader back. */
async function readSome(res: Response): Promise<{ reader: BodyReader; got: number }> {
  const reader = bodyReader(res);
  let got = 0;
  while (got < 1 << 20) {
    const { done, value } = await reader.read();
    if (done) break;
    got += value.length;
  }
  return { reader, got };
}

/** Reads the rest slowly: how it ended and how much came. */
async function readRest(reader: BodyReader, got: number): Promise<{ error: boolean; got: number }> {
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { error: false, got };
      got += value.length;
      await new Promise((r) => setTimeout(r, 0));
    }
  } catch {
    return { error: true, got };
  }
}

describe('download', () => {
  const download = (...paths: string[]) => fetch(`${fc.url}/api/m/local/download?${query({ path: paths })}`);

  // One file comes as itself, a directory or several paths as a zip, both as
  // attachments that cannot run script.
  test('files and archives', async () => {
    let res = await download(at('notes é.md'));
    expect([res.status, await res.text(), res.headers.get('Content-Disposition')]).toEqual([
      200,
      '# notes',
      "attachment; filename*=utf-8''notes%20%C3%A9.md",
    ]);

    res = await download(at('proj'));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('application/zip');
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename=proj.zip');
    expect(res.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(await res.text()).toBe('proj/a.txt\nalphaproj/sub/b.txt\nbeta');

    res = await download(at('proj/a.txt'), at('proj/sub'));
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename=proj.zip');
    expect(await res.text()).toBe('a.txt\nalphasub/b.txt\nbeta');

    for (const [paths, status] of [
      [[at('missing')], 404],
      [[at('proj'), at('missing')], 404],
      [['relative/path'], 400],
    ] as const) {
      res = await download(...paths);
      expect([paths, res.status, res.headers.get('Content-Type')]).toEqual([paths, status, 'text/plain; charset=utf-8']);
    }
    // The page checks a path found in a pane before downloading it.
    const head = async (p: string) => (await fetch(`${fc.url}/api/m/local/download?${query({ path: p })}`, { method: 'HEAD' })).status;
    expect([await head(at('proj')), await head(at('proj/a.txt')), await head(at('nope'))]).toEqual([200, 200, 404]);
    const records = fc.tc.audit.records().filter((r) => r.event === 'file.download');
    expect(records).toContainEqual(expect.objectContaining({ machine: 'local', paths: [at('proj')] }));
    // HEAD requests are not downloads.
    expect(records.filter((r) => (r.paths as string[])[0] === at('nope'))).toEqual([]);
  });

  test('downloads a regular file', async () => {
    const op = await filesHub({ root: { posix: REMOTE, local: dir } });
    try {
      let res = await fetch(`${op.url}/api/m/local/download?${query({ path: at('proj/a.txt') })}`);
      expect([res.status, await res.text()]).toEqual([200, 'alpha']);
    } finally {
      await op.stop();
    }
  });

  test('an unknown machine', async () => {
    const res = await fetch(`${fc.url}/api/m/nope/download?${query({ path: at('proj') })}`);
    expect([res.status, await res.text()]).toEqual([404, 'unknown machine\n']);
  });
});

describe('file', () => {
  const file = (p: string, init?: RequestInit, extra = '') => fetch(`${fc.url}/api/m/local/file?${query({ path: p })}${extra}`, init);

  // 404 only for a path that is not there: a file the agent cannot stat for
  // another reason is not taken for a new one (the editor would offer to
  // create it).
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('stat failures', async () => {
    const locked = diskAt('locked');
    mkdirSync(locked, { mode: 0o700 });
    writeFileSync(join(locked, 'f'), 'f');
    chmodSync(locked, 0);
    try {
      const want: Record<string, number> = { 'proj/a.txt': 200, missing: 404, 'proj/a.txt/below': 404, 'locked/f': 403 };
      for (const [p, status] of Object.entries(want)) expect([p, (await file(at(p), { method: 'HEAD' })).status]).toEqual([p, status]);
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test('ranges, validators and headers', async () => {
    let res = await file(at('proj/a.txt'), { method: 'HEAD' });
    // The editor reads the size of a file before it loads it.
    expect(res.headers.get('Content-Length')).toBe('5');
    const etag = res.headers.get('ETag')!;
    expect(etag).toMatch(/^"[0-9a-f]+-5-[0-9a-f]+"$/);
    expect(res.headers.get('Accept-Ranges')).toBe('bytes');
    expect(res.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(res.headers.get('Content-Disposition')).toBeNull();

    res = await file(at('proj/a.txt'), { headers: { Range: 'bytes=1-2' } });
    expect([res.status, res.headers.get('Content-Range'), await res.text()]).toEqual([206, 'bytes 1-2/5', 'lp']);
    // Matching strong ETag in If-Range honors Range with 206.
    res = await file(at('proj/a.txt'), { headers: { Range: 'bytes=2-4', 'If-Range': etag } });
    expect([res.status, res.headers.get('Content-Range'), await res.text()]).toEqual([206, 'bytes 2-4/5', 'pha']);
    // Weak ETag in If-Range MUST NOT match (RFC 9110 §13.1.5): falls back to full 200 OK.
    res = await file(at('proj/a.txt'), { headers: { Range: 'bytes=2-4', 'If-Range': `W/${etag}` } });
    expect([res.status, res.headers.get('Content-Range'), await res.text()]).toEqual([200, null, 'alpha']);
    // Same-size in-place modification with stale If-Range falls back safely to full 200 OK with new bytes.
    const mutablePath = join(dir, 'mutable.txt');
    writeFileSync(mutablePath, 'AAAAA');
    const t0 = new Date(1_700_000_000_000);
    utimesSync(mutablePath, t0, t0);
    const oldEtag = (await file(at('mutable.txt'), { method: 'HEAD' })).headers.get('ETag')!;
    writeFileSync(mutablePath, 'BBBBB');
    const t1 = new Date(1_700_000_060_000);
    utimesSync(mutablePath, t1, t1);
    res = await file(at('mutable.txt'), { headers: { Range: 'bytes=2-4', 'If-Range': oldEtag } });
    expect([res.status, res.headers.get('Content-Range'), await res.text()]).toEqual([200, null, 'BBBBB']);
    // Matching new strong ETag resumes with 206.
    const newEtag = res.headers.get('ETag')!;
    expect(newEtag).not.toBe(oldEtag);
    res = await file(at('mutable.txt'), { headers: { Range: 'bytes=2-4', 'If-Range': newEtag } });
    expect([res.status, res.headers.get('Content-Range'), await res.text()]).toEqual([206, 'bytes 2-4/5', 'BBB']);
    // An editor can replace a file and restore the previous timestamp.
    writeFileSync(mutablePath + '.new', 'CCCCC');
    utimesSync(mutablePath + '.new', t1, t1);
    renameSync(mutablePath + '.new', mutablePath);
    res = await file(at('mutable.txt'), { headers: { 'If-None-Match': newEtag } });
    expect([res.status, await res.text()]).toEqual([200, 'CCCCC']);
    expect(res.headers.get('ETag')).toMatch(/^"[a-f0-9]{32}-5-[a-f0-9]+"$/);
    res = await file(at('proj/a.txt'), { headers: { 'If-None-Match': etag } });
    expect(res.status).toBe(304);
    res = await file(at('proj/a.txt'), {}, '&download=1');
    expect([await res.text(), res.headers.get('Content-Disposition')]).toEqual(['alpha', 'attachment; filename=a.txt']);
    res = await file(at('notes é.md'));
    expect([res.headers.get('Content-Type'), await res.text()]).toEqual(['text/markdown; charset=utf-8', '# notes']);
    res = await file(at('proj'));
    expect([res.status, await res.text(), res.headers.get('Content-Type')]).toEqual([400, 'is a directory\n', 'text/plain; charset=utf-8']);
    // The code the UI shows the text of.
    expect(res.headers.get(ERROR_CODE_HEADER)).toBe('is_dir');
    res = await fetch(`${fc.url}/api/m/local/file`);
    expect(res.status).toBe(400);

    // Direct single-RTT GET with max_size: accepts files within limit, rejects
    // oversized ones with 413 without streaming, and handles empty 0-byte files.
    res = await file(at('proj/a.txt'), {}, '&max_size=10');
    expect([res.status, await res.text(), res.headers.get('Content-Length')]).toEqual([200, 'alpha', '5']);
    res = await file(at('proj/a.txt'), {}, '&max_size=4');
    expect(res.status).toBe(413);
    writeFileSync(join(dir, 'empty.txt'), '');
    res = await file(at('empty.txt'), {}, '&max_size=1024');
    expect([res.status, await res.text(), res.headers.get('Content-Length')]).toEqual([200, '', '0']);
    res = await file(at('missing.txt'), {}, '&max_size=1024');
    expect(res.status).toBe(404);
  });

  test('old node omitting stamp and inode emits weak ETag and fails closed on If-Range resume', async () => {
    const baseServe = fsAgent(undefined, { posix: REMOTE, local: dir });
    const dial = agentDialer({
      serve: async (h, conn) => {
        if (h.op === Op.FsStat && h.path === at('proj/a.txt')) {
          await writeLine(conn.stream, {
            ok: true,
            stat: { name: 'a.txt', path: at('proj/a.txt'), size: 5, mode: 0o644, mtime: 1_700_000_000_000, is_dir: false },
          });
          conn.reader.release();
          closeStream(conn.stream);
          return;
        }
        return baseServe(h, conn);
      },
    });
    const machines = testMachines([localSpec()], { dial });
    const tc = testHub({ catalog: [transfersPlugin()], machines });
    const stopHub = running(tc.hub);
    try {
      await waitFor('legacy local ready', () => machines.get('local')!.ready);
      const head = await tc.request('HEAD', `/api/m/local/file?${query({ path: at('proj/a.txt') })}`);
      const etag = head.headers.get('ETag')!;
      expect(etag).toMatch(/^W\/"5-[0-9a-f]+"$/);
      const resumed = await tc.request('GET', `/api/m/local/file?${query({ path: at('proj/a.txt') })}`, {
        headers: { Range: 'bytes=2-4', 'If-Range': etag },
      });
      expect([resumed.status, resumed.headers.get('Content-Range'), await resumed.text()]).toEqual([200, null, 'alpha']);
      const lastModified = head.headers.get('Last-Modified')!;
      const dateResumed = await tc.request('GET', `/api/m/local/file?${query({ path: at('proj/a.txt') })}`, {
        headers: { Range: 'bytes=2-4', 'If-Range': lastModified },
      });
      expect([dateResumed.status, dateResumed.headers.get('Content-Range'), await dateResumed.text()]).toEqual([200, null, 'alpha']);
    } finally {
      await stopHub();
    }
  });

  test('statStatus', () => {
    const refused = (code: string | undefined, error: string) =>
      new AgentError('agent fs.stat: failed', { ok: false, error, ...(code ? { code } : {}) });
    const cases: Array<[unknown, number]> = [
      [offline(), 502],
      [new Error('timeout'), 502],
      [refused('not_found', ''), 404],
      [refused('denied', ''), 403],
      [refused(undefined, 'EIO: i/o error, lstat /x'), 502],
      // The code decides, never the text.
      [refused(undefined, 'ENOENT: no such file or directory, lstat /x'), 502],
    ];
    for (const [e, want] of cases) expect([String(e), statStatus(e)]).toEqual([String(e), want]);
  });
});

// /list: a directory of more names than a reply line holds (an archive just
// unpacked) is listed in full, its entries after the line; an empty one has
// an empty list.
test('list', async () => {
  const big = at('many');
  const diskBig = diskAt('many');
  mkdirSync(diskBig);
  mkdirSync(diskAt('empty'));
  const prefix = 'extracted-file-with-a-long-name-'.repeat(7);
  for (let i = 0; i < 300; i++) writeFileSync(join(diskBig, `${prefix}${String(i).padStart(6, '0')}.txt`), '');
  const list = async (p: string) => {
    const res = await fetch(`${fc.url}/api/m/local/list?${query({ path: p })}`);
    return {
      status: res.status,
      body: (await res.json()) as { entries: Array<{ name: string }>; dir: { path: string }; error?: string; message?: string },
    };
  };
  let r = await list(big);
  expect([r.status, r.body.entries.length, r.body.entries[0].name, r.body.dir.path]).toEqual([200, 300, `${prefix}000000.txt`, big]);
  r = await list(at('empty'));
  expect([r.status, r.body.entries]).toEqual([200, []]);
  r = await list(at('missing'));
  // The agent's code, which the UI goes by (lib/paths.ts folderProblem).
  expect([r.status, r.body.error]).toEqual([404, 'not_found']);
  expect(r.body.message).toContain('no such file or directory');
  // A file is there, but no folder.
  r = await list(at('proj/a.txt'));
  expect([r.status, r.body.error]).toEqual([400, 'not_dir']);
  r = await list(at('proj/a.txt/below'));
  expect([r.status, r.body.error]).toEqual([404, 'not_found']);

  // An offline/disabled machine returns 409 for /list and 502 for direct /file
  // (never masquerading as 404).
  const offlineHub = testHub({
    catalog: [transfersPlugin()],
    machines: testMachines([sshSpec('off', 'off', 'off', false)]),
  });
  const offRes = await offlineHub.request('GET', '/api/m/off/list?path=/tmp');
  expect(offRes.status).toBe(409);
  const offFile = await offlineHub.request('GET', '/api/m/off/file?path=/tmp/a.txt&max_size=1024');
  expect(offFile.status).toBe(502);
});

describe('upload', () => {
  const upload = (q: Record<string, string>, body: RequestInit['body']) =>
    fetch(`${fc.url}/api/m/local/upload?${query(q)}`, { method: 'POST', body });

  test('into a directory and into the upload directory', async () => {
    mkdirSync(diskAt('up'));
    let res = await upload({ name: 'shot.png', dir: at('up') }, 'whole');
    expect([res.status, ((await res.json()) as { path: string }).path]).toEqual([200, at('up/shot.png')]);
    res = await upload({ name: 'shot.png', dir: at('up') }, 'again');
    expect(((await res.json()) as { path: string }).path).toBe(at('up/shot-1.png'));
    expect([readFileSync(diskAt('up/shot.png'), 'utf8'), readFileSync(diskAt('up/shot-1.png'), 'utf8')]).toEqual(['whole', 'again']);

    res = await upload({ name: 'image.png' }, 'pasted');
    const st = (await res.json()) as { path: string };
    expect(st.path).toMatch(new RegExp(`^${at('uploads')}/\\d{8}-\\d{6}-[0-9a-f]{8}-image\\.png$`));
    expect(readFileSync(fromRemote(st.path), 'utf8')).toBe('pasted');
    expect(fc.tc.audit.records()).toContainEqual(
      expect.objectContaining({ event: 'file.upload', machine: 'local', path: st.path, size: 6 }),
    );

    res = await upload({ name: 'a', dir: 'proj' }, 'x');
    expect([res.status, await res.json()]).toEqual([400, { error: 'bad_request', message: 'dir must be absolute' }]);
  });

  test('refuses mode=overwrite via query or header without modifying existing files', async () => {
    const into = at('no-overwrite');
    const diskInto = diskAt('no-overwrite');
    mkdirSync(diskInto, { recursive: true });
    writeFileSync(join(diskInto, 'keep.txt'), 'original');

    const byQuery = await upload({ name: 'keep.txt', dir: into, mode: 'overwrite' }, 'clobbered');
    expect([byQuery.status, ((await byQuery.json()) as { error: string }).error]).toEqual([400, 'bad_request']);
    expect(readFileSync(join(diskInto, 'keep.txt'), 'utf8')).toBe('original');

    const byHeader = await fetch(`${fc.url}/api/m/local/upload?${query({ name: 'keep.txt', dir: into })}`, {
      method: 'POST',
      headers: { 'X-Upload-Mode': 'overwrite' },
      body: 'clobbered',
    });
    expect([byHeader.status, ((await byHeader.json()) as { error: string }).error]).toEqual([400, 'bad_request']);
    expect(readFileSync(join(diskInto, 'keep.txt'), 'utf8')).toBe('original');

    // Non-overwrite modes (e.g. rename) remain allowed and pick a unique name.
    const renamed = await upload({ name: 'keep.txt', dir: into, mode: 'rename' }, 'second');
    expect(renamed.status).toBe(200);
    expect(((await renamed.json()) as { path: string }).path).toBe(at('no-overwrite/keep-1.txt'));
    expect(readFileSync(join(diskInto, 'keep.txt'), 'utf8')).toBe('original');
    expect(readFileSync(join(diskInto, 'keep-1.txt'), 'utf8')).toBe('second');
  });

  test('a cancelled upload leaves no file', async () => {
    const into = at('cancel');
    const diskInto = diskAt('cancel');
    mkdirSync(diskInto);
    const target = `/api/m/local/upload?${query({ name: 'big.bin', dir: into })}`;
    const s = connect(Number(new URL(fc.url).port), '127.0.0.1');
    s.on('error', () => {});
    s.write(`POST ${target} HTTP/1.1\r\nHost: ${new URL(fc.url).host}\r\nContent-Length: ${1 << 20}\r\n\r\n`);
    s.write(Buffer.alloc(64 << 10));
    await waitFor('the private file of the upload', () => readdirSync(diskInto).some((n) => n.startsWith(`.${SLUG}-upload-`)));
    expect(readdirSync(diskInto)).toHaveLength(1);
    s.destroy();
    await waitFor('no file left', () => readdirSync(diskInto).length === 0);

    const res = await fetch(`${fc.url}${target}`, { method: 'POST', body: 'whole' });
    expect([res.status, readFileSync(join(diskInto, 'big.bin'), 'utf8')]).toEqual([200, 'whole']);
  });

  test('rejects bodies over maxUpload with 413 too_large without writing a truncated file', async () => {
    const into = at('limit-up');
    const diskInto = diskAt('limit-up');
    mkdirSync(diskInto);
    const capped = await filesHub({
      root: { posix: REMOTE, local: dir },
      maxUpload: 64,
    });
    try {
      const target = `/api/m/local/upload?${query({ name: 'file.bin', dir: into })}`;
      // Exact limit succeeds with all 64 bytes intact.
      const okRes = await fetch(`${capped.url}${target}`, { method: 'POST', body: 'a'.repeat(64) });
      expect(okRes.status).toBe(200);
      expect(readFileSync(join(diskInto, 'file.bin'), 'utf8')).toBe('a'.repeat(64));

      // Declared Content-Length over limit fails upfront with 413 too_large and writes nothing.
      const clRes = await fetch(`${capped.url}${target}`, { method: 'POST', body: 'b'.repeat(65) });
      expect([clRes.status, ((await clRes.json()) as { error: string }).error]).toEqual([413, 'too_large']);
      expect(readdirSync(diskInto)).toEqual(['file.bin']);

      // Streamed chunked upload (no Content-Length) over limit aborts cleanly with 413
      // and NEVER silently truncates or leaves temp files behind.
      const chunked = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(40).fill(0x41));
          c.enqueue(new Uint8Array(40).fill(0x42));
          c.close();
        },
      });
      const streamRes = await fetch(`${capped.url}${target}`, {
        method: 'POST',
        body: chunked,
        ...({ duplex: 'half' } as object),
      });
      expect([streamRes.status, ((await streamRes.json()) as { error: string }).error]).toEqual([413, 'too_large']);
      await waitFor('no temp or truncated file left', () => readdirSync(diskInto).length === 1);
      expect(readdirSync(diskInto)).toEqual(['file.bin']);
    } finally {
      await capped.stop();
    }
  });
});

// A download the page gave an id reports its progress and how it ended to
// the page following it, and can be cancelled from the downloads panel.
describe('downloads panel', () => {
  const get = (id: string, paths: string[], init?: RequestInit) =>
    fetch(`${fc.url}/api/m/local/download?${query({ path: paths, ...(id ? { dl: id } : {}) })}`, init);
  const fetchAll = async (id: string, ...paths: string[]) => {
    const res = await get(id, paths);
    await res.arrayBuffer().catch(() => {});
    return res;
  };

  test('progress, ends and cancels', async () => {
    const page = testPage(fc.tc.hub);
    const other = testPage(fc.tc.hub);
    // The page says it follows id before it downloads; the hub has not
    // seen it yet.
    const follow = async (id: string) => {
      page.send({ t: 'download.watch', ids: [id] });
      expect((await page.next(id)).state).toBe('unknown');
    };

    // One file: its name and size, then done with every byte.
    await follow('file-0001');
    await fetchAll('file-0001', at('proj/a.txt'));
    let ev = await page.ending('file-0001');
    expect(ev[0].state).toBe('running');
    expect(ev.at(-1)).toEqual({ t: 'download', id: 'file-0001', state: 'done', sent: 5, total: 5, name: 'a.txt' });
    // An archive has no size in advance.
    await follow('dir-00001');
    await fetchAll('dir-00001', at('proj'));
    ev = await page.ending('dir-00001');
    expect(ev.at(-1)).toMatchObject({ state: 'done', name: 'proj.zip' });
    expect(ev.at(-1)!.total).toBeUndefined();
    expect(ev.at(-1)!.sent).toBeGreaterThan(0);
    // Failures carry a code the page translates.
    await follow('missing01');
    await fetchAll('missing01', at('missing'));
    expect((await page.ending('missing01')).at(-1)).toMatchObject({ state: 'failed', error: 'not_found' });
    await follow('invalid01');
    await fetchAll('invalid01', 'relative');
    expect((await page.ending('invalid01')).at(-1)).toMatchObject({ state: 'failed', error: 'invalid' });

    // A page that asks after the end (its request came first, or it
    // reconnected) learns how it ended; an id the hub never saw is unknown.
    await fetchAll('late-0001', at('proj/a.txt'));
    page.send({ t: 'download.watch', ids: ['late-0001', 'never-001', 'bad id!'] });
    expect(await page.next('late-0001')).toMatchObject({ state: 'done', sent: 5 });
    expect((await page.next('never-001')).state).toBe('unknown');
    expect(page.events('bad id!')).toEqual([]);

    // Cancelled from the panel while the browser keeps reading: the
    // download breaks off, without the rest of the file.
    await follow('cancel-01');
    let res = await get('cancel-01', [at('big.bin')]);
    let some = await readSome(res);
    page.send({ t: 'download.cancel', id: 'cancel-01' });
    let rest = await readRest(some.reader, some.got);
    expect([rest.error, rest.got < 64 << 20]).toEqual([true, true]);
    expect((await page.ending('cancel-01')).at(-1)!.state).toBe('cancelled');
    expect(fc.tc.audit.records()).toContainEqual(expect.objectContaining({ event: 'file.download.cancel', id: 'cancel-01' }));
    // Cancelling one that ended answers how it ended.
    page.send({ t: 'download.cancel', id: 'cancel-01' });
    expect((await page.next('cancel-01')).state).toBe('cancelled');

    // Client disconnect mid-stream on a regular file (without download.cancel)
    // transitions to interrupted so Electron's DownloadItem.resume() can resume
    // in place on the same dl id, while disconnecting an archive cancels it.
    await follow('browser-1');
    res = await get('browser-1', [at('big.bin')]);
    const bigEtag = res.headers.get('ETag')!;
    some = await readSome(res);
    await some.reader.cancel();
    expect((await page.ending('browser-1')).at(-1)).toMatchObject({ state: 'interrupted', error: 'interrupted', total: 64 << 20 });
    const resumed = await get('browser-1', [at('big.bin')], {
      headers: { Range: `bytes=${(64 << 20) - 4}-`, 'If-Range': bigEtag },
    });
    expect(resumed.status).toBe(206);
    expect((await resumed.arrayBuffer()).byteLength).toBe(4);
    expect((await page.ending('browser-1')).at(-1)).toMatchObject({ state: 'done', sent: 64 << 20, total: 64 << 20 });

    // Client disconnect mid-stream on a zip archive (unknown total, non-resumable): cancelled.
    await follow('browser-zip-1');
    res = await get('browser-zip-1', [at('bigdir')]);
    some = await readSome(res);
    await some.reader.cancel();
    expect((await page.ending('browser-zip-1')).at(-1)!.state).toBe('cancelled');

    // Without an id, with a malformed one, or a HEAD check: no events.
    const before = page.sent.length;
    await fetchAll('', at('proj/a.txt'));
    await fetchAll('bad id!', at('proj/a.txt'));
    await get('head-0001', [at('proj')], { method: 'HEAD' });
    await new Promise((r) => setTimeout(r, 0));
    expect(page.sent.slice(before).filter((m) => m.t === 'download')).toEqual([]);
    // Other pages hear nothing of downloads they do not follow.
    expect(other.sent.filter((m) => m.t === 'download')).toEqual([]);
    await waitFor('no download followed', () => fc.downloads.sizes.running === 0);

    // The machine goes away in the middle of an archive: the browser's
    // download fails instead of keeping a short archive, and so does the
    // panel's.
    await follow('dropped-1');
    res = await get('dropped-1', [at('bigdir')]);
    some = await readSome(res);
    fc.dial.agents.at(-1)!.kill();
    rest = await readRest(some.reader, some.got);
    expect(rest.error).toBe(true);
    expect((await page.ending('dropped-1')).at(-1)).toMatchObject({ state: 'failed', error: 'interrupted' });
    await waitFor('the machine back', () => fc.machines.get('local')!.ready);

    // A page that leaves stops following.
    page.send({ t: 'download.watch', ids: ['gone-0001'] });
    page.close();
    other.close();
    expect(fc.downloads.sizes.watched).toBe(0);
  }, 60_000);

  // One cancelled before its request came is refused, and a download
  // answered with an error says why instead of breaking off.
  test('edges', async () => {
    const page = testPage(fc.tc.hub);
    // Cancelled while the browser still held it back: done at once, and
    // the request that comes after all is refused.
    page.send({ t: 'download.cancel', id: 'early-001' });
    expect((await page.next('early-001')).state).toBe('cancelled');
    let res = await fetchAll('early-001', at('proj/a.txt'));
    expect(res.status).toBe(410);

    // A resumed download of a file that shrank: 416, not a broken
    // connection, and the panel says the file changed.
    page.send({ t: 'download.watch', ids: ['range-001'] });
    expect((await page.next('range-001')).state).toBe('unknown');
    res = await get('range-001', [at('proj/a.txt')], { headers: { Range: 'bytes=100-' } });
    expect([res.status, res.headers.get('Content-Range'), res.headers.get('Content-Disposition')]).toEqual([416, 'bytes */5', null]);
    expect((await page.ending('range-001')).at(-1)).toMatchObject({ state: 'failed', error: 'changed' });

    // A file removed between its stat and its read is not found.
    const failed: string[] = [];
    const m = fc.machines.get('local')!;
    const req = new Request('http://x/');
    const e = await serveFile(m, req, { name: 'gone.txt', path: at('gone.txt'), size: 10, mode: 0, mtime: 0, is_dir: false }, true, {
      request: req.signal,
      fail: (c) => void failed.push(c),
    }).catch((e) => e);
    expect([e instanceof TransferFail, e.status, e.code, failed]).toEqual([true, 404, 'not_found', ['not_found']]);

    // Cancelled in the browser before the machine answered: cancelled, not a
    // failure of the machine.
    page.send({ t: 'download.watch', ids: ['left-0001'] });
    expect((await page.next('left-0001')).state).toBe('unknown');
    const gone = new AbortController();
    gone.abort();
    await fc.tc.hub
      .fetch(
        new Request(`${fc.url}/api/m/local/download?${query({ path: at('proj/a.txt'), dl: 'left-0001' })}`, {
          signal: gone.signal,
          headers: { Host: new URL(fc.url).host },
        }),
        testPeer(),
      )
      .catch(() => {});
    expect((await page.ending('left-0001')).at(-1)!.state).toBe('cancelled');
    page.close();
  });

  test('copy-from streams directly between two machines into dir or upload_dir and honors auth', async () => {
    const twoDir = mkdtempSync(join(tmpdir(), 'files-transfers-copy-'));
    try {
      mkdirSync(join(twoDir, 'src'), { recursive: true });
      mkdirSync(join(twoDir, 'dst'), { recursive: true });
      mkdirSync(join(twoDir, 'uploads'), { recursive: true });
      writeFileSync(join(twoDir, 'src', 'note.txt'), 'copied on hub');
      const two = await filesHub({
        root: { posix: REMOTE, local: twoDir },
        specs: [localSpec(), sshSpec('far', 'far', 'far')],
        info: { ...TEST_INFO, upload_dir: `${REMOTE}/uploads` },
        maxUpload: 64,
      });
      try {
        const res = await fetch(`${two.url}/api/m/far/copy-from`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'local', path: `${REMOTE}/src/note.txt`, name: 'note.txt', dir: `${REMOTE}/dst` }),
        });
        expect(res.status).toBe(200);
        const events = (await res.text())
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        const done = events.at(-1) as { t: string; stat: { path: string; size: number } };
        expect(done.t).toBe('done');
        expect(done.stat.path).toBe(`${REMOTE}/dst/note.txt`);
        expect(readFileSync(join(twoDir, 'dst', 'note.txt'), 'utf8')).toBe('copied on hub');

        // A second copy with the same name takes a unique name rather than overwriting.
        const second = await fetch(`${two.url}/api/m/far/copy-from`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'local', path: `${REMOTE}/src/note.txt`, name: 'note.txt', dir: `${REMOTE}/dst` }),
        });
        expect(second.status).toBe(200);
        const secondDone = (await second.text())
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .at(-1) as { t: string; stat: { path: string } };
        expect(secondDone.stat.path).toBe(`${REMOTE}/dst/note-1.txt`);

        // Without dir, lands in upload_dir.
        const toUploads = await fetch(`${two.url}/api/m/far/copy-from`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'local', path: `${REMOTE}/src/note.txt`, name: 'note.txt' }),
        });
        expect(toUploads.status).toBe(200);
        const upDone = (await toUploads.text())
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .at(-1) as { t: string; stat: { path: string } };
        expect(upDone.stat.path.startsWith(`${REMOTE}/uploads/`)).toBe(true);
        expect(readFileSync(join(twoDir, ...upDone.stat.path.slice(REMOTE.length + 1).split('/')), 'utf8')).toBe('copied on hub');
      } finally {
        await two.stop();
      }
    } finally {
      rmSync(twoDir, { recursive: true, force: true });
    }
  }, 15_000);

  test('multi-request resumable download reports interrupted then cumulative progress to done, and cancel refuses resume', async () => {
    const page = testPage(fc.tc.hub);
    try {
      const id = 'resume-dl-000001';
      page.send({ t: 'download.watch', ids: [id] });
      expect((await page.next(id)).state).toBe('unknown');

      // First segment stops at byte 2 of 5 (partial Range -> interrupted, keeping watch token).
      const part1 = await get(id, [at('proj/a.txt')], { headers: { Range: 'bytes=0-1' } });
      expect([part1.status, await part1.text()]).toEqual([206, 'al']);
      const etag = part1.headers.get('ETag')!;
      await waitFor('interrupted event', () => page.events(id).some((e) => e.state === 'interrupted'));
      const ev1 = page.events(id).find((e) => e.state === 'interrupted');
      expect(ev1).toMatchObject({ state: 'interrupted', sent: 2, total: 5, name: 'a.txt' });

      // Resumed segment with matching strong If-Range completes bytes 2..4 -> done with sent: 5.
      const part2 = await get(id, [at('proj/a.txt')], { headers: { Range: 'bytes=2-', 'If-Range': etag } });
      expect([part2.status, await part2.text()]).toEqual([206, 'pha']);
      await waitFor('done event', () => page.events(id).some((e) => e.state === 'done'));
      const evDone = page.events(id).find((e) => e.state === 'done');
      expect(evDone).toEqual({ t: 'download', id, state: 'done', sent: 5, total: 5, name: 'a.txt' });

      // Cancelling an interrupted download transitions it to cancelled and refuses subsequent GET with 410.
      const id2 = 'resume-dl-000002';
      page.send({ t: 'download.watch', ids: [id2] });
      expect((await page.next(id2)).state).toBe('unknown');
      const seg = await get(id2, [at('proj/a.txt')], { headers: { Range: 'bytes=0-1' } });
      expect([seg.status, await seg.text()]).toEqual([206, 'al']);
      await waitFor('second interrupted', () => page.events(id2).some((e) => e.state === 'interrupted'));
      page.send({ t: 'download.cancel', id: id2 });
      await waitFor('cancelled after interrupt', () => page.events(id2).some((e) => e.state === 'cancelled'));
      const refused = await get(id2, [at('proj/a.txt')], { headers: { Range: 'bytes=2-' } });
      expect(refused.status).toBe(410);
    } finally {
      page.close();
    }
  });

  test('leased upload query, resume and explicit abort routes work end-to-end', async () => {
    const into = join(dir, 'leased-http');
    mkdirSync(into, { recursive: true });
    const uploadId = 'http-lease-000001';
    const payload = Buffer.from('0123456789abcdefghij');

    // Cut first upload at 10 bytes using raw TCP socket.
    const port = Number(new URL(fc.url).port);
    const s = connect(port, '127.0.0.1');
    s.on('error', () => {});
    const pathParam = encodeURIComponent(`${REMOTE}/leased-http`);
    s.write(
      `POST /api/m/local/upload?name=resumed.bin&dir=${pathParam} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `X-Upload-Id: ${uploadId}\r\n` +
        `X-Upload-Total: ${payload.length}\r\n` +
        `X-Upload-Fingerprint: fp-http-1\r\n` +
        `Content-Length: ${payload.length}\r\n\r\n`,
    );
    s.write(payload.subarray(0, 10));
    await waitFor('partial temp written to 10 bytes', () => {
      const f = readdirSync(into).find((n) => n.startsWith(`.${SLUG}-upload-`));
      return !!f && readFileSync(join(into, f)).length === 10;
    });
    s.destroy();

    const qRes = await fetch(`${fc.url}/api/m/local/uploads/${uploadId}`);
    expect(qRes.status).toBe(200);
    const lease = (await qRes.json()) as { uploadId: string; offset: number; totalBytes: number };
    expect(lease).toMatchObject({ uploadId, offset: 10, totalBytes: payload.length });

    // Resuming with a mismatched sourceFingerprint is rejected with 409 upload_mismatch.
    const badFpRes = await fetch(
      `${fc.url}/api/m/local/upload?name=resumed.bin&dir=${pathParam}&uploadId=${uploadId}&offset=10&totalBytes=${payload.length}&sourceFingerprint=fp-http-WRONG`,
      { method: 'POST', body: payload.subarray(10) },
    );
    expect(badFpRes.status).toBe(409);
    expect(((await badFpRes.json()) as { error: string }).error).toBe('upload_mismatch');

    // Resume the remaining 10 bytes with matching sourceFingerprint.
    const rRes = await fetch(
      `${fc.url}/api/m/local/upload?name=resumed.bin&dir=${pathParam}&uploadId=${uploadId}&offset=10&totalBytes=${payload.length}&sourceFingerprint=fp-http-1`,
      { method: 'POST', body: payload.subarray(10) },
    );
    expect(rRes.status).toBe(200);
    const done = (await rRes.json()) as { path: string; size: number };
    expect([done.path, done.size]).toEqual([`${REMOTE}/leased-http/resumed.bin`, payload.length]);
    expect(readFileSync(join(into, 'resumed.bin'), 'utf8')).toBe(payload.toString('utf8'));

    // Resuming an upload with no dir (upload_dir fallback / pasted files) targets a deterministic filename derived from uploadId.
    const noDirId = 'http-lease-nodir1';
    const noDirPayload = Buffer.from('pasted-image-bytes!!');
    const uploadsDisk = join(dir, 'uploads');
    const sNoDir = connect(port, '127.0.0.1');
    sNoDir.on('error', () => {});
    sNoDir.write(
      `POST /api/m/local/upload?name=paste.png HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `X-Upload-Id: ${noDirId}\r\n` +
        `X-Upload-Total: ${noDirPayload.length}\r\n` +
        `X-Upload-Fingerprint: fp-nodir-1\r\n` +
        `Content-Length: ${noDirPayload.length}\r\n\r\n`,
    );
    sNoDir.write(noDirPayload.subarray(0, 10));
    await waitFor('no-dir partial temp written to 10 bytes', () => {
      const f = readdirSync(uploadsDisk).find((n) => n.startsWith(`.${SLUG}-upload-`));
      return !!f && readFileSync(join(uploadsDisk, f)).length === 10;
    });
    sNoDir.destroy();

    const noDirQuery = await fetch(`${fc.url}/api/m/local/uploads/${noDirId}`);
    expect(noDirQuery.status).toBe(200);
    expect((await noDirQuery.json()) as { offset: number }).toMatchObject({
      uploadId: noDirId,
      offset: 10,
      totalBytes: noDirPayload.length,
    });

    const noDirResume = await fetch(
      `${fc.url}/api/m/local/upload?name=paste.png&uploadId=${noDirId}&offset=10&totalBytes=${noDirPayload.length}&sourceFingerprint=fp-nodir-1`,
      { method: 'POST', body: noDirPayload.subarray(10) },
    );
    expect(noDirResume.status).toBe(200);
    const noDirDone = (await noDirResume.json()) as { path: string; size: number };
    expect(noDirDone.size).toBe(noDirPayload.length);
    expect(noDirDone.path).toStartWith(`${REMOTE}/uploads/`);
    expect(noDirDone.path).toEndWith('-paste.png');
    expect(readFileSync(fromRemote(noDirDone.path), 'utf8')).toBe(noDirPayload.toString('utf8'));

    // Explicit DELETE /uploads/:uploadId aborts and deletes an active/staged partial upload.
    const abortId = 'http-lease-abort2';
    const s2 = connect(port, '127.0.0.1');
    s2.on('error', () => {});
    s2.write(
      `POST /api/m/local/upload?name=aborted.bin&dir=${pathParam} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        `X-Upload-Id: ${abortId}\r\n` +
        `X-Upload-Total: ${payload.length}\r\n` +
        `Content-Length: ${payload.length}\r\n\r\n`,
    );
    s2.write(payload.subarray(0, 6));
    await waitFor('abort temp written to 6 bytes', () => {
      const f = readdirSync(into).find((n) => n.startsWith(`.${SLUG}-upload-`));
      return !!f && readFileSync(join(into, f)).length === 6;
    });
    s2.destroy();
    const del = await fetch(`${fc.url}/api/m/local/uploads/${abortId}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    expect((await fetch(`${fc.url}/api/m/local/uploads/${abortId}`)).status).toBe(404);
    expect(existsSync(join(into, 'aborted.bin'))).toBe(false);
  });

  test('GET /uploads/:uploadId maps transport/timeout and non-not_found AgentErrors to 502 while preserving 404 for missing or legacy nodes', async () => {
    const dial = agentDialer({
      serve: async (h, conn) => {
        const st = conn.stream;
        if (h.op === Op.FsWrite && h.action === 'query') {
          switch (h.upload_id) {
            case 'missing-lease-01':
              await writeLine(st, { ok: false, code: 'not_found', error: 'upload not found' });
              break;
            case 'legacy-nocode-01':
              await writeLine(st, { ok: false, error: 'path required' });
              break;
            case 'legacy-badprm-01':
              await writeLine(st, { ok: false, code: 'bad_params', error: 'unknown action "query"' });
              break;
            case 'agent-denied-001':
              await writeLine(st, { ok: false, code: 'denied', error: 'permission denied' });
              break;
            case 'stream-reset-001':
              // Close stream without writing a reply -> Session throws AgentError without reply (transport/timeout).
              conn.reader.release();
              st.destroy();
              return;
            default:
              await writeLine(st, { ok: true });
          }
          conn.reader.release();
          closeStream(st);
          return;
        }
        await writeLine(st, { ok: false, error: 'unexpected op' });
        conn.reader.release();
        closeStream(st);
      },
    });
    const machines = testMachines([localSpec(), sshSpec('off', 'off', 'off', false)], { dial });
    const tc = testHub({ catalog: [transfersPlugin()], machines });
    const stopHub = running(tc.hub);
    try {
      await waitFor('local ready', () => machines.get('local')!.ready);

      // Missing lease and pre-Plan-05 node rejections -> 404 not_found.
      for (const id of ['missing-lease-01', 'legacy-nocode-01', 'legacy-badprm-01']) {
        const res = await tc.request('GET', `/api/m/local/uploads/${id}`);
        expect([id, res.status, ((await res.json()) as { error: string }).error]).toEqual([id, 404, 'not_found']);
      }

      // Other AgentError codes -> 502 (never misclassified as 404).
      const deniedRes = await tc.request('GET', '/api/m/local/uploads/agent-denied-001');
      expect([deniedRes.status, ((await deniedRes.json()) as { error: string }).error]).toEqual([502, 'denied']);

      // Stream reset / AgentError without reply -> 502 transport (never resets resumable upload to byte 0).
      const resetRes = await tc.request('GET', '/api/m/local/uploads/stream-reset-001');
      expect([resetRes.status, ((await resetRes.json()) as { error: string }).error]).toEqual([502, 'transport']);

      // Plain non-AgentError transport/timeout failure from machine.request -> 502 transport.
      const m = machines.get('local')!;
      const origRequest = m.request.bind(m);
      m.request = async () => {
        throw new Error('yamux stream reset');
      };
      try {
        const errRes = await tc.request('GET', '/api/m/local/uploads/plain-error-0001');
        expect([errRes.status, ((await errRes.json()) as { error: string }).error]).toEqual([502, 'transport']);
      } finally {
        m.request = origRequest;
      }

      // Offline machine Fail is preserved as 409 offline.
      const offRes = await tc.request('GET', '/api/m/off/uploads/missing-lease-01');
      expect([offRes.status, ((await offRes.json()) as { error: string }).error]).toEqual([409, 'offline']);
    } finally {
      await stopHub();
    }
  });

  test('copy-from binds resumable lease to opened source file version and rejects same-path same-size edits', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'files-copy-ver-'));
    try {
      mkdirSync(join(tmp, 'src'), { recursive: true });
      mkdirSync(join(tmp, 'dst'), { recursive: true });
      mkdirSync(join(tmp, 'uploads'), { recursive: true });
      const srcFile = join(tmp, 'src', 'same-size.bin');
      writeFileSync(srcFile, 'AAAAABBBBB');
      const t0 = new Date(1_700_000_000_000);
      utimesSync(srcFile, t0, t0);

      let cutNextReadAt = -1;
      let cutStageCount = 0;
      let legacyRead = false;
      const seenPluginFps: string[] = [];
      const baseServe = fsAgent(
        async (action, params, conn) => {
          if (action === 'upload') {
            if (typeof params.sourceFingerprint === 'string') seenPluginFps.push(params.sourceFingerprint);
            if (seenPluginFps.length >= 2 && seenPluginFps[0] !== seenPluginFps[1]) {
              await writeLine(conn.stream, { ok: false, code: 'upload_mismatch', error: 'upload source file changed' });
              conn.reader.release();
              closeStream(conn.stream);
              return;
            }
            await writeLine(conn.stream, { ok: true, plugin: { upload: { uploadId: params.uploadId, offset: 0 } } });
            conn.reader.release();
            conn.stream.destroy();
          }
        },
        { posix: REMOTE, local: tmp },
      );

      const dial = agentDialer({
        info: { ...TEST_INFO, upload_dir: `${REMOTE}/uploads` },
        serve: async (h, conn) => {
          if (h.op === Op.FsRead && cutNextReadAt >= 0) {
            const cut = cutNextReadAt;
            cutNextReadAt = -1;
            const targetStages = ++cutStageCount;
            const buf = readFileSync(srcFile);
            const fi = (await import('node:fs')).statSync(srcFile);
            await writeLine(conn.stream, {
              ok: true,
              stat: {
                name: 'same-size.bin',
                path: `${REMOTE}/src/same-size.bin`,
                size: buf.length,
                mode: fi.mode & 0o777,
                mtime: Math.floor(fi.mtimeMs),
                ino: fi.ino,
                is_dir: false,
              },
            });
            await write(conn.stream, buf.subarray(0, cut));
            await waitFor(
              'dst staged cut bytes',
              () =>
                readdirSync(join(tmp, 'dst')).filter(
                  (n) => n.startsWith(`.${SLUG}-upload-`) && readFileSync(join(tmp, 'dst', n)).length >= cut,
                ).length >= targetStages,
            );
            conn.reader.release();
            closeStream(conn.stream);
            return;
          }
          if (legacyRead && h.op === Op.FsRead) return baseServe({ ...h, verify_prefix: undefined }, conn);
          return baseServe(h, conn);
        },
      });
      const machines = testMachines([localSpec(), sshSpec('far', 'far', 'far')], { dial });
      const tc = testHub({
        catalog: [transfersPlugin(), filesPlugin({ platform: 'linux' })],
        machines,
        settings: { 'plugins.files.enabled': true },
      });
      const stopHub = running(tc.hub);
      try {
        await waitFor('machines ready', () => Boolean(machines.get('local')?.ready && machines.get('far')?.ready));
        const postJson = (path: string, body: Record<string, unknown>) =>
          tc.request('POST', path, { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

        // 1. Transfer /copy-from interrupted after 5 bytes creates a version-bound lease.
        const uid = 'copy-ver-test-001';
        const clientFp = `remote:local:${REMOTE}/src/same-size.bin:10`;
        cutNextReadAt = 5;
        const first = await postJson('/api/m/far/copy-from', {
          from: 'local',
          path: `${REMOTE}/src/same-size.bin`,
          name: 'out.bin',
          dir: `${REMOTE}/dst`,
          uploadId: uid,
          offset: 0,
          sourceFingerprint: clientFp,
        });
        expect(first.status).toBe(200);
        const firstLines = (await first.text())
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        expect(firstLines.at(-1)?.t).toBe('error');

        const q = await tc.request('GET', `/api/m/far/uploads/${uid}`);
        expect(q.status).toBe(200);
        expect(((await q.json()) as { offset: number }).offset).toBe(5);

        // Restoring timestamps after an in-place rewrite preserves all stat fields.
        writeFileSync(srcFile, 'ZZZZZZZZZZ');
        utimesSync(srcFile, t0, t0);
        const preserved = await postJson('/api/m/far/copy-from', {
          from: 'local',
          path: `${REMOTE}/src/same-size.bin`,
          name: 'out.bin',
          dir: `${REMOTE}/dst`,
          uploadId: uid,
          offset: 5,
          sourceFingerprint: clientFp,
        });
        expect(preserved.status).toBe(409);
        expect(await preserved.json()).toMatchObject({ error: 'upload_mismatch' });
        expect(existsSync(join(tmp, 'dst', 'out.bin'))).toBe(false);

        // 2. Edit source file IN PLACE with the EXACT same path and same size (10 bytes), updating mtime.
        writeFileSync(srcFile, 'ZZZZZZZZZZ');
        const t1 = new Date(1_700_000_060_000);
        utimesSync(srcFile, t1, t1);

        // Resuming with identical client sourceFingerprint MUST fail with 409 upload_mismatch (never splice AAAAAZZZZZ).
        const resumed = await postJson('/api/m/far/copy-from', {
          from: 'local',
          path: `${REMOTE}/src/same-size.bin`,
          name: 'out.bin',
          dir: `${REMOTE}/dst`,
          uploadId: uid,
          offset: 5,
          sourceFingerprint: clientFp,
        });
        expect(resumed.status).toBe(409);
        expect(((await resumed.json()) as { error: string }).error).toBe('upload_mismatch');
        expect(existsSync(join(tmp, 'dst', 'out.bin'))).toBe(false);

        // 3. Same version binding applies to /p/files/copy-from too.
        writeFileSync(srcFile, 'AAAAABBBBB');
        utimesSync(srcFile, t0, t0);
        const pUid = 'copy-ver-plug-001';
        await postJson('/api/m/far/p/files/copy-from', {
          from: 'local',
          fromPath: `${REMOTE}/src/same-size.bin`,
          path: `${REMOTE}/dst/p.bin`,
          uploadId: pUid,
          offset: 0,
          sourceFingerprint: clientFp,
        });
        writeFileSync(srcFile, 'ZZZZZZZZZZ');
        utimesSync(srcFile, t1, t1);
        const pResumed = await postJson('/api/m/far/p/files/copy-from', {
          from: 'local',
          fromPath: `${REMOTE}/src/same-size.bin`,
          path: `${REMOTE}/dst/p.bin`,
          uploadId: pUid,
          offset: 5,
          sourceFingerprint: clientFp,
        });
        expect(pResumed.status).toBe(409);
        expect(((await pResumed.json()) as { error: string }).error).toBe('upload_mismatch');
        expect(seenPluginFps).toHaveLength(2);
        expect(seenPluginFps[0]).not.toBe(seenPluginFps[1]);

        // 4. Unmodified source file resumes cleanly to exact bytes.
        const okUid = 'copy-ver-ok-00001';
        writeFileSync(srcFile, 'AAAAABBBBB');
        utimesSync(srcFile, t0, t0);
        cutNextReadAt = 5;
        const okFirst = await postJson('/api/m/far/copy-from', {
          from: 'local',
          path: `${REMOTE}/src/same-size.bin`,
          name: 'clean.bin',
          dir: `${REMOTE}/dst`,
          uploadId: okUid,
          offset: 0,
          sourceFingerprint: clientFp,
        });
        await okFirst.text();
        legacyRead = true;
        const unverified = await postJson('/api/m/far/copy-from', {
          from: 'local',
          path: `${REMOTE}/src/same-size.bin`,
          name: 'clean.bin',
          dir: `${REMOTE}/dst`,
          uploadId: okUid,
          offset: 5,
          sourceFingerprint: clientFp,
        });
        expect(unverified.status).toBe(409);
        expect(await unverified.json()).toMatchObject({ error: 'upload_mismatch' });
        expect(existsSync(join(tmp, 'dst', 'clean.bin'))).toBe(false);
        legacyRead = false;
        const okSecond = await postJson('/api/m/far/copy-from', {
          from: 'local',
          path: `${REMOTE}/src/same-size.bin`,
          name: 'clean.bin',
          dir: `${REMOTE}/dst`,
          uploadId: okUid,
          offset: 5,
          sourceFingerprint: clientFp,
        });
        expect(okSecond.status).toBe(200);
        const okDone = (await okSecond.text())
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .at(-1);
        expect(okDone?.t).toBe('done');
        expect(readFileSync(join(tmp, 'dst', 'clean.bin'), 'utf8')).toBe('AAAAABBBBB');
      } finally {
        await stopHub();
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
