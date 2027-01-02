import { afterEach, expect, test } from 'bun:test';
import { linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Op, readBody, writeLine, type Header, type Reply } from '../../../../backend/shared/proto/agentproto/index.ts';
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
import { tempDir } from '../../../../backend/shared/testdata/tempdir.ts';
import { MAX_BODY, problem, searchPlugin, withExcludes, withoutDenied, type SearchOptions } from '../index.ts';
import { MAX_CURSOR_LINE, MAX_GLOBS, MAX_QUERY, searchProtocol } from '../../protocol.ts';

const ON = { 'plugins.search.enabled': true };
const offlineHub = () =>
  testHub({ catalog: [searchPlugin()], machines: testMachines([sshSpec('far', 'far', 'far', false)]), settings: { ...ON } });

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

const errorOf = async (res: Response) => [res.status, ((await res.json()) as { error: string }).error];

test('routes', async () => {
  const { problems, checked } = await checkGuarded(offlineHub(), { machine: 'far' });
  expect([problems, checked]).toEqual([[], ['POST /api/m/:id/p/search/search']]);
  const operator = offlineHub();
  expect(await errorOf(await operator.request('POST', '/api/m/far/p/search/search', { body: '{"dir":"~","query":"a"}' }))).toEqual([
    409,
    'offline',
  ]);
  expect(operator.audit.records().filter((r) => String(r.event).startsWith('search'))).toEqual([]);
});

test('params', async () => {
  const tc = offlineHub();
  for (const body of [
    '',
    'not json',
    '{}',
    'null',
    '{"dir":"~","query":""}',
    '{"dir":"","query":"a"}',
    '{"dir":"~","query":"a\\nb"}',
    `{"dir":"~","query":"${'x'.repeat(MAX_QUERY + 1)}"}`,
    `{"dir":"~","query":"a","include":"${'x'.repeat(MAX_GLOBS + 1)}"}`,
    '{"dir":"~","query":"a","maxResults":-1}',
    '{"dir":"~","query":"a","maxResults":5001}',
    '{"dir":"~","query":"a","cursor":{"path":"","line":0}}',
    '{"dir":"~","query":"a","cursor":{"path":"/abs","line":0}}',
    '{"dir":"~","query":"a","cursor":{"path":"a/../b","line":0}}',
    '{"dir":"~","query":"a","cursor":{"path":"a.txt","line":-1}}',
    '{"dir":"~","query":"a","regex":"yes"}',
    '{"dir":"~","query":"a","noIgnore":"yes"}',
    `{"dir":"~","query":"${'x'.repeat(MAX_BODY)}"}`,
  ]) {
    expect([body.slice(0, 50), ...(await errorOf(await tc.request('POST', '/api/m/far/p/search/search', { body })))]).toEqual([
      body.slice(0, 50),
      400,
      'bad_request',
    ]);
  }
  expect(problem({ dir: '~', query: 'a', include: '*.go', maxResults: 10 })).toBeUndefined();
  expect(problem({ dir: '~', query: 'a', cursor: { path: 'src/a.go', line: 12 } })).toBeUndefined();
  // A machine without an agent session answers offline.
  expect(await errorOf(await tc.request('POST', '/api/m/far/p/search/search', { body: '{"dir":"~","query":"a"}' }))).toEqual([
    409,
    'offline',
  ]);
});

/** A hub whose machine x answers the search with reply, after wait. */
async function withMachine(reply: (params: Record<string, unknown>) => Reply, o: SearchOptions & { wait?: Promise<void> } = {}) {
  const calls: Array<Record<string, unknown>> = [];
  const closed: Array<Promise<void>> = [];
  const serve = async (h: Header, conn: AgentStream) => {
    closed.push(new Promise((r) => conn.stream.once('close', () => r())));
    try {
      if (h.op !== Op.Plugin || h.plugin !== 'search' || h.action !== 'search')
        return void (await writeLine(conn.stream, { ok: false, error: 'unsupported' }));
      const params = (h.params_length ? await readBody(conn.reader, h.params_length) : (h.params ?? {})) as Record<string, unknown>;
      calls.push(params);
      if (o.wait) await Promise.race([o.wait, closed.at(-1)]);
      await writeLine(conn.stream, reply(params)).catch(() => {});
    } finally {
      conn.reader.release();
      closeStream(conn.stream);
    }
  };
  const machines = testMachines([sshSpec('x')], { dial: agentDialer({ serve }) });
  const tc = testHub({ catalog: [searchPlugin(o)], machines, settings: { ...ON } });
  stops.push(running(tc.hub));
  await waitFor('x ready', () => machines.get('x')!.ready);
  return { tc, calls, closed };
}

test('through the machine', async () => {
  const result = {
    engine: 'native',
    dir: '/home/u/p',
    files: [{ path: 'a.go', matches: [{ line: 1, col: 2, preview: 'xab', ranges: [[1, 2]] }] }],
    matchCount: 1,
    truncated: true,
    reason: 'max_results',
    nextCursor: { path: 'a.go', line: 1 },
  };
  const { tc, calls } = await withMachine((p) =>
    p.query === 'bad('
      ? { ok: false, code: 'bad_regex', error: 'bad_regex: missing )', detail: 'missing )' }
      : { ok: true, plugin: result },
  );
  let res = await tc.request('POST', '/api/m/x/p/search/search', {
    body: '{"dir":"~/p","query":"ab","regex":false,"caseSensitive":true,"noIgnore":false,"include":"","maxResults":0,"other":1}',
  });
  expect([res.status, res.headers.get('Cache-Control'), await res.json()]).toEqual([200, 'no-store', result]);
  res = await tc.request('POST', '/api/m/x/p/search/search', {
    body: '{"dir":"~/p","query":"ab","noIgnore":true,"cursor":{"path":"a.go","line":1}}',
  });
  expect(res.status).toBe(200);
  res = await tc.request('POST', '/api/m/x/p/search/search', { body: '{"dir":"~","query":"bad(","regex":true,"maxResults":10}' });
  // The engine's words reach the UI as the failure's detail.
  expect([res.status, await res.json()]).toEqual([400, { error: 'bad_regex', message: 'bad_regex: missing )', detail: 'missing )' }]);
  expect(calls).toEqual([
    { dir: '~/p', query: 'ab', caseSensitive: true },
    { dir: '~/p', query: 'ab', noIgnore: true, cursor: { path: 'a.go', line: 1 } },
    { dir: '~', query: 'bad(', regex: true, maxResults: 10 },
  ]);
});

test('withoutDenied skips past a denied nextCursor without leaking its line number', () => {
  const { answer, dropped } = withoutDenied(
    {
      engine: 'native',
      dir: '/home/u',
      files: [
        { path: 'ok.txt', matches: [{ line: 1, col: 1, preview: 'sk', ranges: [[0, 2]] }] },
        { path: 'proj/creds.json', matches: [{ line: 42, col: 1, preview: 'sk', ranges: [[0, 2]] }] },
      ],
      matchCount: 2,
      truncated: true,
      reason: 'max_results',
      nextCursor: { path: 'proj/creds.json', line: 42 },
    },
    (abs) => abs === '/home/u/proj/creds.json',
  );
  expect(dropped).toBe(1);
  expect(answer.files.map((f) => f.path)).toEqual(['ok.txt']);
  expect(answer.matchCount).toBe(1);
  expect(answer.nextCursor).toEqual({ path: 'proj/creds.json', line: MAX_CURSOR_LINE });
});

// A node of v0.7 or earlier sends null for a line without ranges in its
// preview: the page gets an empty list; skippedLongLines passes through.
test('ranges are a list', () => {
  const match = { line: 1, col: 1, preview: 'x', ranges: null };
  const r = searchProtocol.actions.search.result.parse({
    engine: 'native',
    dir: '/',
    files: [{ path: 'a', matches: [match] }],
    matchCount: 1,
    truncated: true,
    reason: 'long_line',
    skippedLongLines: 2,
  });
  expect(r.files[0].matches[0].ranges).toEqual([]);
  expect(r.skippedLongLines).toBe(2);
  expect(r.reason).toBe('long_line');
});

test('settings: search.respectIgnoreFiles is UI-owned and defaults to true', () => {
  const f = searchPlugin();
  const def = f.declarations().settings?.settings?.['search.respectIgnoreFiles'];
  expect(def).toBeDefined();
  expect(def?.owner).toBe('ui');
  expect(def?.scope).toBe('app');
  expect(def?.default).toBe(true);
});

// Exclude secret files and filter hard links even when the machine ignores exclusions.
test.skipIf(process.platform === 'win32')('the hub state directory', async () => {
  const home = tempDir('search-guard-');
  const state = join(home, '.hubstate');
  mkdirSync(state);
  mkdirSync(join(home, 'proj'));
  writeFileSync(join(state, 'ai-credentials.json'), '{"keys":{"x":{"apiKey":"sk-secret"}}}');
  writeFileSync(join(state, 'vault.json'), '{}');
  writeFileSync(join(home, 'proj', 'notes.txt'), 'sk-secret is not here');
  linkSync(join(state, 'ai-credentials.json'), join(home, 'proj', 'creds.json'));
  const hit = (path: string) => ({ path, matches: [{ line: 1, col: 1, preview: 'sk', ranges: [[0, 2]] }] });
  const found = ['.hubstate/ai-credentials.json', '.hubstate/vault.json', 'proj/notes.txt', 'proj/creds.json'];
  const answer = (p: Record<string, unknown>) => {
    const rel = String(p.dir).replace(/^~\/?/, '');
    const files = found.filter((f) => !rel || f.startsWith(`${rel}/`)).map((f) => hit(rel ? f.slice(rel.length + 1) : f));
    return { engine: 'native', dir: join(home, rel), files, matchCount: files.length };
  };

  const calls: Array<Record<string, unknown>> = [];
  const serve = async (h: Header, conn: AgentStream) => {
    try {
      const params = (h.params_length ? await readBody(conn.reader, h.params_length) : (h.params ?? {})) as Record<string, unknown>;
      calls.push(params);
      await writeLine(conn.stream, { ok: true, plugin: answer(params) });
    } finally {
      conn.reader.release();
      closeStream(conn.stream);
    }
  };
  const machines = testMachines([localSpec()], { dial: agentDialer({ serve, info: { ...TEST_INFO, home, data_dir: state } }) });
  const tc = testHub({ catalog: [searchPlugin()], machines, settings: { ...ON } });
  stops.push(running(tc.hub));
  await waitFor('local ready', () => machines.get('local')!.ready);
  const search = (dir: string, exclude?: string) =>
    tc.request('POST', '/api/m/local/p/search/search', { body: JSON.stringify({ dir, query: 'sk', exclude }) });

  let res = await search('~/.hubstate');
  expect(res.status).toBe(200);
  expect(calls.at(-1)?.exclude).toContain('/ai-credentials.json');
  expect(((await res.json()) as { files: Array<{ path: string }> }).files.map((f) => f.path)).toEqual(['vault.json']);

  res = await search('~', '*.log');
  const r = (await res.json()) as { files: Array<{ path: string }>; matchCount: number };
  const excludes = String(calls.at(-1)?.exclude).split(',');
  expect(excludes.at(-1)).toBe('*.log');
  expect(excludes).toContain('/.hubstate/hub-identity.json');
  expect(excludes).not.toContain('/.hubstate');
  expect([r.files.map((f) => f.path), r.matchCount]).toEqual([['.hubstate/vault.json', 'proj/notes.txt'], 2]);
  // What the filter left out is audited: the hard link, and an
  // administrator's secret file the fake answered from the state directory.
  expect(tc.audit.records().filter((x) => x.event === 'denied.hub_file' && x.files)).toHaveLength(2);

  // Patterns of the caller's that leave no room for the hub's: refused,
  // never sent without them.
  const asked = calls.length;
  res = await search('~', 'x'.repeat(MAX_GLOBS));
  expect([res.status, calls.length]).toEqual([400, asked]);
});

// A state directory whose path a glob names (a space, letters of any
// script) is excluded; one it cannot name plainly (a comma, glob syntax)
// makes a search above it refused, never left to the filter.
test.skipIf(process.platform === 'win32')('a state directory of any name', async () => {
  for (const [name, named] of [
    ['hub state 状态', true],
    ['hub,state', false],
    ['hub[state]', false],
  ] as const) {
    const home = tempDir('search-guard-name-');
    const state = join(home, name);
    mkdirSync(state);
    const calls: Array<Record<string, unknown>> = [];
    const serve = async (h: Header, conn: AgentStream) => {
      try {
        const params = (h.params_length ? await readBody(conn.reader, h.params_length) : (h.params ?? {})) as Record<string, unknown>;
        calls.push(params);
        await writeLine(conn.stream, { ok: true, plugin: { engine: 'native', dir: home, files: [], matchCount: 0 } });
      } finally {
        conn.reader.release();
        closeStream(conn.stream);
      }
    };
    const machines = testMachines([localSpec()], { dial: agentDialer({ serve, info: { ...TEST_INFO, home, data_dir: state } }) });
    const tc = testHub({ catalog: [searchPlugin()], machines, settings: { ...ON } });
    stops.push(running(tc.hub));
    await waitFor('local ready', () => machines.get('local')!.ready);
    const res = await tc.request('POST', '/api/m/local/p/search/search', { body: JSON.stringify({ dir: '~', query: 'sk' }) });
    if (named) {
      expect(res.status).toBe(200);
      expect(String(calls[0]?.exclude).split(',')).toContain(`/${name}/hub-identity.json`);
    } else {
      expect([name, res.status, calls.length]).toEqual([name, 403, 0]);
    }
  }
});

test('excludes the hub adds come first, and are never left out', () => {
  expect(withExcludes('*.log', [])).toBe('*.log');
  expect(withExcludes(undefined, [])).toBeUndefined();
  expect(withExcludes(undefined, ['/.s'])).toBe('/.s');
  expect(withExcludes('*.log,tmp', ['/.s', '/.t'])).toBe('/.s,/.t,*.log,tmp');
  expect(() => withExcludes('x'.repeat(MAX_GLOBS), ['/.s'])).toThrow('too long');
});

// A search the machine does not answer in time is a 504; the machine's
// stream ends with it.
test('timeout', async () => {
  const { tc, closed } = await withMachine(() => ({ ok: true, plugin: {} }), { timeoutMs: 25, wait: new Promise(() => {}) });
  const res = await tc.request('POST', '/api/m/x/p/search/search', { body: '{"dir":"~","query":"a"}' });
  expect([res.status, await res.json()]).toEqual([504, { error: 'timeout', message: 'the machine did not answer in time' }]);
  await closed[0];
});

for (const change of ['disable', 'unrelated'] as const) {
  test('live search rechecks its original scope on ' + change, async () => {
    const gate = Promise.withResolvers<void>();
    const { tc, calls, closed } = await withMachine(
      () => ({ ok: true, plugin: { dir: '/project', engine: 'native', files: [], matchCount: 0 } }),
      { wait: gate.promise },
    );
    const result = tc.request('POST', '/api/m/x/p/search/search', { body: JSON.stringify({ dir: '/project', query: 'abc' }) });
    await waitFor('search request', () => calls.length === 1);
    if (change === 'disable') {
      await tc.setSetting('plugins.search.enabled', false);
      await tc.setSetting('plugins.search.enabled', true);
    } else await tc.setSetting('search.respectIgnoreFiles', false);
    gate.resolve();
    const reply = await result;
    if (change === 'disable') expect(await errorOf(reply)).toEqual([403, 'forbidden']);
    else expect(reply.status).toBe(200);
    await closed[0];
  });
}
