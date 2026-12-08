// Project Search's route: a read, refused to a viewer (search is no
// operation of a viewer); its parameters, checked before the machine is
// asked; what reaches a machine (a fake of
// the node's plugin op) and passes back; its time limit.
import { afterEach, expect, test } from 'bun:test';
import { linkSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Op, readBody, writeLine, type Header, type Reply } from '#shared/proto/agentproto/index.ts';
import type { Level } from '#kernel/access/index.ts';
import { closeStream, type AgentStream } from '#kernel/machines/transport/session.ts';
import { agentDialer, checkGuarded, localSpec, running, sshSpec, TEST_INFO, testHub, testMachines, waitFor } from '#kernel/testing.ts';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { MAX_BODY, problem, searchFeature, withExcludes, type SearchOptions } from './hub.ts';
import { MAX_GLOBS, MAX_QUERY, searchProtocol } from './protocol.ts';

const ON = { 'plugins.search.enabled': true };
const offlineHub = (level: Level = 'admin') =>
  testHub({ features: [searchFeature()], machines: testMachines([sshSpec('far', 'far', 'far', false)]), level, settings: { ...ON } });

const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const s of stops.splice(0)) await s();
});

const errorOf = async (res: Response) => [res.status, ((await res.json()) as { error: string }).error];

// One route, a machine's, that only reads, refused to a viewer: search is
// no operation of a viewer.
test('routes', async () => {
  const { problems, checked } = await checkGuarded(offlineHub(), offlineHub('view'), { machine: 'far' });
  expect([problems, checked]).toEqual([[], ['POST /api/m/:id/p/search/search']]);
  const viewer = offlineHub('view');
  expect(await errorOf(await viewer.request('POST', '/api/m/far/p/search/search', { body: '{"dir":"~","query":"a"}' }))).toEqual([
    403,
    'forbidden',
  ]);
  expect(viewer.audit.records().map((r) => r.event)).toEqual(['denied.access']);
  // One who operates searches: the machine is offline here.
  const operator = offlineHub('operate');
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
  const tc = testHub({ features: [searchFeature(o)], machines, settings: { ...ON } });
  stops.push(running(tc.hub));
  await waitFor('x ready', () => machines.get('x')!.ready);
  return { tc, calls, closed };
}

test('through the machine', async () => {
  const result = {
    engine: 'rg',
    dir: '/home/u/p',
    files: [{ path: 'a.go', matches: [{ line: 1, col: 2, preview: 'xab', ranges: [[1, 2]] }] }],
    matchCount: 1,
    truncated: true,
    reason: 'max_results',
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
    body: '{"dir":"~/p","query":"ab","noIgnore":true}',
  });
  expect(res.status).toBe(200);
  res = await tc.request('POST', '/api/m/x/p/search/search', { body: '{"dir":"~","query":"bad(","regex":true,"maxResults":10}' });
  // The engine's words reach the UI as the failure's detail.
  expect([res.status, await res.json()]).toEqual([400, { error: 'bad_regex', message: 'bad_regex: missing )', detail: 'missing )' }]);
  expect(calls).toEqual([
    { dir: '~/p', query: 'ab', caseSensitive: true },
    { dir: '~/p', query: 'ab', noIgnore: true },
    { dir: '~', query: 'bad(', regex: true, maxResults: 10 },
  ]);
});

// A node of v0.7 or earlier sends null for a line without ranges in its
// preview: the page gets an empty list; skippedLongLines passes through.
test('ranges are a list', () => {
  const match = { line: 1, col: 1, preview: 'x', ranges: null };
  const r = searchProtocol.actions.search.result.parse({
    engine: 'rg',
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
  const f = searchFeature();
  const def = f.settings?.settings?.['search.respectIgnoreFiles'];
  expect(def).toBeDefined();
  expect(def?.owner).toBe('ui');
  expect(def?.scope).toBe('app');
  expect(def?.default).toBe(true);
});

// On the hub's own machine a search stays out of the hub's state
// directory: a directory there is refused below admin; a search above it
// excludes it (an administrator's, its secret files only); and the answer
// is filtered again, also of a hard link to a secret file elsewhere, even
// when the machine ignored the excludes (as the fake here does). A viewer
// may not search at all.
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
    return { engine: 'rg', dir: join(home, rel), files, matchCount: files.length };
  };

  for (const level of ['view', 'operate', 'admin'] as const) {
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
    const tc = testHub({ features: [searchFeature()], machines, level, settings: { ...ON } });
    stops.push(running(tc.hub));
    await waitFor('local ready', () => machines.get('local')!.ready);
    const search = (dir: string, exclude?: string) =>
      tc.request('POST', '/api/m/local/p/search/search', { body: JSON.stringify({ dir, query: 'sk', exclude }) });

    if (level === 'view') {
      for (const dir of ['~/.hubstate', '~', '~/proj']) expect([dir, (await search(dir)).status]).toEqual([dir, 403]);
      expect(calls).toEqual([]);
      expect(tc.audit.records().map((r) => r.event)).toEqual(['denied.access', 'denied.access', 'denied.access']);
      continue;
    }

    let res = await search('~/.hubstate');
    if (level === 'admin') {
      expect(res.status).toBe(200);
      expect(calls.at(-1)?.exclude).toContain('/ai-credentials.json');
      expect(((await res.json()) as { files: Array<{ path: string }> }).files.map((f) => f.path)).toEqual(['vault.json']);
    } else {
      expect([level, res.status]).toEqual([level, 403]);
      expect(tc.audit.records().filter((r) => r.event === 'denied.hub_file')).toHaveLength(1);
    }

    res = await search('~', '*.log');
    const r = (await res.json()) as { files: Array<{ path: string }>; matchCount: number };
    const excludes = String(calls.at(-1)?.exclude).split(',');
    expect(excludes.at(-1)).toBe('*.log');
    if (level === 'admin') {
      expect(excludes).toContain('/.hubstate/hub-identity.json');
      expect(excludes).not.toContain('/.hubstate');
      expect([r.files.map((f) => f.path), r.matchCount]).toEqual([['.hubstate/vault.json', 'proj/notes.txt'], 2]);
    } else {
      expect(excludes).toContain('/.hubstate');
      expect([level, r.files.map((f) => f.path), r.matchCount]).toEqual([level, ['proj/notes.txt'], 1]);
    }
    // What the filter left out is audited: the hard link, and an
    // administrator's secret file the fake answered from the state directory.
    expect(tc.audit.records().filter((x) => x.event === 'denied.hub_file' && x.files)).toHaveLength(level === 'admin' ? 2 : 1);

    // Patterns of the caller's that leave no room for the hub's: refused,
    // never sent without them.
    const asked = calls.length;
    res = await search('~', 'x'.repeat(MAX_GLOBS));
    expect([level, res.status, calls.length]).toEqual([level, 400, asked]);
  }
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
        await writeLine(conn.stream, { ok: true, plugin: { engine: 'rg', dir: home, files: [], matchCount: 0 } });
      } finally {
        conn.reader.release();
        closeStream(conn.stream);
      }
    };
    const machines = testMachines([localSpec()], { dial: agentDialer({ serve, info: { ...TEST_INFO, home, data_dir: state } }) });
    const tc = testHub({ features: [searchFeature()], machines, level: 'operate', settings: { ...ON } });
    stops.push(running(tc.hub));
    await waitFor('local ready', () => machines.get('local')!.ready);
    const res = await tc.request('POST', '/api/m/local/p/search/search', { body: JSON.stringify({ dir: '~', query: 'sk' }) });
    if (named) {
      expect(res.status).toBe(200);
      expect(String(calls[0]?.exclude).split(',')).toContain(`/${name}`);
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
  const { tc, closed } = await withMachine(() => ({ ok: true, plugin: {} }), { timeoutMs: 100, wait: new Promise(() => {}) });
  const res = await tc.request('POST', '/api/m/x/p/search/search', { body: '{"dir":"~","query":"a"}' });
  expect([res.status, await res.json()]).toEqual([504, { error: 'timeout', message: 'the machine did not answer in time' }]);
  await closed[0];
});
