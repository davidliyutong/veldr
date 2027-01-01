// The Git feature's routes: reads and changes, their guards and audit
// records, the parameters that reach a machine (a fake of the machine's
// plugin op) and what passes back to the page; and its settings.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { estimateCacheBytes } from '../../../../backend/shared/lib/cache.ts';
import { write } from '../../../../backend/shared/lib/streamio.ts';
import {
  MAX_INLINE,
  Op,
  readBody,
  writeLine,
  type Header,
  type Info,
  type Reply,
} from '../../../../backend/shared/proto/agentproto/index.ts';
import { Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { closeStream, type AgentStream } from '../../../../backend/kernel/machines/transport/session.ts';
import {
  agentDialer,
  checkGuarded,
  localSpec,
  running,
  sshSpec,
  TEST_INFO,
  testHub,
  testMachines,
  waitFor,
} from '../../../../backend/kernel/testing.ts';
import { auditFields, blobTag, gitPlugin, MAX_BODY, MAX_WRITE_INDEX_BODY, queryParams } from '../index.ts';
import type { RemoteStep } from '../../shared/contract.ts';
import { GitRemoteOps } from '../remoteOps.ts';
import { BODY_READS, gitProtocol, MAX_RAW, READ_MS, READS, STREAM_READS, WRITE_MS, WRITES } from '../../protocol.ts';
import { settings } from '../settings.ts';

const ON = { 'plugins.git.enabled': true };
const offlineHub = () => testHub({ catalog: [gitPlugin()], machines: testMachines([sshSpec('x', 'x', 'x', false)]), settings: { ...ON } });

const stops: Array<() => Promise<void>> = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Call {
  action: string;
  params: Record<string, unknown>;
}

/** A hub whose machine x (with local, the hub's own machine "local" of
 * that information) answers the git actions with reply, and a streaming
 * action's reply with the bytes of bytes after it. */
async function withMachine(
  reply: (action: string, params: Record<string, unknown>) => Reply,
  o: {
    local?: Info;
    bytes?: (action: string, params: Record<string, unknown>) => Buffer | undefined;
    stream?: (action: string, params: Record<string, unknown>, s: AgentStream['stream']) => Promise<void>;
  } = {},
) {
  const calls: Call[] = [];
  const serve = async (h: Header, conn: AgentStream) => {
    try {
      if (h.op !== Op.Plugin || h.plugin !== 'git') return void (await writeLine(conn.stream, { ok: false, error: 'unsupported' }));
      const params = (h.params_length ? await readBody(conn.reader, h.params_length) : (h.params ?? {})) as Record<string, unknown>;
      calls.push({ action: h.action ?? '', params });
      // A large result follows its line as a body, as the node sends it.
      const rep = reply(h.action ?? '', params);
      const body = rep.ok && rep.plugin !== undefined ? Buffer.from(JSON.stringify(rep.plugin)) : undefined;
      if (body && body.length > MAX_INLINE) {
        await writeLine(conn.stream, { ok: true, plugin_length: body.length });
        await write(conn.stream, body);
      } else await writeLine(conn.stream, rep);
      if (o.stream) await o.stream(h.action ?? '', params, conn.stream);
      else {
        const after = o.bytes?.(h.action ?? '', params);
        if (after) await write(conn.stream, after);
      }
    } finally {
      conn.reader.release();
      closeStream(conn.stream);
    }
  };
  const id = o.local ? 'local' : 'x';
  const machines = o.local
    ? testMachines([localSpec()], { dial: agentDialer({ serve, info: o.local }) })
    : testMachines([sshSpec('x')], { dial: agentDialer({ serve }) });
  const tc = testHub({ catalog: [gitPlugin()], machines, settings: { ...ON } });
  stops.push(running(tc.hub));
  await waitFor(`${id} ready`, () => machines.get(id)!.ready);
  return { tc, calls };
}

// Reads are GETs, not guarded; a read with a body (summaries) is a POST
// refused to other sites; every change is a POST, refused to other sites.
test('routes', async () => {
  const bodyReads = BODY_READS.map((r) => `POST /api/m/:id/p/git/${r}`);
  const tc = offlineHub();
  const { problems, checked } = await checkGuarded(tc, { machine: 'x' });
  expect(problems).toEqual([]);
  expect(checked.sort()).toEqual(
    [
      ...WRITES.map((w) => `POST /api/m/:id/p/git/${w}`),
      ...bodyReads,
      'POST /api/m/:id/p/git/remote',
      'DELETE /api/m/:id/p/git/remote/:op',
    ].sort(),
  );
  const reads = tc.hub.http.app.routes
    .filter((r) => r.method === 'GET' && r.path.startsWith('/api/m/:id/p/git/'))
    .map((r) => r.path.slice('/api/m/:id/p/git/'.length));
  expect([...new Set(reads)].sort()).toEqual([...READS, ...STREAM_READS].sort());
  expect(new Set([...READS, ...STREAM_READS, ...BODY_READS, ...WRITES]).size).toBe(
    READS.length + STREAM_READS.length + BODY_READS.length + WRITES.length,
  );
  // Each is an action of the machine's side, with its time limit.
  for (const a of [...READS, ...STREAM_READS, ...BODY_READS]) expect([a, gitProtocol.actions[a].timeoutMs]).toEqual([a, READ_MS]);
  expect(gitProtocol.actions.raw.stream).toBe(true);
  for (const a of WRITES) expect([a, gitProtocol.actions[a].timeoutMs]).toEqual([a, WRITE_MS]);
});

// A change's audit record names what it acted on and how it ended, never
// its patch or message, and paths only by their number.
test('change audit', async () => {
  const tc = offlineHub();
  const body = {
    repo: '/home/u/r',
    name: 'topic',
    remote: 'origin',
    force: true,
    forceWithLease: true,
    amend: true,
    all: false,
    mode: 'hard',
    rev: 'abc123',
    hash: 'def456',
    paths: ['a', 'b'],
    untracked: ['c'],
    message: 'SECRET-MESSAGE',
    patch: 'SECRET-PATCH',
  };
  const res = await tc.request('POST', '/api/m/x/p/git/commit', { body: JSON.stringify(body) });
  expect(res.status).toBe(409);
  const recs = tc.audit.records();
  expect(recs.map((r) => r.event)).toEqual(['git.commit.done', 'git.commit']);
  const { time: _, ...done } = recs[0]!;
  expect(done).toEqual({
    event: 'git.commit.done',
    repo: '/home/u/r',
    name: 'topic',
    // The change's remote, over the request's address.
    remote: 'origin',
    force: true,
    forceWithLease: true,
    amend: true,
    mode: 'hard',
    rev: 'abc123',
    hash: 'def456',
    paths: 3,
    machine: 'x',
    ok: false,
    code: 'offline',
  });
  expect(tc.audit.text()).not.toContain('SECRET');
  const { time: __, ...route } = recs[1]!;
  expect(route).toEqual({ event: 'git.commit', remote: '127.0.0.1', plugin: 'git', machine: 'x', status: 409, error: 'offline' });
  expect(auditFields({ repo: 'é'.repeat(300) }).repo).toBe('é'.repeat(256));
});

test('query params', () => {
  const q = new URLSearchParams('repo=/r&skip=300&limit=10&branch=main&branch=dev&remotes=1&noFiles=1&rev=abc&parent=2&other=x&path=');
  expect(queryParams(q)).toEqual({
    repo: '/r',
    skip: 300,
    limit: 10,
    branches: ['main', 'dev'],
    remotes: true,
    noFiles: true,
    rev: 'abc',
    parent: 2,
  });
  expect(queryParams(new URLSearchParams('dir=/home/u/projects&depth=2&limit=64&hidden=1'))).toEqual({
    dir: '/home/u/projects',
    depth: 2,
    limit: 64,
    hidden: true,
  });
  expect(queryParams(new URLSearchParams('repo=/r&path=a.txt&source=index&maxBytes=4096&stagedOnly=1'))).toEqual({
    repo: '/r',
    path: 'a.txt',
    source: 'index',
    maxBytes: 4096,
    stagedOnly: true,
  });
  for (const bad of ['skip=a', 'limit=1.5', 'parent=99999999999999999999', 'depth=x', 'maxBytes=-1'])
    expect(() => queryParams(new URLSearchParams(bad))).toThrow(expect.objectContaining({ code: 'bad_request', status: 400 }));
});

// A change's body is a JSON object of at most MAX_BODY bytes (bad_request
// before the machine is asked); a member of another type than the agent
// reads fails with its code, bad_params.
test('change bodies', async () => {
  const { tc, calls } = await withMachine(() => ({ ok: true, plugin: {} }));
  for (const body of ['', 'not json', '[]', '"x"', JSON.stringify({ message: 'x'.repeat(MAX_BODY) })]) {
    const res = await tc.request('POST', '/api/m/x/p/git/stage', { body });
    expect([body.slice(0, 10), res.status, ((await res.json()) as { error: string }).error]).toEqual([
      body.slice(0, 10),
      400,
      'bad_request',
    ]);
  }
  expect(tc.audit.records().filter((r) => r.event === 'git.stage.done')).toEqual([]);
  const res = await tc.request('POST', '/api/m/x/p/git/stage', { body: '{"repo":"/r","paths":"a"}' });
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad_params']);
  expect(tc.audit.records().find((r) => r.event === 'git.stage.done')).toMatchObject({ ok: false, code: 'bad_params' });
  expect(calls).toEqual([]);
  // null is no body, a null member none.
  expect((await tc.request('POST', '/api/m/x/p/git/fetch', { body: 'null' })).status).toBe(200);
  expect((await tc.request('POST', '/api/m/x/p/git/fetch', { body: '{"repo":"/r","remote":null,"x":1}' })).status).toBe(200);
  expect(calls).toEqual([
    { action: 'fetch', params: {} },
    { action: 'fetch', params: { repo: '/r' } },
  ]);
});

// What the machine answers passes to the page as it is, members the
// protocol does not name too; its failures keep their codes.
test('through the machine', async () => {
  const log = {
    commits: [{ hash: 'a', parents: [], author: 'u', email: 'e', date: 1, subject: 's', extra: 1 }],
    more: false,
    future: true,
  };
  const { tc, calls } = await withMachine((action, p) => {
    switch (action) {
      case 'log':
        return { ok: true, plugin: log };
      case 'branches':
        return { ok: true, plugin: [] };
      case 'blob':
        return { ok: true, plugin: { exists: true, text: 'x'.repeat(3 << 20), size: 3 << 20 } };
      case 'push':
        return { ok: false, code: 'auth_required', error: 'git push: terminal prompts disabled' };
      case 'checkout':
        return { ok: true, plugin: { output: `switched to ${String(p.name)}` } };
      case 'repos':
        return { ok: true, plugin: { repos: ['/p/a', '/p/b'], truncated: true } };
      case 'summaries':
        return {
          ok: true,
          plugin: (p.repos as string[]).map((repo) => ({ repo, staged: 1, unstaged: 0, untracked: 0, conflicted: 0, later: 1 })),
        };
    }
    return { ok: false, code: 'not_a_repo', error: '/r is not the top level of a repository' };
  });
  let res = await tc.request('GET', '/api/m/x/p/git/log?repo=/r&skip=300&branch=main');
  expect([res.status, res.headers.get('Cache-Control'), await res.json()]).toEqual([200, 'no-store', log]);
  // An empty list is a list.
  res = await tc.request('GET', '/api/m/x/p/git/branches?repo=/r');
  expect([res.status, await res.text()]).toEqual([200, '[]']);
  // A result larger than a line comes as a body.
  res = await tc.request('GET', '/api/m/x/p/git/blob?repo=/r&path=a&source=head');
  expect(((await res.json()) as { text: string }).text.length).toBe(3 << 20);
  res = await tc.request('GET', '/api/m/x/p/git/status?repo=/r');
  expect([res.status, await res.json()]).toEqual([400, { error: 'not_a_repo', message: '/r is not the top level of a repository' }]);
  res = await tc.request('POST', '/api/m/x/p/git/push', { body: '{"repo":"/r","remote":"origin","forceWithLease":true}' });
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'auth_required']);
  res = await tc.request('POST', '/api/m/x/p/git/checkout', { body: '{"repo":"/r","name":"dev"}' });
  expect([res.status, await res.json()]).toEqual([200, { output: 'switched to dev' }]);
  res = await tc.request('GET', '/api/m/x/p/git/repos?dir=/p&depth=2&hidden=1');
  expect([res.status, await res.json()]).toEqual([200, { repos: ['/p/a', '/p/b'], truncated: true }]);
  // The list of a summaries read is its JSON body; a read, not audited.
  res = await tc.request('POST', '/api/m/x/p/git/summaries', { body: '{"repos":["/p/a","/p/b"]}' });
  expect([res.status, res.headers.get('Cache-Control'), await res.json()]).toEqual([
    200,
    'no-store',
    ['/p/a', '/p/b'].map((repo) => ({ repo, staged: 1, unstaged: 0, untracked: 0, conflicted: 0, later: 1 })),
  ]);
  res = await tc.request('POST', '/api/m/x/p/git/summaries', { body: '{"repos":"/p/a"}' });
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad_params']);
  res = await tc.request('POST', '/api/m/x/p/git/summaries', { body: 'not json' });
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad_request']);
  expect(calls).toEqual([
    { action: 'log', params: { repo: '/r', skip: 300, branches: ['main'] } },
    { action: 'branches', params: { repo: '/r' } },
    { action: 'blob', params: { repo: '/r', path: 'a', source: 'head' } },
    { action: 'status', params: { repo: '/r' } },
    { action: 'push', params: { repo: '/r', remote: 'origin', forceWithLease: true } },
    { action: 'checkout', params: { repo: '/r', name: 'dev' } },
    { action: 'repos', params: { dir: '/p', depth: 2, hidden: true } },
    { action: 'summaries', params: { repos: ['/p/a', '/p/b'] } },
  ]);
  const done = tc.audit.records().filter((r) => String(r.event).endsWith('.done'));
  expect(done.map((r) => [r.event, r.ok, r.code])).toEqual([
    ['git.push.done', false, 'auth_required'],
    ['git.checkout.done', true, undefined],
  ]);
  // Off, every route answers plugin_disabled.
  await tc.setSetting('plugins.git.enabled', false);
  res = await tc.request('GET', '/api/m/x/p/git/status?repo=/r');
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([404, 'plugin_disabled']);
});

// raw answers with a file's bytes of a version, as the file route answers
// with the working tree's: typed by its name (never HTML, PDFs without the
// sandbox their viewer refuses), never sniffed, its ETag the blob's id, 304
// for the blob the client holds (the machine sends nothing then), 404 for a
// file the version does not have, 413 over MAX_RAW; open to those who
// read. The query's parameters
// reach the machine; a hash only from If-None-Match.
test('raw', async () => {
  const oid = 'ab'.repeat(20);
  const bytes = Buffer.from('%PDF-1.7\n\u0000\u00ffbinary\n%%EOF\n', 'latin1');
  const big = Buffer.alloc(300 << 10, 7);
  const overRawSize = MAX_RAW + 16;
  const chunk1M = Buffer.alloc(1 << 20, 0x42);
  const { tc, calls } = await withMachine(
    (_a, p) => {
      switch (p.path) {
        case 'gone.png':
          return { ok: true, plugin: { exists: false, size: 0 } };
        case 'huge.pdf':
          // Older node replying with tooLarge: true and sending no body.
          return { ok: true, plugin: { exists: true, oid, size: MAX_RAW + 1, tooLarge: true } };
        case 'streamed-over-64m.pdf':
          // Node streaming a >64 MiB blob directly with no Hub-side MAX_RAW rejection.
          return { ok: true, plugin: { exists: true, oid, size: overRawSize } };
        case 'big.png':
          return { ok: true, plugin: { exists: true, oid, size: big.length } };
      }
      return { ok: true, plugin: { exists: true, oid, size: bytes.length } };
    },
    {
      stream: async (_a, p, s) => {
        if (p.hash === oid || p.path === 'gone.png' || p.path === 'huge.pdf') return;
        if (p.path === 'streamed-over-64m.pdf') {
          let left = overRawSize;
          while (left > 0) {
            const n = Math.min(left, chunk1M.length);
            await write(s, n === chunk1M.length ? chunk1M : chunk1M.subarray(0, n));
            left -= n;
          }
          return;
        }
        await write(s, p.path === 'big.png' ? big : bytes);
      },
    },
  );
  let res = await tc.request('GET', '/api/m/x/p/git/raw?repo=/r&path=d/a.pdf&source=abc1234&parent=1');
  expect(res.status).toBe(200);
  expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  const headers = ['Content-Type', 'Content-Length', 'ETag', 'X-Content-Type-Options', 'Content-Security-Policy'];
  expect(Object.fromEntries(headers.map((h) => [h, res.headers.get(h)]))).toEqual({
    'Content-Type': 'application/pdf',
    'Content-Length': String(bytes.length),
    ETag: blobTag(oid),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': null,
  });
  // Larger than the stream's window: it comes whole.
  res = await tc.request('GET', '/api/m/x/p/git/raw?repo=/r&path=big.png&source=index');
  expect([res.status, res.headers.get('Content-Type'), Buffer.from(await res.arrayBuffer()).equals(big)]).toEqual([200, 'image/png', true]);
  // An HTML file is text, sandboxed.
  res = await tc.request('GET', '/api/m/x/p/git/raw?repo=/r&path=x.html&source=head');
  expect([res.headers.get('Content-Type'), res.headers.get('Content-Security-Policy')?.includes('sandbox')]).toEqual([
    'text/plain; charset=utf-8',
    true,
  ]);
  await res.arrayBuffer();
  // The client holds it: 304, nothing follows.
  res = await tc.request('GET', '/api/m/x/p/git/raw?repo=/r&path=a.pdf&source=head', { headers: { 'If-None-Match': blobTag(oid) } });
  expect([res.status, res.headers.get('ETag'), await res.text()]).toEqual([304, blobTag(oid), '']);
  // Anything else in If-None-Match, and a hash in the query, are not passed on.
  res = await tc.request('GET', `/api/m/x/p/git/raw?repo=/r&path=a.pdf&source=head&hash=${oid}`, {
    headers: { 'If-None-Match': 'W/"1-2"' },
  });
  expect(res.status).toBe(200);
  await res.arrayBuffer();
  res = await tc.request('GET', '/api/m/x/p/git/raw?repo=/r&path=gone.png&source=head');
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([404, 'not_found']);
  res = await tc.request('GET', '/api/m/x/p/git/raw?repo=/r&path=huge.pdf&source=head');
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([413, 'too_large']);
  // Files larger than MAX_RAW stream directly through the hub without artificial rejection.
  res = await tc.request('GET', '/api/m/x/p/git/raw?repo=/r&path=streamed-over-64m.pdf&source=head');
  expect([res.status, res.headers.get('Content-Length')]).toEqual([200, String(overRawSize)]);
  let streamed = 0;
  for await (const chunk of res.body!) streamed += chunk.byteLength;
  expect(streamed).toBe(overRawSize);
  expect(calls.map((c) => c.action)).toEqual(Array(8).fill('raw'));
  expect(calls[0].params).toEqual({ repo: '/r', path: 'd/a.pdf', source: 'abc1234', parent: 1 });
  expect(calls[3].params).toEqual({ repo: '/r', path: 'a.pdf', source: 'head', hash: oid });
  expect(calls[4].params).toEqual({ repo: '/r', path: 'a.pdf', source: 'head' });
});

// A file of the hub's own state on its host is refused to blob and raw as
// the file routes refuse it (kernel/access/hubstate.ts).
test('the hub state on its host', async () => {
  const home = mkdtempSync(join(tmpdir(), 'git-hub-guard-'));
  dirs.push(home);
  const data = join(home, '.hubstate');
  mkdirSync(data);
  for (const f of ['settings.json', 'hub-identity.json']) writeFileSync(join(data, f), '{}');
  const local = { ...TEST_INFO, home, data_dir: data, upload_dir: join(home, 'up') };
  const reply = (): Reply => ({ ok: true, plugin: { exists: false, text: '', size: 0 } });
  type Hub = Awaited<ReturnType<typeof withMachine>>['tc'];
  const read = async (tc: Hub, action: string, path: string) =>
    (await tc.request('GET', `/api/m/local/p/git/${action}?repo=${encodeURIComponent(home)}&path=${encodeURIComponent(path)}&source=head`))
      .status;
  const operator = await withMachine(reply, { local });
  for (const action of ['blob', 'raw']) {
    expect([action, await read(operator.tc, action, '.hubstate/hub-identity.json')]).toEqual([action, 403]);
    expect([action, await read(operator.tc, action, 'proj/a.png')]).toEqual([action, action === 'raw' ? 404 : 200]);
  }
  expect(operator.calls.map((c) => c.params.path)).toEqual(['proj/a.png', 'proj/a.png']);
  expect(operator.tc.audit.records().filter((r) => r.event === 'denied.hub_file').length).toBe(2);
  expect(await read(operator.tc, 'raw', '.hubstate/settings.json')).toBe(404);

  const writeIdx = async (tc: Hub, path: string) =>
    (
      await tc.request('POST', '/api/m/local/p/git/writeIndex', {
        body: JSON.stringify({ repo: home, path, text: 'pwned' }),
      })
    ).status;
  const opCallsBefore = operator.calls.length;
  expect(await writeIdx(operator.tc, '.hubstate/hub-identity.json')).toBe(403);
  expect(await writeIdx(operator.tc, 'proj/../.hubstate/hub-identity.json')).toBe(403);
  expect(operator.calls.length).toBe(opCallsBefore);
});

test('a mode-checked save never retries with an older unchecked action', async () => {
  const { tc, calls } = await withMachine((action, p) =>
    action === 'writeIndexChecked' && p.path === 'old'
      ? { ok: false, code: 'bad_params', error: 'unknown action "writeIndexChecked"' }
      : { ok: true, plugin: { oid: 'b'.repeat(40), mode: '100755', worktreeSync: 'synced_equal' } },
  );
  const save = (path: string) =>
    tc.request('POST', '/api/m/x/p/git/writeIndex', {
      body: JSON.stringify({ repo: '/r', path, text: 'edit', expectedOid: 'a'.repeat(40), expectedMode: '100755' }),
    });
  const old = await save('old');
  expect([old.status, await old.json()]).toEqual([400, expect.objectContaining({ error: 'outdated' })]);
  expect(calls.map((c) => c.action)).toEqual(['writeIndexChecked']);
  expect((await save('new-node')).status).toBe(200);
  expect(calls.at(-1)).toMatchObject({ action: 'writeIndexChecked', params: { expectedMode: '100755', expectedOid: 'a'.repeat(40) } });
});

test('writeIndex body limit, 409 conflict/busy mapping, and audit redaction', async () => {
  const { tc, calls } = await withMachine((action, p) => {
    if (action !== 'writeIndex') return { ok: true, plugin: {} };
    if (p.path === 'conflict.txt') return { ok: false, code: 'index_conflict', error: 'staged changed', detail: 'a'.repeat(40) };
    if (p.path === 'busy.txt') return { ok: false, code: 'index_busy', error: 'index locked' };
    if (p.path === 'unmerged.txt') return { ok: false, code: 'conflicts', error: 'unmerged path' };
    if (p.path === 'too-large.txt') return { ok: false, code: 'too_large', error: 'text exceeds 8388608 bytes' };
    if (p.path === 'no-space.txt') return { ok: false, code: 'no_space', error: 'ENOSPC: no space left on device' };
    if (p.path === 'rofs.txt') return { ok: false, code: 'read_only_fs', error: 'EROFS: read-only file system' };
    if (p.path === 'denied.txt') return { ok: false, code: 'denied', error: 'EACCES: permission denied' };
    return {
      ok: true,
      plugin: {
        oid: 'b'.repeat(40),
        mode: '100644',
        worktreeSync: 'synced_equal',
        worktreeStat: { size: String(p.text ?? '').length, mtime: 1234 },
      },
    };
  });

  // Accepts bodies larger than MAX_BODY (5 MiB) up to MAX_WRITE_INDEX_BODY (10 MiB).
  const largeText = 'x'.repeat(MAX_BODY + 1024);
  let res = await tc.request('POST', '/api/m/x/p/git/writeIndex', {
    body: JSON.stringify({ repo: '/r', path: 'big.txt', text: largeText }),
  });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ oid: 'b'.repeat(40), mode: '100644', worktreeSync: 'synced_equal' });
  expect(calls.at(-1)?.action).toBe('writeIndex');
  // Audit log must never contain the written file text.
  expect(tc.audit.text()).not.toContain('xxxx');

  // Rejects bodies over MAX_WRITE_INDEX_BODY.
  res = await tc.request('POST', '/api/m/x/p/git/writeIndex', {
    body: JSON.stringify({ repo: '/r', path: 'huge.txt', text: 'y'.repeat(MAX_WRITE_INDEX_BODY) }),
  });
  expect([res.status, ((await res.json()) as { error: string }).error]).toEqual([400, 'bad_request']);

  // Maps writeIndex conflict/storage/size error codes to proper HTTP statuses.
  for (const [path, status, code] of [
    ['conflict.txt', 409, 'index_conflict'],
    ['busy.txt', 409, 'index_busy'],
    ['unmerged.txt', 409, 'conflicts'],
    ['too-large.txt', 413, 'too_large'],
    ['no-space.txt', 507, 'no_space'],
    ['rofs.txt', 403, 'read_only_fs'],
    ['denied.txt', 403, 'denied'],
  ] as const) {
    res = await tc.request('POST', '/api/m/x/p/git/writeIndex', {
      body: JSON.stringify({ repo: '/r', path, text: 'hi', expectedOid: 'c'.repeat(40) }),
    });
    expect([path, res.status, ((await res.json()) as { error: string }).error]).toEqual([path, status, code]);
  }
});

// The results are typed as the agent writes them (lists are lists, never
// null), and keep what a later agent adds, also in nested objects.
test('results', () => {
  const detail = { hash: 'a', parents: [], author: 'u', email: 'e', date: 1, subject: 's' };
  const commit = { ...detail, committer: 'c', committerEmail: 'ce', commitDate: 2, message: 'm', x: 1 };
  const show = { commit, base: 'b', target: 't', files: [], y: 2 };
  expect(gitProtocol.actions.show.result.parse(show)).toEqual(show);
  expect(gitProtocol.actions.show.result.safeParse({ ...show, files: null }).success).toBe(false);
  const repo = { root: '/r', gitDir: '/r/.git', commonDir: '/r/.git', ahead: 0, behind: 0, remotes: [] };
  expect(gitProtocol.actions.repo.result.parse(repo)).toEqual(repo);
  expect(gitProtocol.actions.status.result.safeParse({ ahead: 0, behind: 0, files: [{ path: 'a', x: '.', y: 'M' }] }).success).toBe(false);
  expect(gitProtocol.actions.diffStat.result.parse({ worktree: { a: [1, 2] }, staged: {} })).toEqual({
    worktree: { a: [1, 2] },
    staged: {},
  });
  expect(gitProtocol.actions.tags.result.parse([])).toEqual([]);
  expect(gitProtocol.actions.stage.result.parse({})).toEqual({});
  expect(gitProtocol.actions.repos.result.parse({ repos: [] })).toEqual({ repos: [] });
  expect(gitProtocol.actions.summaries.result.safeParse([{ repo: '/r', error: 'busy' }]).success).toBe(false);
});

// The settings: their defaults (what the UI does without them), and values
// out of their range refused.
test('settings', () => {
  const st = new Settings('', { modules: [settings] });
  expect(Object.fromEntries(st.defs().map((d) => [d.key, st.get(d.key)]))).toEqual({
    'git.mixedLineEndings': 'keep',
    'git.changesView': 'list',
    'git.untrackedChanges': 'mixed',
    'git.diffCollapseUnchanged': true,
    'git.diffInline': false,
    'git.diffWordWrap': false,
    'git.autoFetch': 0,
    'git.confirmSync': false,
    'git.confirmCommitAll': true,
    'git.graphPageSize': 300,
  });
  for (const [k, bad] of [
    ['git.mixedLineEndings', 'lf'],
    ['git.autoFetch', -1],
    ['git.graphPageSize', 10],
    ['git.diffCollapseUnchanged', 'yes'],
    ['git.diffWordWrap', 'yes'],
  ] as const)
    expect(() => st.set(k, '', bad)).toThrow();
  st.set('git.graphPageSize', '', 500);
  expect(st.get('git.graphPageSize')).toBe(500);
});

test('caches reads within TTL, coalesces concurrent reads, and invalidates on write', async () => {
  let now = 10_000;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let statusCalls = 0;
  const serve = async (h: Header, conn: AgentStream) => {
    try {
      const action = h.action ?? '';
      if (action === 'status') {
        statusCalls++;
        if (statusCalls === 1) await gate;
        await writeLine(conn.stream, { ok: true, plugin: { ahead: statusCalls, behind: 0, files: [] } });
      } else {
        await writeLine(conn.stream, { ok: true, plugin: {} });
      }
    } finally {
      conn.reader.release();
      closeStream(conn.stream);
    }
  };
  const machines = testMachines([sshSpec('x')], { dial: agentDialer({ serve }) });
  const tc = testHub({ catalog: [gitPlugin({ now: () => now })], machines, settings: { ...ON } });
  stops.push(running(tc.hub));
  await waitFor('x ready', () => machines.get('x')!.ready);

  // Two concurrent identical status reads coalesce onto one upstream call.
  const [p1, p2] = [tc.request('GET', '/api/m/x/p/git/status?repo=/r'), tc.request('GET', '/api/m/x/p/git/status?repo=/r')];
  await waitFor('one status call', () => statusCalls === 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  expect([r1.status, r2.status, statusCalls]).toEqual([200, 200, 1]);
  expect(await r1.json()).toEqual({ ahead: 1, behind: 0, files: [] });
  expect(await r2.json()).toEqual({ ahead: 1, behind: 0, files: [] });

  // Within TTL: served from cache without asking the machine.
  const r3 = await tc.request('GET', '/api/m/x/p/git/status?repo=/r');
  expect([r3.status, statusCalls, await r3.json()]).toEqual([200, 1, { ahead: 1, behind: 0, files: [] }]);

  // A write invalidates the cache immediately so the next read asks the machine.
  expect((await tc.request('POST', '/api/m/x/p/git/stage', { body: '{"repo":"/r","all":true}' })).status).toBe(200);
  const r4 = await tc.request('GET', '/api/m/x/p/git/status?repo=/r');
  expect([r4.status, statusCalls, await r4.json()]).toEqual([200, 2, { ahead: 2, behind: 0, files: [] }]);

  // Past TTL: asks the machine again.
  now += 5000;
  const r5 = await tc.request('GET', '/api/m/x/p/git/status?repo=/r');
  expect([r5.status, statusCalls]).toEqual([200, 3]);
});

test('bounds read cache memory with maxBytes so large blobs evict LRU and oversized entries are not cached', async () => {
  const now = 20_000;
  const blobCalls: string[] = [];
  const makeBlob = (ch: string, len: number) => ({ exists: true, text: ch.repeat(len), size: len });
  const serve = async (h: Header, conn: AgentStream) => {
    try {
      const p = (h.params ?? {}) as Record<string, unknown>;
      if (h.action === 'blob') {
        const path = String(p.path ?? '');
        blobCalls.push(path);
        const len = path === 'oversized' ? 2000 : 300;
        await writeLine(conn.stream, { ok: true, plugin: makeBlob(path[0] ?? 'x', len) });
      } else {
        await writeLine(conn.stream, { ok: true, plugin: {} });
      }
    } finally {
      conn.reader.release();
      closeStream(conn.stream);
    }
  };
  const oneBlobBytes = estimateCacheBytes(makeBlob('a', 300));
  const machines = testMachines([sshSpec('x')], { dial: agentDialer({ serve }) });
  // Budget fits two 300-char blobs, not three, and rejects the 2000-char blob.
  const tc = testHub({
    catalog: [gitPlugin({ now: () => now, cacheMaxBytes: oneBlobBytes * 2 + 16 })],
    machines,
    settings: { ...ON },
  });
  stops.push(running(tc.hub));
  await waitFor('x ready', () => machines.get('x')!.ready);

  const read = (path: string) => tc.request('GET', `/api/m/x/p/git/blob?repo=/r&path=${path}&source=head`);

  expect((await read('a')).status).toBe(200);
  expect((await read('b')).status).toBe(200);
  // Both 'a' and 'b' fit and hit cache; touching 'a' makes 'b' LRU.
  expect((await read('a')).status).toBe(200);
  expect(blobCalls).toEqual(['a', 'b']);

  // Reading 'c' evicts LRU ('b'), keeping 'a' and 'c'.
  expect((await read('c')).status).toBe(200);
  expect((await read('a')).status).toBe(200);
  expect(blobCalls).toEqual(['a', 'b', 'c']);
  expect((await read('b')).status).toBe(200);
  expect(blobCalls).toEqual(['a', 'b', 'c', 'b']);

  // Oversized single blob is returned cleanly without caching or evicting 'a'/'b'.
  const big = await read('oversized');
  expect(big.status).toBe(200);
  expect(((await big.json()) as { text: string }).text.length).toBe(2000);
  expect((await read('oversized')).status).toBe(200);
  expect((await read('b')).status).toBe(200);
  expect(blobCalls).toEqual(['a', 'b', 'c', 'b', 'oversized', 'oversized']);

  const index = '/api/m/x/p/git/blob?repo=/r&path=d&source=index';
  await tc.request('GET', index);
  await tc.request('GET', index);
  const verified = await tc.request('GET', index + '&verify=1');
  expect(await verified.json()).toEqual({ verifiedIndex: true, blob: makeBlob('d', 300) });
  expect(blobCalls.filter((p) => p === 'd')).toHaveLength(2);
});

test('interactive remote operations relay SSH prompts, validate host keys, enforce bounds, invalidate cache, and never log secrets', async () => {
  const fp = 'SHA256:' + 'C'.repeat(43);
  let statusCalls = 0;
  let heldStreams: AgentStream['stream'][] = [];
  const receivedCmds: Array<Record<string, unknown>> = [];

  const serve = async (h: Header, conn: AgentStream) => {
    try {
      const p = (h.params_length ? await readBody(conn.reader, h.params_length) : (h.params ?? {})) as Record<string, unknown>;
      if (h.action === 'status') {
        statusCalls++;
        await writeLine(conn.stream, { ok: true, plugin: { ahead: statusCalls, behind: 0, files: [] } });
        return;
      }
      if (h.action !== 'remoteRun') {
        await writeLine(conn.stream, { ok: true, plugin: {} });
        return;
      }
      await writeLine(conn.stream, { ok: true, plugin: { started: true } });
      if (p.remote === 'hold') {
        heldStreams.push(conn.stream);
        await writeLine(conn.stream, { t: 'prompt', id: 'p-hold', kind: 'passphrase', text: 'Enter passphrase:' });
        await conn.reader.line(16 << 10).catch(() => {});
        return;
      }
      if (p.remote === 'hostkey') {
        await writeLine(conn.stream, {
          t: 'prompt',
          id: 'hk-1',
          kind: 'hostkey',
          text: 'The authenticity of host...',
          host: 'git.example.com',
          fingerprint: fp,
        });
        const cmd = JSON.parse(await conn.reader.line(16 << 10)) as Record<string, unknown>;
        receivedCmds.push(cmd);
        await writeLine(conn.stream, { t: 'done', ok: cmd.t === 'acceptHostKey' && cmd.fingerprint === fp });
        return;
      }
      // Two-step passphrase flow (wrong then right).
      await writeLine(conn.stream, { t: 'prompt', id: 'p1', kind: 'passphrase', text: "Enter passphrase for key '/k':" });
      const cmd1 = JSON.parse(await conn.reader.line(16 << 10)) as Record<string, unknown>;
      receivedCmds.push(cmd1);
      await writeLine(conn.stream, { t: 'prompt', id: 'p2', kind: 'passphrase', text: 'Bad passphrase, try again for /k:' });
      const cmd2 = JSON.parse(await conn.reader.line(16 << 10)) as Record<string, unknown>;
      receivedCmds.push(cmd2);
      await writeLine(conn.stream, { t: 'done', ok: true, output: 'pushed' });
    } finally {
      conn.reader.releaseRaw();
      closeStream(conn.stream);
    }
  };

  const machines = testMachines([sshSpec('x')], { dial: agentDialer({ serve }) });
  const tc = testHub({ catalog: [gitPlugin({ remoteOps: { maxOps: 2 } })], machines, settings: { ...ON } });
  stops.push(running(tc.hub));
  await waitFor('x ready', () => machines.get('x')!.ready);

  // Seed read cache so we can verify invalidation on remote completion.
  expect((await tc.request('GET', '/api/m/x/p/git/status?repo=/r')).status).toBe(200);
  expect(statusCalls).toBe(1);

  // Validation: unsupported action or branchDelete without remote fails bad_params.
  expect((await tc.request('POST', '/api/m/x/p/git/remote', { body: '{"action":"commit","repo":"/r"}' })).status).toBe(400);
  expect((await tc.request('POST', '/api/m/x/p/git/remote', { body: '{"action":"branchDelete","repo":"/r","name":"feat"}' })).status).toBe(
    400,
  );

  async function start(action: string, remote: string) {
    const response = await tc.request('POST', '/api/m/x/p/git/remote', { body: JSON.stringify({ action, repo: '/r', remote }) });
    expect(response.headers.get('content-type')).toContain('application/x-ndjson');
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = '';
    const read = async () => {
      while (!text.includes('\n')) {
        const { value, done } = await reader.read();
        if (done) throw new Error('missing remote step');
        text += decoder.decode(value, { stream: true });
      }
      const i = text.indexOf('\n');
      const step = JSON.parse(text.slice(0, i)) as RemoteStep;
      text = text.slice(i + 1);
      return step;
    };
    const first = await read();
    if (!('op' in first) || !first.prompt) throw new Error('missing prompt');
    return { op: first.op, prompt: first.prompt, read };
  }
  const reply = async (body: Record<string, unknown>) => {
    const res = await tc.request('POST', '/api/m/x/p/git/remote', { body: JSON.stringify(body) });
    expect(await res.json()).toEqual({ accepted: true });
  };

  // Passphrase flow: wrong then right; secret never appears in audit log.
  const secret1 = 'SUPER-SECRET-WRONG-1';
  const secret2 = 'SUPER-SECRET-RIGHT-2';
  const s1 = await start('push', 'origin');
  expect(s1.prompt).toMatchObject({ id: 'p1', kind: 'passphrase' });

  // Answer exceeding MAX_ANSWER (4096) rejected before forwarding.
  const over = await tc.request('POST', '/api/m/x/p/git/remote', {
    body: JSON.stringify({ op: s1.op, id: 'p1', value: 'x'.repeat(4097) }),
  });
  expect([over.status, ((await over.json()) as { error: string }).error]).toEqual([400, 'bad_params']);

  await reply({ op: s1.op, id: 'p1', value: secret1 });
  expect(await s1.read()).toEqual({ op: s1.op, prompt: null });
  expect(await s1.read()).toMatchObject({ prompt: { id: 'p2' } });
  await reply({ op: s1.op, id: 'p2', value: secret2 });
  expect(await s1.read()).toEqual({ op: s1.op, prompt: null });
  const s3 = await s1.read();
  expect(s3).toEqual({ done: true, ok: true, output: 'pushed' });
  expect(receivedCmds.slice(0, 2)).toEqual([
    { t: 'answer', id: 'p1', value: secret1 },
    { t: 'answer', id: 'p2', value: secret2 },
  ]);
  expect(tc.audit.text()).not.toContain('SUPER-SECRET');
  expect(tc.audit.records().some((r) => r.event === 'git.push.done' && r.ok === true)).toBe(true);

  // Cache was invalidated by remote completion.
  expect((await tc.request('GET', '/api/m/x/p/git/status?repo=/r')).status).toBe(200);
  expect(statusCalls).toBe(2);

  // Unseen host key flow: mismatched fingerprint returns 409 host_key_mismatch; exact fingerprint succeeds & audits.
  const hk1 = await start('fetch', 'hostkey');
  expect(hk1.prompt).toMatchObject({ id: 'hk-1', kind: 'hostkey', fingerprint: fp });

  const badFingerprint = 'MISMATCHED-SECRET-FP-DO-NOT-LOG';
  const mismatch = await tc.request('POST', '/api/m/x/p/git/remote', {
    body: JSON.stringify({ op: hk1.op, id: 'hk-1', acceptHostKey: badFingerprint }),
  });
  expect([mismatch.status, ((await mismatch.json()) as { error: string }).error]).toEqual([409, 'host_key_mismatch']);
  expect(tc.audit.text()).not.toContain(badFingerprint);

  // Oversized acceptHostKey (> 128 chars) is rejected with 400 bad_params before reaching remoteOps or audit.
  const oversizedFp = 'OVERSIZED-FP-' + 'X'.repeat(130);
  const oversized = await tc.request('POST', '/api/m/x/p/git/remote', {
    body: JSON.stringify({ op: hk1.op, id: 'hk-1', acceptHostKey: oversizedFp }),
  });
  expect([oversized.status, ((await oversized.json()) as { error: string }).error]).toEqual([400, 'bad_params']);
  expect(tc.audit.text()).not.toContain('OVERSIZED-FP-');

  await reply({ op: hk1.op, id: 'hk-1', acceptHostKey: fp });
  expect(await hk1.read()).toEqual({ op: hk1.op, prompt: null });
  const hkDone = await hk1.read();
  expect(hkDone).toEqual({ done: true, ok: true });
  expect(
    tc.audit.records().some((r) => r.event === 'git.ssh.hostkey_accepted' && r.fingerprint === fp && r.host === 'git.example.com'),
  ).toBe(true);

  // Concurrency cap (maxOps = 2 -> 3rd returns 503 busy) and DELETE cancel -> 409 op_gone.
  const h1 = await start('fetch', 'hold');
  const h2 = await start('fetch', 'hold');
  const busy = await tc.request('POST', '/api/m/x/p/git/remote', {
    body: JSON.stringify({ action: 'fetch', repo: '/r', remote: 'hold' }),
  });
  expect([busy.status, ((await busy.json()) as { error: string }).error]).toEqual([503, 'busy']);

  const del = await tc.request('DELETE', `/api/m/x/p/git/remote/${h1.op}`);
  expect([del.status, await del.json()]).toEqual([200, { cancelled: true }]);
  const gone = await tc.request('POST', '/api/m/x/p/git/remote', {
    body: JSON.stringify({ op: h1.op, id: 'p-hold', value: 'late' }),
  });
  expect([gone.status, ((await gone.json()) as { error: string }).error]).toEqual([409, 'op_gone']);

  // Disabling the plugin disposes remaining ops cleanly.
  await tc.setSetting('plugins.git.enabled', false);
  await waitFor('held streams closed on deactivate', () => heldStreams.every((s) => s.destroyed));
  expect(h2.op).toBeTruthy();
});

extended(
  'an unattended SSH prompt expires on the hub and the initiating request receives the final result',
  async () => {
    const serve = async (_h: Header, conn: AgentStream) => {
      try {
        await writeLine(conn.stream, { ok: true, plugin: { started: true } });
        await writeLine(conn.stream, { t: 'prompt', id: 'pw', kind: 'password', text: 'Password:' });
        const cmd = JSON.parse(await conn.reader.line(16 << 10));
        await writeLine(conn.stream, { t: 'done', ok: cmd.t === 'decline' && cmd.id === 'pw' });
      } finally {
        conn.reader.releaseRaw();
        closeStream(conn.stream);
      }
    };
    const machines = testMachines([sshSpec('x')], { dial: agentDialer({ serve }) });
    const tc = testHub({ catalog: [gitPlugin({ remoteOps: { promptTimeoutMs: 50 } })], machines, settings: { ...ON } });
    stops.push(running(tc.hub));
    await waitFor('x ready', () => machines.get('x')!.ready);
    const response = await tc.request('POST', '/api/m/x/p/git/remote', { body: JSON.stringify({ action: 'push', repo: '/r' }) });
    const events = (await response.text())
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(events).toMatchObject([{ prompt: { id: 'pw' } }, { prompt: null }, { done: true, ok: true }]);
  },
  10_000,
);

test('GitRemoteOps.start cancelled while open() is in flight logs audit and invokes onDone exactly once with cancelled', async () => {
  const audits: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  const doneCalls: Array<{ ok: boolean; code?: string }> = [];
  const ops = new GitRemoteOps({
    open: (_m, _p, signal) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
      }),
    audit: {
      log: (_who: unknown, event: string, fields?: Record<string, unknown>) => {
        audits.push({ event, fields });
      },
    } as never,
    onDone: (_m, _repo, _action, ok, code) => {
      doneCalls.push({ ok, code });
    },
  });

  const ac = new AbortController();
  const pending = ops.start({ id: 'm1' } as never, 'push', { repo: '/r' }, null, { repo: '/r' }, ac.signal);
  ac.abort();
  await expect(pending).rejects.toThrow();

  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({ event: 'git.push.done', fields: { machine: 'm1', ok: false, code: 'cancelled' } });
  expect(doneCalls).toEqual([{ ok: false, code: 'cancelled' }]);
  expect(ops.activeCount).toBe(0);
});
