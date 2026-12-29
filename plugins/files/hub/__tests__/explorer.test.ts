// The file explorer's routes: their guards, their parameters, and what
// reaches the machine's side of the plugin (a fake of the node's) and
// comes back.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChunkReader, writeLine, type Reply } from '../../../../backend/shared/proto/agentproto/index.ts';
import { checkGuarded, localSpec, sshSpec, testHub, testMachines, waitFor } from '../../../../backend/kernel/testing.ts';
import { auditTargets, conflictOf, filesPlugin, uploadParams, writeParams } from '../index.ts';
import { transfersPlugin } from '../../../transfers/hub/index.ts';
import { MAX_STAT, MAX_UPLOAD, MAX_USAGE_PATHS, MAX_WRITE } from '../../protocol.ts';
import type { PluginHandler } from '../../tests/fixtures/testdata/agent.ts';
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { TEST_INFO } from '../../../../backend/kernel/testing.ts';
import { filesHub, testPage, type FilesHub } from '../../tests/fixtures/testdata/hub.ts';

const ON = { 'plugins.files.enabled': true };
const hub = (o: { platform?: string } = {}) =>
  testHub({
    catalog: [transfersPlugin(), filesPlugin({ platform: o.platform ?? 'linux' })],
    machines: testMachines([localSpec('here', false), sshSpec('far', 'far', 'far', false)]),
    settings: { ...ON },
  });

// Everything but the stat and the usage (POSTs for the length of their
// paths) changes files or runs a program: refused to other sites.
test('the routes that change things are guarded', async () => {
  const { problems, checked } = await checkGuarded(hub(), { machine: 'local' });
  expect(problems).toEqual([]);
  const want = [
    'stat',
    'usage',
    'mkdir',
    'mkdirs',
    'create',
    'rename',
    'move',
    'copy',
    'trash',
    'untrash',
    'remove',
    'write',
    'upload',
    'copy-from',
    'reveal',
  ];
  expect(checked.sort()).toEqual(
    [
      'POST /api/m/:id/upload',
      'POST /api/m/:id/copy-from',
      'DELETE /api/m/:id/uploads/:uploadId',
      'DELETE /api/m/:id/p/files/uploads/:uploadId',
      ...want.map((a) => `POST /api/m/:id/p/files/${a}`),
    ].sort(),
  );
});

test('switched off, the explorer answers plugin_disabled; the transfers stay', async () => {
  const tc = hub();
  await tc.setSetting('plugins.files.enabled', false);
  let res = await tc.request('POST', '/api/m/local/p/files/stat', { body: '{"paths":["/"]}' });
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([404, 'plugin_disabled']);
  // Here the machine is not connected: the listing's own failure.
  res = await tc.request('GET', '/api/m/local/list?path=/');
  expect(await res.json()).toEqual({ error: 'offline', message: 'machine not connected' });
});

test('file and transfer writes follow Git without delivering old requests to a new binding', async () => {
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const { tc, stop } = await filesHub({
    root: { local: tempDir('mutations-'), posix: '/project' },
    info: { ...TEST_INFO, upload_dir: '/project' },
    plugin: async (_, params, conn) => {
      if (params.path === '/late') {
        started.resolve();
        await finish.promise;
      }
      await writeLine(conn.stream, { ok: true, plugin: { paths: [params.path] } });
    },
  });
  const page = testPage(tc.hub);
  const notices = () => page.sent.filter((m) => m.plugin === 'git').map((m) => (m.data as { t: string }).t);
  const make = (path: string) => tc.request('POST', '/api/m/local/p/files/mkdir', { body: JSON.stringify({ path }) });
  const both = async (name: string) => {
    expect((await make('/' + name)).status).toBe(200);
    const uploaded = await tc.request('POST', '/api/m/local/upload?dir=/project&name=' + name, { body: 'saved' });
    expect(uploaded.status).toBe(200);
  };
  try {
    await both('first');
    expect(notices()).toEqual(['files_mutated', 'files_mutated']);
    const late = make('/late');
    await started.promise;
    await tc.setSetting('plugins.git.enabled', false);
    await both('offline');
    await tc.setSetting('plugins.git.enabled', true);
    finish.resolve();
    expect((await late).status).toBe(200);
    expect(notices()).toHaveLength(2);
    await both('last');
    expect(notices()).toHaveLength(4);
  } finally {
    finish.resolve();
    page.close();
    await stop();
  }
});

// Reveal in Finder only for the hub's own machine and the desktop app's
// window on the hub's host: anything else, a paired device from a loopback
// address too, is refused before the machine is asked.
test('reveal gate', async () => {
  const run = async (tc: ReturnType<typeof hub>, m: string, from: 'desktop' | string) => {
    const peer = from === 'desktop' ? { desktop: true } : { remote: from };
    const res = await tc.request('POST', `/api/m/${m}/p/files/reveal`, { body: '{"path":"/tmp"}', ...peer });
    const body = (await res.json()) as { error: string };
    const avail = (await (await tc.request('GET', `/api/m/${m}/p/files/reveal`, peer)).json()) as { available: boolean };
    const rec = tc.audit.records().at(-1)!;
    expect([rec.event, rec.path, rec.plugin, rec.error]).toEqual(['files.reveal', '/tmp', 'files', body.error]);
    return [res.status, body.error, avail.available];
  };
  const tc = hub();
  expect(await run(tc, 'far', 'desktop')).toEqual([400, 'remote_machine', false]);
  expect(await run(tc, 'local', '10.0.0.5')).toEqual([403, 'local_only', false]);
  expect(await run(tc, 'local', '127.0.0.1')).toEqual([403, 'local_only', false]);
  // Past the gate, the local machine's agent is asked (here not connected).
  expect(await run(tc, 'local', 'desktop')).toEqual([409, 'offline', true]);
  expect(await run(hub({ platform: 'win32' }), 'local', 'desktop')).toEqual([400, 'reveal_unavailable', false]);
});

// The stat's paths are a JSON body: 1 to MAX_STAT of them.
test('stat params', async () => {
  const tc = hub();
  for (const body of [
    '',
    '{}',
    '{"paths": []}',
    'not json',
    '{"paths": "/"}',
    JSON.stringify({ paths: Array<string>(MAX_STAT + 1).fill('/') }),
  ]) {
    const res = await tc.request('POST', '/api/m/local/p/files/stat', { body });
    expect([body.slice(0, 20), res.status, ((await res.json()) as { error: string }).error]).toEqual([
      body.slice(0, 20),
      400,
      'bad_request',
    ]);
  }
});

// The usage's paths are a JSON body too: 1 to MAX_USAGE_PATHS of them, none
// empty.
test('usage params', async () => {
  const tc = hub();
  for (const body of [
    '{}',
    '{"paths": []}',
    '{"paths": [""]}',
    '{"paths": ["/a\\u0000b"]}',
    JSON.stringify({ paths: Array<string>(MAX_USAGE_PATHS + 1).fill('/') }),
  ]) {
    const res = await tc.request('POST', '/api/m/local/p/files/usage', { body });
    expect([body.slice(0, 20), res.status, ((await res.json()) as { error: string }).error]).toEqual([
      body.slice(0, 20),
      400,
      'bad_request',
    ]);
  }
});

test('write params', () => {
  const q = (s: string) => new URLSearchParams(s);
  expect(writeParams(q('path=/a&recreate=1&mtime=12&size=3'))).toEqual({
    path: '/a',
    mode: 'updateOrCreate',
    expect: { size: 3, mtime: 12 },
  });
  // A file changed before 1970: the time its stat said, below 0.
  expect(writeParams(q('path=/a&recreate=1&mtime=-14182940000&size=3'))).toEqual({
    path: '/a',
    mode: 'updateOrCreate',
    expect: { size: 3, mtime: -14182940000 },
  });
  expect(writeParams(q('path=/a&new=1'))).toEqual({ path: '/a', mode: 'create' });
  expect(writeParams(q('path=/a&force=1'))).toEqual({ path: '/a', mode: 'overwrite' });
  for (const bad of [
    'recreate=1&mtime=1&size=1',
    'path=/a&mtime=1&size=1',
    'path=/a&force=1&new=1',
    'path=/a&force=1&recreate=1&mtime=1&size=1',
    'path=/a&new=1&sha256=' + 'a'.repeat(64),
    'path=/a',
    'path=/a&recreate=1&mtime=x&size=1',
    'path=/a&recreate=1&mtime=1',
    'path=/a&recreate=1&mtime=1&size=-1',
    'path=/a&recreate=1&mtime=1.5&size=1',
    'path=/a&recreate=1&mtime=--1&size=1',
    'path=/a&recreate=1&mtime=-&size=1',
    'path=/a&recreate=1&mtime=99999999999999999999&size=1',
  ])
    expect(() => writeParams(q(bad))).toThrow(expect.objectContaining({ code: 'bad_request', status: 400 }));
});

test('upload params', () => {
  const q = (s: string) => new URLSearchParams(s);
  expect(uploadParams(q('path=/a/b.txt'))).toEqual({ path: '/a/b.txt' });
  expect(uploadParams(q('path=/a/b.txt&replace=1'))).toEqual({ path: '/a/b.txt', replace: true });
  expect(() => uploadParams(q('replace=1'))).toThrow(expect.objectContaining({ code: 'bad_request' }));
});

// A change's audit record names the paths it acts on, at most 50 of them
// with their count.
test('audit targets', () => {
  let f: Record<string, unknown> = {};
  auditTargets(f, { path: '/a', to: '/b' });
  expect(f).toEqual({ path: '/a', to: '/b' });
  f = {};
  const many = Array.from({ length: 60 }, (_, i) => `/d/${i}`);
  const dests = Array.from({ length: 60 }, (_, i) => `/r/${i}`);
  auditTargets(f, { paths: many, dests, dir: '/to' });
  expect(f).toEqual({ paths: many.slice(0, 50), count: 60, dests: dests.slice(0, 50), dir: '/to' });
});

test('conflictOf', () => {
  expect(conflictOf('conflict: {"path":"/a","exists":true,"size":3,"mtime":7}')).toEqual({ path: '/a', exists: true, size: 3, mtime: 7 });
  expect(conflictOf('conflict: nonsense')).toEqual({ path: '', exists: false, size: 0, mtime: 0 });
});

/** A usage's totals (protocol.ts usage). */
const USAGE = { files: 3, dirs: 2, links: 1, others: 0, size: 300, disk: 4096, skipped: 0, unreadable: 0, partial: 'entries' };

describe('through the machine', () => {
  interface Call {
    action: string;
    params: Record<string, unknown>;
    body?: string;
    cut?: boolean;
  }
  const calls: Call[] = [];
  const plugin: PluginHandler = async (action, params, conn) => {
    const call: Call = { action, params };
    calls.push(call);
    const reply = (r: Reply) => writeLine(conn.stream, r);
    const path = String(params.path ?? '');
    if (action === 'save' && path === '/old') return reply({ ok: false, code: 'bad_params', error: 'unknown action "save"' });
    if (action === 'save' || action === 'fs.write') {
      if (path === '/conflict')
        return reply({ ok: false, code: 'conflict', error: `conflict: ${JSON.stringify({ path, exists: true, size: 3, mtime: 7 })}` });
      if (action === 'fs.write' && path === '/in/offset-err')
        return reply({ ok: false, code: 'offset_mismatch', error: 'upload offset mismatch: staged 0, requested 99', detail: '0' });
      if (action === 'fs.write' && path === '/in/nospace-pre')
        return reply({ ok: false, code: 'no_space', error: 'no space left on device' });
      await reply({ ok: true });
      const parts: Buffer[] = [];
      const cr = new ChunkReader(conn.reader);
      try {
        for (let b = await cr.read(); b !== null; b = await cr.read()) parts.push(b);
      } catch {
        call.cut = true;
        return;
      }
      call.body = Buffer.concat(parts).toString();
      if (action === 'fs.write')
        return reply({ ok: true, stat: { name: 'f', path, size: call.body.length, mode: 0o644, mtime: 1, is_dir: false } });
      if (path === '/full') return reply({ ok: false, code: 'partial_write', error: 'partial_write: no_space' });
      return reply({ ok: true, plugin: { paths: [path], entry: { path, exists: true, size: call.body.length, mtime: 1 } } });
    }
    if (action === 'stat')
      return reply({ ok: true, plugin: (params.paths as string[]).map((p) => ({ path: p, exists: p !== '/gone', size: 0, mtime: 0 })) });
    if (action === 'usage') {
      const ps = params.paths as string[];
      // A node of an earlier release knows no such action.
      if (ps[0] === '/old') return reply({ ok: false, code: 'bad_params', error: 'bad_params: unknown action "usage"' });
      return reply({ ok: true, plugin: { ...USAGE, items: ps.map((p) => ({ path: p, exists: true, is_dir: true, size: 64, mtime: 1 })) } });
    }
    if (action === 'filter') {
      if (params.query === '[bad') return reply({ ok: false, code: 'bad_regex', error: 'Invalid regular expression' });
      await writeLine(conn.stream, { ok: true } satisfies Reply);
      await writeLine(conn.stream, { matches: [{ path: `${params.dir}/src/Button.tsx` }] });
      if (params.query === 'cut') return void conn.stream.destroy();
      await writeLine(conn.stream, { matches: [{ path: `${params.dir}/lib`, is_dir: true }] });
      await writeLine(conn.stream, { end: 'done' });
      return;
    }
    if (action === 'find') {
      return reply({
        ok: true,
        plugin: {
          matches: [{ path: `${params.dir}/src/Button.tsx`, rel: 'src/Button.tsx', name: 'Button.tsx' }],
        },
      });
    }
    if (action === 'untrash') {
      const ps = params.paths as string[];
      if (ps[0] === '/old') return reply({ ok: false, code: 'bad_params', error: 'bad_params: unknown action "untrash"' });
      return reply({ ok: true, plugin: { paths: params.dests as string[] } });
    }
    if (path === '/exists') return reply({ ok: false, code: 'exists', error: 'exists: /exists' });
    if (path === '/missing') return reply({ ok: false, code: 'not_found', error: 'not_found: /missing' });
    return reply({ ok: true, plugin: { paths: [path || String(params.dir)] } });
  };
  let fc: FilesHub;
  beforeAll(async () => {
    fc = await filesHub({ plugin });
  }, 15_000);
  afterAll(() => fc.stop());
  const post = (action: string, body: RequestInit['body'], query = '') =>
    fetch(`${fc.url}/api/m/local/p/files/${action}${query}`, { method: 'POST', body });
  const lastAudit = () => fc.tc.audit.records().at(-1)!;

  test('changes', async () => {
    // Only the action's own parameters reach the machine.
    let res = await post(
      'mkdir',
      JSON.stringify({ path: '/a', unique: true, force: true, expect: { path: '/a', exists: true, size: 1, mtime: 1 } }),
    );
    expect([res.status, await res.json(), calls.at(-1)]).toEqual([
      200,
      { paths: ['/a'] },
      { action: 'mkdir', params: { path: '/a', unique: true } },
    ]);
    expect(lastAudit()).toMatchObject({ event: 'files.mkdir', plugin: 'files', machine: 'local', path: '/a', status: 200 });

    const many = Array.from({ length: 60 }, (_, i) => `/d/${i}`);
    res = await post('copy', JSON.stringify({ paths: many, dir: '/to' }));
    expect([res.status, calls.at(-1)!.params]).toEqual([200, { paths: many, dir: '/to' }]);
    expect(lastAudit()).toMatchObject({ event: 'files.copy', count: 60, dir: '/to' });
    expect(lastAudit().paths).toHaveLength(50);

    res = await post('untrash', JSON.stringify({ paths: ['/trash/a'], dests: ['/home/a'] }));
    expect([res.status, await res.json()]).toEqual([200, { paths: ['/home/a'] }]);
    expect(lastAudit()).toMatchObject({ event: 'files.untrash', paths: ['/trash/a'], dests: ['/home/a'], count: 1, status: 200 });
    res = await post('untrash', JSON.stringify({ paths: ['/old'], dests: ['/home/old'] }));
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'outdated']);

    // The machine's codes, with the statuses the UI knows.
    res = await post('create', JSON.stringify({ path: '/exists' }));
    expect([res.status, await res.json()]).toEqual([400, { error: 'exists', message: 'exists: /exists' }]);
    expect(lastAudit()).toMatchObject({ event: 'files.create', error: 'exists', status: 400 });
    res = await post('rename', JSON.stringify({ path: '/missing', to: '/b' }));
    expect(res.status).toBe(404);
    res = await post('rename', JSON.stringify({ path: 7 }));
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad_request']);

    res = await post('stat', JSON.stringify({ paths: ['/x', '/gone'] }));
    expect(await res.json()).toEqual({
      entries: [
        { path: '/x', exists: true, size: 0, mtime: 0 },
        { path: '/gone', exists: false, size: 0, mtime: 0 },
      ],
    });
  }, 15_000);

  test('usage: relayed and not audited; a node of an earlier release is outdated', async () => {
    const audits = fc.tc.audit.records().length;
    let res = await post('usage', JSON.stringify({ paths: ['/p', '/q'] }));
    expect([res.status, await res.json(), calls.at(-1)]).toEqual([
      200,
      {
        ...USAGE,
        items: ['/p', '/q'].map((path) => ({ path, exists: true, is_dir: true, size: 64, mtime: 1 })),
      },
      { action: 'usage', params: { paths: ['/p', '/q'] } },
    ]);
    expect(fc.tc.audit.records()).toHaveLength(audits);
    res = await post('usage', JSON.stringify({ paths: ['/old'] }));
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'outdated']);
  });

  test('an older node cannot silently drop the content precondition', async () => {
    const hash = 'a'.repeat(64);
    const before = calls.length;
    const save = (path: string) => post('write', 'edit', `?path=/${path}&recreate=1&mtime=12&size=3&sha256=${hash}`);
    const legacy = await post('write', 'edit', `?path=/old&mtime=12&size=3&sha256=${hash}`);
    expect(legacy.status).toBe(400);
    expect(calls).toHaveLength(before);
    const old = await save('old');
    expect([old.status, await old.json()]).toEqual([400, expect.objectContaining({ error: 'outdated' })]);
    expect(calls.slice(before)).toEqual([expect.objectContaining({ action: 'save' })]);
    expect(calls.at(-1)?.body).toBeUndefined();
    expect((await save('new-node')).status).toBe(200);
    expect(calls.at(-1)).toMatchObject({ action: 'save', body: 'edit', params: { expect: { sha256: hash } } });
  });

  test('write', async () => {
    let res = await post('write', 'héllo', '?path=/f.txt&recreate=1&mtime=12&size=3');
    expect([res.status, await res.json()]).toEqual([
      200,
      { paths: ['/f.txt'], entry: { path: '/f.txt', exists: true, size: 5, mtime: 1 } },
    ]);
    expect(calls.at(-1)).toEqual({
      action: 'save',
      params: { path: '/f.txt', mode: 'updateOrCreate', expect: { size: 3, mtime: 12 } },
      body: 'héllo',
    });
    res = await post('write', 'x', '?path=/f.txt&recreate=1&mtime=-14182940000&size=3');
    expect(res.status).toBe(200);
    expect(calls.at(-1)!.params).toEqual({ path: '/f.txt', mode: 'updateOrCreate', expect: { size: 3, mtime: -14182940000 } });
    res = await post('write', 'x', '?path=/f.txt&force=1');
    expect(calls.at(-1)!.params).toEqual({ path: '/f.txt', mode: 'overwrite' });
    expect(lastAudit()).toMatchObject({ event: 'files.write', path: '/f.txt', force: true, status: 200 });

    // A file changed since the editor loaded it: its state now.
    res = await post('write', 'x', '?path=/conflict&new=1');
    expect([res.status, await res.json()]).toEqual([
      409,
      { error: 'conflict', message: 'file changed', current: { path: '/conflict', exists: true, size: 3, mtime: 7 } },
    ]);
    expect(lastAudit()).toMatchObject({ error: 'conflict', status: 409 });
    // A failure after the text: the machine's code and message.
    res = await post('write', 'x', '?path=/full&new=1');
    expect([res.status, await res.json()]).toEqual([400, { error: 'partial_write', message: 'partial_write: no_space' }]);

    const beforeBig = calls.length;
    res = await post('write', new Uint8Array(MAX_WRITE + 1), '?path=/big&new=1');
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([413, 'too_large']);
    // Upfront Content-Length check refuses oversized saves before touching the machine.
    expect(calls.slice(beforeBig).filter((c) => c.params.path === '/big')).toEqual([]);
    res = await post('write', 'x', '?path=/f.txt');
    expect(res.status).toBe(400);

    // Streaming chunked write exceeding maxWrite aborts the stream (never finishes truncated) and returns 413 too_large.
    const capped = await filesHub({ plugin, maxWrite: 64 });
    try {
      const exact = await fetch(`${capped.url}/api/m/local/p/files/write?path=/exact&new=1`, {
        method: 'POST',
        body: 'x'.repeat(64),
      });
      expect(exact.status).toBe(200);

      const chunked = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(40).fill(0x7a));
          c.enqueue(new Uint8Array(40).fill(0x7a));
          c.close();
        },
      });
      const overRes = await fetch(`${capped.url}/api/m/local/p/files/write?path=/over-write-stream&new=1`, {
        method: 'POST',
        body: chunked,
        ...({ duplex: 'half' } as object),
      });
      expect([overRes.status, ((await overRes.json()) as { error: string }).error]).toEqual([413, 'too_large']);
      await waitFor(
        'the machine saw overflow write stream cut',
        () => calls.find((c) => c.params.path === '/over-write-stream')?.cut === true,
      );
    } finally {
      await capped.stop();
    }
  }, 15_000);

  test('upload', async () => {
    const before = calls.length;
    let res = await post('upload', 'file bytes', '?path=/in/f.bin&replace=1');
    expect([res.status, ((await res.json()) as { paths: string[] }).paths]).toEqual([200, ['/in/f.bin']]);
    expect(calls.at(-1)).toEqual({
      action: 'fs.write',
      params: { op: 'fs.write', path: '/in/f.bin', guarded: true, upload_mode: 'overwrite', early_reply: true },
      body: 'file bytes',
    });
    expect(lastAudit()).toMatchObject({ event: 'files.upload', path: '/in/f.bin', replace: true, size: 10, status: 200 });

    // mode=overwrite (via query or X-Upload-Mode header) also logs audit.replace = true; non-overwrite modes do not.
    res = await post('upload', 'mode bytes', '?path=/in/mode-q.bin&mode=overwrite');
    expect(res.status).toBe(200);
    expect(lastAudit()).toMatchObject({ event: 'files.upload', path: '/in/mode-q.bin', replace: true, size: 10, status: 200 });

    res = await fetch(`${fc.url}/api/m/local/p/files/upload?path=/in/mode-h.bin`, {
      method: 'POST',
      headers: { 'X-Upload-Mode': 'overwrite' },
      body: 'hdr bytes',
    });
    expect(res.status).toBe(200);
    expect(lastAudit()).toMatchObject({ event: 'files.upload', path: '/in/mode-h.bin', replace: true, size: 9, status: 200 });

    res = await post('upload', 'safe', '?path=/in/mode-rename.bin&mode=rename');
    expect(res.status).toBe(200);
    expect(lastAudit().replace).toBeUndefined();

    // Pre-reply upload errors (offset_mismatch, no_space) map to 409/507 instead of agentFail's 400.
    const offRes = await post('upload', 'tail', '?path=/in/offset-err&uploadId=explorer-lease-1&offset=99');
    expect([offRes.status, ((await offRes.json()) as { error: string }).error]).toEqual([409, 'offset_mismatch']);
    const nsRes = await post('upload', 'tail', '?path=/in/nospace-pre');
    expect([nsRes.status, ((await nsRes.json()) as { error: string }).error]).toEqual([507, 'no_space']);

    // Over the limit: refused before anything reaches the machine.
    const raw = async (head: string, body: Buffer, keep = false) => {
      const s = connect(Number(new URL(fc.url).port), '127.0.0.1');
      s.on('error', () => {});
      let out = '';
      s.on('data', (d) => (out += d.toString()));
      s.write(head + body.toString('latin1'));
      return { s, out: () => out, keep };
    };
    const big = await raw(
      `POST /api/m/local/p/files/upload?path=/in/big HTTP/1.1\r\nHost: ${new URL(fc.url).host}\r\nContent-Length: ${MAX_UPLOAD + 1}\r\n\r\n`,
      Buffer.alloc(10),
    );
    await waitFor('an answer', () => big.out().includes('\r\n\r\n'));
    expect(big.out()).toStartWith('HTTP/1.1 413');
    expect(big.out()).toContain('too_large');
    big.s.destroy();
    expect(calls.slice(before + 1).filter((c) => c.params.path === '/in/big')).toEqual([]);

    // A request that ends early leaves nothing: the machine sees no end.
    const cut = await raw(
      `POST /api/m/local/p/files/upload?path=/in/cut HTTP/1.1\r\nHost: ${new URL(fc.url).host}\r\nContent-Length: 100000\r\n\r\n`,
      Buffer.alloc(1000),
    );
    await waitFor('the upload at the machine', () => calls.some((c) => c.params.path === '/in/cut'));
    cut.s.destroy();
    await waitFor('the machine saw it cut', () => calls.find((c) => c.params.path === '/in/cut')!.cut === true);

    // Chunked streaming upload exceeding maxUpload aborts the stream (never finishes truncated) and returns 413 too_large.
    const capped = await filesHub({ plugin, maxUpload: 64 });
    try {
      const okRes = await fetch(`${capped.url}/api/m/local/p/files/upload?path=/in/exact`, {
        method: 'POST',
        body: 'x'.repeat(64),
      });
      expect(okRes.status).toBe(200);

      const chunked = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(40).fill(0x7a));
          c.enqueue(new Uint8Array(40).fill(0x7a));
          c.close();
        },
      });
      const overRes = await fetch(`${capped.url}/api/m/local/p/files/upload?path=/in/over-stream`, {
        method: 'POST',
        body: chunked,
        ...({ duplex: 'half' } as object),
      });
      expect([overRes.status, ((await overRes.json()) as { error: string }).error]).toEqual([413, 'too_large']);
      await waitFor('the machine saw overflow stream cut', () => calls.find((c) => c.params.path === '/in/over-stream')?.cut === true);
    } finally {
      await capped.stop();
    }
  }, 15_000);

  test('find validates query params and relays to machine', async () => {
    let res = await fetch(`${fc.url}/api/m/local/p/files/find`);
    expect(res.status).toBe(400);
    res = await fetch(`${fc.url}/api/m/local/p/files/find?dir=/repo&limit=501`);
    expect(res.status).toBe(400);
    res = await fetch(`${fc.url}/api/m/local/p/files/find?dir=/repo&exclude=bad/path`);
    expect(res.status).toBe(400);
    res = await fetch(`${fc.url}/api/m/local/p/files/find?dir=/repo&query=Button&limit=25`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      matches: [{ path: '/repo/src/Button.tsx', rel: 'src/Button.tsx', name: 'Button.tsx' }],
    });
    expect(calls.at(-1)).toEqual({ action: 'find', params: { dir: '/repo', query: 'Button', limit: 25 } });
  }, 15_000);

  test("filter validates its params and passes on the machine's lines as they come", async () => {
    const filter = (q: string) => fetch(`${fc.url}/api/m/local/p/files/filter?${q}`);
    for (const q of ['dir=/repo', 'query=a', 'dir=/repo&query=a&regex=maybe', 'dir=/repo&query=a&exclude=bad/path'])
      expect([q, (await filter(q)).status]).toEqual([q, 400]);

    let res = await filter('dir=/repo&query=%5EButton%5C.tsx%24&regex=1&hidden=1&exclude=.git&exclude=*.tmp');
    expect([res.status, res.headers.get('Content-Type')]).toEqual([200, 'application/x-ndjson; charset=utf-8']);
    expect(
      (await res.text())
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    ).toEqual([{ matches: [{ path: '/repo/src/Button.tsx' }] }, { matches: [{ path: '/repo/lib', is_dir: true }] }, { end: 'done' }]);
    expect(calls.at(-1)).toEqual({
      action: 'filter',
      params: { dir: '/repo', query: '^Button\\.tsx$', regex: true, hidden: true, exclude: ['.git', '*.tmp'] },
    });

    // Refused by the machine: an answer of its own, before any line.
    res = await filter('dir=/repo&query=%5Bbad&regex=1');
    expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad_regex']);
    // Cut without its end: the client is told that the answer is not whole.
    await expect(filter('dir=/repo&query=cut').then((r) => r.text())).rejects.toThrow();
  }, 15_000);

  test('copy-from pipes directly between two machines on the hub with auth, size cap and audit', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'files-copy-from-'));
    const received: Array<{ path: string; replace?: boolean; body: string }> = [];
    const twoPlugin: PluginHandler = async (action, params, conn) => {
      if (action === 'fs.write') {
        const p = params as { path: string; upload_mode: string };
        await writeLine(conn.stream, { ok: true } satisfies Reply);
        const chunks: Buffer[] = [];
        const cr = new ChunkReader(conn.reader);
        for (let b = await cr.read(); b !== null; b = await cr.read()) chunks.push(b);
        received.push({ path: p.path, replace: p.upload_mode === 'overwrite', body: Buffer.concat(chunks).toString('utf8') });
        await writeLine(conn.stream, {
          ok: true,
          stat: { path: p.path, name: 'src.txt', size: 21, mode: 0o644, mtime: 1, is_dir: false },
        } satisfies Reply);
        return;
      }
      await writeLine(conn.stream, { ok: true, plugin: { paths: [] } } satisfies Reply);
    };
    try {
      writeFileSync(join(dir, 'src.txt'), 'hello across machines');
      mkdirSync(join(dir, 'sub'));
      const two = await filesHub({
        plugin: twoPlugin,
        root: { posix: '/r', local: dir },
        specs: [localSpec(), sshSpec('far', 'far', 'far')],
        maxUpload: 64,
      });
      try {
        const res = await fetch(`${two.url}/api/m/far/p/files/copy-from`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'local', fromPath: '/r/src.txt', path: '/dst/src.txt', replace: true }),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('Content-Type')).toContain('application/x-ndjson');
        const lines = (await res.text())
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l) as Record<string, unknown>);
        expect(lines.some((l) => l.t === 'sent' && l.sent === 21)).toBe(true);
        expect(lines.at(-1)).toMatchObject({ t: 'done', result: { paths: ['/dst/src.txt'], entry: { size: 21 } } });
        expect(received).toEqual([{ path: '/dst/src.txt', replace: true, body: 'hello across machines' }]);
        const audit = two.tc.audit.records().findLast((e) => e.event === 'files.copy_from');
        expect(audit).toMatchObject({
          event: 'files.copy_from',
          from: 'local',
          fromPath: '/r/src.txt',
          path: '/dst/src.txt',
          replace: true,
          size: 21,
          status: 200,
        });

        // Pre-transfer errors answer before streaming.
        const dirRes = await fetch(`${two.url}/api/m/far/p/files/copy-from`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'local', fromPath: '/r/sub', path: '/dst/sub' }),
        });
        expect([dirRes.status, ((await dirRes.json()) as { error: string }).error]).toEqual([400, 'is_dir']);

        writeFileSync(join(dir, 'big.bin'), 'x'.repeat(80));
        const bigRes = await fetch(`${two.url}/api/m/far/p/files/copy-from`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'local', fromPath: '/r/big.bin', path: '/dst/big.bin' }),
        });
        expect([bigRes.status, ((await bigRes.json()) as { error: string }).error]).toEqual([413, 'too_large']);

        const missRes = await fetch(`${two.url}/api/m/far/p/files/copy-from`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: 'local', fromPath: '/r/nope.txt', path: '/dst/nope.txt' }),
        });
        expect([missRes.status, ((await missRes.json()) as { error: string }).error]).toEqual([404, 'not_found']);
      } finally {
        await two.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
