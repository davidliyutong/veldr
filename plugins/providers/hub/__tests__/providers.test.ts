import { mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { catalogModules } from '../../../../backend/kernel/config/registry.ts';
import { defineModule, Settings } from '../../../../backend/kernel/config/settings/index.ts';
import { defineHubPlugin, declareValues } from '../../../../backend/plugin-api/plugin.ts';
import { registry as registryToken, purposes } from '../contract.ts';
import { createHub } from '../../../../backend/kernel/hub.ts';
import { Guard } from '../../../../backend/kernel/http/guard.ts';
import {
  localSpec,
  memoryAudit,
  running,
  TEST_HOST,
  TEST_ORIGIN,
  testHub,
  testMachines,
  testPeer,
  waitFor,
} from '../../../../backend/kernel/testing.ts';
import { openShared } from '../../../../backend/shared/store/index.ts';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { listModels, MAX_MODELS_ANSWER } from '../clients.ts';
import { MAX_EXTERNAL_TEXT, sanitize } from '../../../../backend/shared/lib/redact.ts';
import { ProviderFail } from '../contract.ts';
import { parseErrorBody, upstreamFail } from '../errors.ts';
import { parseEntries } from '../files.ts';
import { hooks as userfileHooks } from '../../../../backend/shared/host/userfile.ts';
import { providersPlugin } from '../index.ts';
import { MemoryModelCache, ModelCacheStore, type ModelCache } from '../modelcache.ts';
import { checkPurpose, parsePurpose, purposeSettings } from '../../shared/purpose.ts';
import { Registry } from '../registry.ts';
import { providerEditPath, type ProviderView } from '../../shared/contract.ts';
import type { FetchLike, PurposeDecl } from '../../shared/types.ts';
import { checkBaseUrl, privateHost } from '../url.ts';

const PURPOSES: PurposeDecl[] = [
  { id: 'demo.text', plugin: 'demo', needs: 'text', order: 1 },
  { id: 'demo.fim', plugin: 'demo', needs: 'fim', order: 2 },
  { id: 'chat.claude', plugin: 'demo', needs: 'chat:claude', order: 3, allowDefault: true, allowLast: true, default: 'claude/' },
];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'providers-'));
  dirs.push(d);
  return d;
}

interface Sent {
  url: string;
  init?: RequestInit;
}

function fakeFetch(answer: (url: string, init?: RequestInit) => Response): FetchLike & { sent: Sent[] } {
  const sent: Sent[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    sent.push({ url, init });
    return answer(url, init);
  }) as FetchLike & { sent: Sent[] };
  f.sent = sent;
  return f;
}

async function makeHub(o: { dir?: string; fetch?: FetchLike } = {}) {
  const feature = providersPlugin({ fetch: o.fetch, cache: new MemoryModelCache(), pollMs: 20 });
  const demo = defineHubPlugin(
    { id: 'demo', order: 0, hub: { toggle: false, requires: ['providers'] } },
    {
      id: 'demo',
      toggle: false,
      routes: [],
      settings: defineModule({ settings: purposeSettings(PURPOSES) }),
      catalog: [declareValues(purposes, PURPOSES)],
    },
    () => {},
  );
  const catalog = catalogModules([feature, demo]);
  const settings = new Settings(o.dir ? join(o.dir, 'settings.json') : '', { catalog });
  const audit = memoryAudit();
  const hub = createHub({
    guard: new Guard(),
    audit: audit.audit,
    logger: discard,
    machines: testMachines([localSpec()]),
    settings,
    catalog: [feature, demo],
  });
  const stop = running(hub);
  const request = (method: string, path: string, body?: unknown) => {
    const headers = new Headers({ Host: TEST_HOST, Origin: TEST_ORIGIN });
    if (body !== undefined) headers.set('Content-Type', 'application/json');
    return hub.fetch(
      new Request(`${TEST_ORIGIN}/api/p/providers${path === '/' ? '' : path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      testPeer(),
    );
  };
  await hub.ready;
  return { hub, demo, settings, audit, registry: hub.plugins.optional(registryToken).current() as Registry, stop, request };
}

describe('base URLs', () => {
  test('https anywhere, http only to private hosts, no credentials or query', () => {
    expect(checkBaseUrl('https://api.example.com/v1/')).toEqual({ ok: true, url: 'https://api.example.com/v1' });
    expect(checkBaseUrl('http://localhost:11434/v1')).toEqual({ ok: true, url: 'http://localhost:11434/v1' });
    expect(checkBaseUrl('http://192.168.1.9:1234/v1').ok).toBe(true);
    expect(checkBaseUrl('http://[::1]:8080').ok).toBe(true);
    expect(checkBaseUrl('http://api.example.com/v1').ok).toBe(false);
    expect(checkBaseUrl('http://8.8.8.8/v1').ok).toBe(false);
    expect(checkBaseUrl('https://user:pw@api.example.com').ok).toBe(false);
    expect(checkBaseUrl('https://api.example.com/v1?key=x').ok).toBe(false);
    expect(checkBaseUrl('file:///etc/passwd').ok).toBe(false);
    expect(privateHost('172.20.0.1')).toBe(true);
    expect(privateHost('172.32.0.1')).toBe(false);
    expect(privateHost('100.64.0.1')).toBe(true);
    expect(privateHost('100.127.255.254')).toBe(true);
    expect(privateHost('100.128.0.1')).toBe(false);
    expect(privateHost('0.0.0.0')).toBe(true);
    expect(privateHost('[::ffff:7f00:1]')).toBe(true);
    expect(privateHost('::ffff:7f00:1')).toBe(true);
    expect(privateHost('[::ffff:6440:1]')).toBe(true);
    expect(privateHost('[::ffff:0:0]')).toBe(true);
    expect(privateHost('[::ffff:808:808]')).toBe(false);
    expect(privateHost('::')).toBe(true);
    expect(privateHost('fd00::1')).toBe(true);
    expect(privateHost('printer.local')).toBe(true);
    expect(privateHost('printer.local.')).toBe(true);
    expect(privateHost('localhost.')).toBe(true);
    expect(checkBaseUrl('http://100.64.0.5:11434/v1').ok).toBe(true);
    expect(checkBaseUrl('http://0.0.0.0:11434/v1').ok).toBe(true);
    expect(checkBaseUrl('http://[::ffff:127.0.0.1]:11434/v1').ok).toBe(true);
    expect(checkBaseUrl('http://[::ffff:8.8.8.8]:11434/v1').ok).toBe(false);
    // Non-private special-use ranges (Teredo, documentation, benchmarking, multicast, discard) and empty-label hosts must NOT allow cleartext http://
    for (const badHttp of [
      'http://[2001:0000::1]:11434/v1',
      'http://[2001:db8::1]:11434/v1',
      'http://[3fff::1]:11434/v1',
      'http://[2001:2::1]:11434/v1',
      'http://[100::1]:11434/v1',
      'http://[ff02::1]:11434/v1',
      'http://[2002:7f00:1::1]:11434/v1',
      'http://192.0.2.1:11434/v1',
      'http://198.18.0.1:11434/v1',
      'http://198.51.100.1:11434/v1',
      'http://203.0.113.1:11434/v1',
      'http://224.0.0.1:11434/v1',
      'http://[::ffff:192.0.2.1]:11434/v1',
      'http://.local:11434/v1',
      'http://.localhost:11434/v1',
    ]) {
      expect(checkBaseUrl(badHttp).ok).toBe(false);
    }
    expect(privateHost('.local')).toBe(false);
    expect(privateHost('.localhost')).toBe(false);
    expect(privateHost('.foo.local')).toBe(false);
    expect(checkBaseUrl('https://api.example.com/v1?').ok).toBe(false);
    expect(checkBaseUrl('https://api.example.com/v1#').ok).toBe(false);
  });
});

describe('errors', () => {
  test('sanitize drops keys, bearer tokens and control characters', () => {
    const s = sanitize('Incorrect API key provided: sk-abcdefghijklmnop\u0007 Bearer xyz.abc key=SECRET', { key: 'SECRET' });
    expect(s).not.toContain('sk-abcdefghijklmnop');
    expect(s).not.toContain('xyz.abc');
    expect(s).not.toContain('SECRET');
    expect(s).not.toMatch(/[\u0000-\u001f]/);
    expect(sanitize('x'.repeat(1000)).length).toBeLessThanOrEqual(MAX_EXTERNAL_TEXT);
  });

  test('model transport, body failures and invalid JSON cannot echo the configured key', async () => {
    const key = 'opaque-model-credential';
    const entry = {
      id: 'private',
      type: 'openai' as const,
      name: 'Private',
      enabled: true,
      baseUrl: 'http://127.0.0.1:8080/v1',
      visibleModels: [],
      manualModels: [],
    };
    for (const [where, code] of [
      ['transport', 'upstream_unreachable'],
      ['stream', 'invalid_response'],
      ['json', 'invalid_response'],
    ] as const) {
      const fetch = fakeFetch(() => {
        if (where === 'transport') throw new Error('unavailable ' + key);
        if (where === 'stream')
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.error(new Error(key));
              },
            }),
          );
        return new Response('x'.repeat(111) + key);
      });
      const result = await listModels({ entry, key, fetch }, new AbortController().signal).catch((error: unknown) => error);
      if (!(result instanceof ProviderFail)) throw new Error('missing provider failure');
      expect(result.code).toBe(code);
      expect(JSON.stringify(result.body())).not.toContain('opaque-');
      expect(fetch.sent.map((r) => r.url)).toEqual([entry.baseUrl + '/models']);
    }
  });

  test('parses OpenAI and Anthropic error bodies', () => {
    expect(parseErrorBody('{"error":{"message":"bad model","type":"invalid_request_error"}}')).toEqual({
      message: 'bad model',
      code: 'invalid_request_error',
    });
    expect(parseErrorBody('upstream down')).toEqual({ message: 'upstream down' });
  });

  test('maps statuses to codes with the endpoint message', async () => {
    const res = (status: number, body: string) => new Response(body, { status });
    const auth = await upstreamFail(res(401, '{"error":{"message":"Incorrect API key sk-1234567890abcdef"}}'), {
      provider: 'work',
      model: 'm',
    });
    expect(auth.code).toBe('auth_failed');
    expect(auth.provider).toMatchObject({ id: 'work', model: 'm', status: 401 });
    expect(auth.detail).toBe('Incorrect API key [key]');
    expect(auth.body()).toMatchObject({ error: 'auth_failed', detail: 'Incorrect API key [key]', provider: { id: 'work', status: 401 } });
    expect((await upstreamFail(res(429, '{}'), { provider: 'p' })).code).toBe('rate_limited');
    expect((await upstreamFail(res(429, '{"error":{"code":"insufficient_quota"}}'), { provider: 'p' })).code).toBe('quota_exceeded');
    expect((await upstreamFail(res(404, '{"error":{"message":"no such model"}}'), { provider: 'p' })).code).toBe('upstream_rejected');
    expect((await upstreamFail(res(503, 'busy'), { provider: 'p' })).code).toBe('upstream_error');
    expect(new ProviderFail('auth_failed', 502, { id: 'p' }).body()).toEqual({
      error: 'auth_failed',
      message: 'auth_failed',
      provider: { id: 'p' },
    });
  });

  test('an incomplete or malformed error body cannot override the HTTP status or supply diagnostic text', async () => {
    const quota = '{"error":{"code":"insufficient_quota","message":"untrusted"}}';
    const partial = (end: 'oversize' | 'interrupted') => {
      let first = true;
      return new ReadableStream<Uint8Array>(
        {
          pull(c) {
            if (first) {
              first = false;
              c.enqueue(Buffer.from(quota.padEnd(16 << 10)));
            } else if (end === 'interrupted') c.error(new Error('untrusted'));
            else {
              c.enqueue(Buffer.from('x'));
              c.close();
            }
          },
        },
        { highWaterMark: 0 },
      );
    };
    const malformed = Buffer.from(quota);
    malformed[quota.indexOf('untrusted')] = 0xff;
    for (const body of [partial('oversize'), partial('interrupted'), malformed]) {
      const failure = await upstreamFail(new Response(body, { status: 429 }), { provider: 'p' });
      expect(failure.code).toBe('rate_limited');
      expect(failure.provider).toEqual({ id: 'p', status: 429 });
      expect(failure.detail).toBeUndefined();
    }
    const ctl = new AbortController();
    const pending = upstreamFail(new Response(new ReadableStream(), { status: 429 }), { provider: 'p', signal: ctl.signal });
    ctl.abort();
    await expect(pending).rejects.toBe(ctl.signal.reason);
  });
});

describe('purposes', () => {
  test('values are <provider>/<model>, split at the first slash', () => {
    expect(parsePurpose('router/openai/gpt-5')).toEqual({ provider: 'router', model: 'openai/gpt-5' });
    expect(parsePurpose('')).toBeUndefined();
    expect(checkPurpose({}, 'work/gpt-5-mini')).toBeUndefined();
    expect(checkPurpose({}, 'work/')).toBeDefined();
    expect(checkPurpose({ allowDefault: true }, 'claude/')).toBeUndefined();
    expect(checkPurpose({}, 'claude/@last')).toBeDefined();
    expect(checkPurpose({ allowLast: true }, 'claude/@last')).toBeUndefined();
    expect(checkPurpose({}, 'Bad Id/x')).toBeDefined();
  });
});

describe('files', () => {
  test('drops invalid entries and names them', () => {
    const p = parseEntries(
      JSON.stringify({
        version: 1,
        providers: [
          { id: 'work', type: 'openai', name: 'Work', baseUrl: 'https://api.openai.com/v1/' },
          { id: 'bad', type: 'openai-compatible', name: 'x', baseUrl: 'http://example.com' },
          { id: 'codex', type: 'agent', kind: 'claude' },
          { id: 'work', type: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' },
        ],
      }),
    );
    expect(p.entries.map((e) => e.id)).toEqual(['work']);
    expect(p.entries[0]).toMatchObject({ baseUrl: 'https://api.openai.com/v1', enabled: true, visibleModels: [] });
    expect(p.problems.length).toBe(3);
  });

  test('legacy model lists have no verified source and older readers cannot see newly scoped rows', () => {
    const path = join(tempDir(), 'models.db');
    const db = openShared(path);
    try {
      db.migrate('providers', [
        'CREATE TABLE ai_provider_models(provider TEXT PRIMARY KEY,models TEXT NOT NULL,fetched_at INTEGER NOT NULL)',
      ]);
      db.run('INSERT INTO ai_provider_models VALUES (?,?,?)', 'work', '[{"id":"old"}]', 1);
      const store = new ModelCacheStore(path, discard);
      expect(store.get('work', 'new')).toBeUndefined();
      store.put('work', [{ id: 'private' }], 2, 'new');
      expect(store.get('work', 'new')?.models).toEqual([{ id: 'private' }]);
      expect(store.get('work', 'other')).toBeUndefined();
      expect(db.get("SELECT models FROM ai_provider_models WHERE provider='work'")).toBeFalsy();
      store.put('work', [{ id: 'replacement' }], 3, 'other');
      expect(db.get<{ n: number }>('SELECT count(*) n FROM ai_provider_models')?.n).toBe(1);
      store.delete('work');
      expect(store.get('work', 'other')).toBeUndefined();
    } finally {
      db.close();
    }
  });

  test('persisted API models follow the source through restart, same-hint key rotation, manual edits and endpoint changes', async () => {
    const dir = tempDir();
    const path = join(dir, 'state.db');
    const credentialsFile = join(dir, 'ai-credentials.json');
    const open = () => {
      const store = new ModelCacheStore(path, discard);
      const cache: ModelCache = {
        get: async (...args) => store.get(...args),
        put: async (...args) => store.put(...args),
        delete: async (id) => store.delete(id),
      };
      return new Registry({
        providersFile: join(dir, 'ai-providers.json'),
        credentialsFile,
        cache,
        logger: discard,
        purposes: PURPOSES,
        fetch: async () => Response.json({ data: [{ id: 'private-model' }] }),
      });
    };
    let reg = open();
    const e = reg.create({ type: 'openai', name: 'Work', apiKey: 'abc-first-1234' });
    const read = async (refresh = false) => (await reg.models(reg.get(e.id)!, { refresh })).models.map((x) => x.id);
    expect(await read(true)).toEqual(['private-model']);
    reg = open();
    expect(await read()).toEqual(['private-model']);
    const before = reg.view(reg.get(e.id)!);
    const rev = reg.rev;
    reg.setKey(e.id, 'abc-other-1234');
    expect(await read()).toEqual([]);
    expect(reg.rev).toBeGreaterThan(rev);
    expect(reg.view(reg.get(e.id)!).modelRevision).not.toBe(before.modelRevision);
    expect(await read(true)).toEqual(['private-model']);
    const file = readFileSync(credentialsFile, 'utf8');
    writeFileSync(credentialsFile, file.replace('abc-other-1234', 'abc-manual-1234'));
    reg = open();
    expect(await read()).toEqual([]);
    expect(await read(true)).toEqual(['private-model']);
    reg.update(e.id, { baseUrl: 'https://example.test/v2' });
    expect(await read()).toEqual([]);
    expect(readFileSync(path).includes('abc-')).toBe(false);
  });

  test('the cached CLI list follows refresh order and the exact registry entry', async () => {
    const dir = tempDir();
    const reg = new Registry({
      providersFile: join(dir, 'providers.json'),
      credentialsFile: join(dir, 'credentials.json'),
      cache: new MemoryModelCache(),
      logger: discard,
      purposes: PURPOSES,
    });
    const replies: Array<(models: { id: string }[]) => void> = [];
    const signals: AbortSignal[] = [];
    reg.extend('agent', {
      models: (_, x) => {
        if (!x.refresh) return x.cache.get();
        if (x.machine) return Promise.resolve({ models: [{ id: 'machine' }] });
        return x.cache.refresh(
          () =>
            new Promise((resolve) => {
              signals.push(x.signal);
              replies.push(resolve);
            }),
        );
      },
    });
    const entry = reg.get('codex')!;
    const first = reg.models(entry, { refresh: true }).catch((error: unknown) => error);
    expect((await reg.models(entry, { machine: 'other', refresh: true })).models).toEqual([{ id: 'machine' }]);
    expect(signals[0]!.aborted).toBe(false);
    const latest = reg.models(entry, { refresh: true });
    expect(signals[0]!.aborted).toBe(true);
    expect(await first).toMatchObject({ status: 409, code: 'model_unavailable' });
    replies[1]!([{ id: 'latest' }]);
    await latest;
    replies[0]!([{ id: 'late' }]);
    expect((await reg.models(entry)).models).toEqual([{ id: 'latest' }]);
    const removed = reg.models(entry, { refresh: true }).catch((error: unknown) => error);
    reg.remove(entry.id);
    const replacement = reg.create({ type: 'agent', kind: 'codex' });
    replies[2]!([{ id: 'removed' }]);
    expect(signals[2]!.aborted).toBe(true);
    expect(await removed).toMatchObject({ status: 409, code: 'model_unavailable' });
    expect((await reg.models(replacement)).models).toEqual([]);
  });

  test('superseded upstream reads cannot write back after refresh, removal or replacement', async () => {
    const dir = tempDir();
    let release!: (res: Response) => void;
    const signals: AbortSignal[] = [];
    const reg = new Registry({
      providersFile: join(dir, 'ai-providers.json'),
      credentialsFile: join(dir, 'ai-credentials.json'),
      cache: new MemoryModelCache(),
      logger: discard,
      purposes: PURPOSES,
      fetch: (_, init) =>
        new Promise<Response>((r) => {
          signals.push(init!.signal!);
          release = r;
        }),
    });
    const create = () => reg.create({ type: 'openai', name: 'work', apiKey: 'abc-fake-1234' });
    const e = create();
    const slow = reg.models(e, { refresh: true }).catch((error: unknown) => error);
    const stale = release;
    const fresh = reg.models(e, { refresh: true });
    release(Response.json({ data: [{ id: 'fresh' }] }));
    await fresh;
    stale(Response.json({ data: [{ id: 'stale' }] }));
    expect(signals[0]!.aborted).toBe(true);
    expect(await slow).toMatchObject({ status: 409, code: 'model_unavailable' });
    expect((await reg.models(e)).models.map((x) => x.id)).toEqual(['fresh']);
    const probe = reg.test(e.id, new AbortController().signal).catch((error: unknown) => error);
    reg.remove(e.id);
    const replacement = create();
    expect(e.id).toBe(replacement.id);
    release(Response.json({ data: [{ id: 'stale' }] }));
    expect(signals[2]!.aborted).toBe(true);
    expect(await probe).toMatchObject({ status: 409, code: 'model_unavailable' });
    expect((await reg.models(replacement)).models).toEqual([]);
    const changed = reg.models(replacement, { refresh: true }).catch((error: unknown) => error);
    reg.setKey(e.id, 'rotated-fixture');
    expect(signals[3]!.aborted).toBe(true);
    expect(await changed).toMatchObject({ status: 409, code: 'model_unavailable' });
    const closing = reg.models(replacement, { refresh: true }).catch((error: unknown) => error);
    await reg.close();
    expect(signals[4]!.aborted).toBe(true);
    expect(await closing).toMatchObject({ status: 409, code: 'model_unavailable' });
    await expect(reg.models(replacement, { refresh: true })).rejects.toMatchObject({ status: 409 });
    expect(signals).toHaveLength(5);
  });

  function savedProvider() {
    const dir = tempDir();
    const providersFile = join(dir, 'ai-providers.json');
    const credentialsFile = join(dir, 'ai-credentials.json');
    const reg = new Registry({ providersFile, credentialsFile, cache: new MemoryModelCache(), logger: discard, purposes: PURPOSES });
    const { id } = reg.create({ type: 'openai', name: 'Work', apiKey: 'sk-test-0123456789abcdef' });
    return { reg, id, providersFile, credentialsFile };
  }

  test('keys live apart, 0600, never in the providers file', () => {
    const { reg, id, providersFile, credentialsFile } = savedProvider();
    expect(readFileSync(providersFile, 'utf8')).not.toContain('sk-test');
    const credentials = readFileSync(credentialsFile, 'utf8');
    expect(credentials).toContain('sk-test-0123456789abcdef');
    expect(credentials).toContain('https://api.openai.com/v1');
    for (const path of [providersFile, credentialsFile]) {
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
    }
    expect(reg.credentials.hint(id, 'https://api.openai.com/v1')).toBe('sk-…cdef');
  });

  test('incomplete reads cannot overwrite either file or remove a provider before its key can be read', () => {
    const { reg, id, providersFile, credentialsFile } = savedProvider();
    const providers = readFileSync(providersFile, 'utf8');
    const credentials = readFileSync(credentialsFile, 'utf8');
    for (const broken of ['{', '{"keys":[]}', '{"keys":{"other":null}}']) {
      writeFileSync(credentialsFile, broken);
      reg.reload();
      expect(reg.status(reg.get(id)!)).toMatchObject({ reason: 'auth_required' });
      expect(() => reg.setKey(id, 'replacement')).toThrow('provider changed');
      expect(() => reg.remove(id)).toThrow('provider changed');
      expect(readFileSync(credentialsFile, 'utf8')).toBe(broken);
      expect(readFileSync(providersFile, 'utf8')).toBe(providers);
    }
    writeFileSync(credentialsFile, credentials);
    for (const broken of ['{', '{"providers":[{}]}']) {
      writeFileSync(providersFile, broken);
      reg.reload();
      expect(() => reg.create({ type: 'openai' })).toThrow('provider changed');
      expect(readFileSync(providersFile, 'utf8')).toBe(broken);
    }
    writeFileSync(providersFile, providers);
    reg.reload();
    expect(reg.status(reg.get(id)!)).toEqual({ available: true });
  });

  test('a same-size replacement during staging wins even with a preserved timestamp', () => {
    const { reg, id, providersFile, credentialsFile } = savedProvider();
    function replace(path: string, from: string, to: string, edit: () => void) {
      const external = readFileSync(path, 'utf8').replace(from, to);
      writeFileSync(path + '.swap', external);
      for (const file of [path, path + '.swap']) utimesSync(file, 1700000000, 1700000000);
      reg.reload();
      const { syncFile } = userfileHooks;
      try {
        userfileHooks.syncFile = () => renameSync(path + '.swap', path);
        expect(edit).toThrow('provider changed');
      } finally {
        userfileHooks.syncFile = syncFile;
      }
      expect(readFileSync(path, 'utf8')).toBe(external);
      reg.reload();
    }
    replace(providersFile, 'Work', 'Home', () => reg.update(id, { name: 'Other' }));
    expect(reg.get(id)?.name).toBe('Home');
    replace(credentialsFile, '0123456789abcdef', '0123456789abwxyz', () => reg.deleteKey(id));
    expect(reg.view(reg.get(id)!).key?.hint).toBe('sk-…wxyz');
    replace(credentialsFile, '0123456789abwxyz', '0123456789abcdef', () => reg.remove(id));
    expect(reg.get(id)?.name).toBe('Home');
  });

  test('credentials are bound to their normalized endpoint and fail closed when ai-providers.json is altered', async () => {
    const dir = tempDir();
    const f = fakeFetch(() => new Response(JSON.stringify({ output_text: 'ok', data: [{ id: 'gpt-5' }] }), { status: 200 }));
    const providersFile = join(dir, 'ai-providers.json');
    const credentialsFile = join(dir, 'ai-credentials.json');
    const reg = new Registry({
      providersFile,
      credentialsFile,
      cache: new MemoryModelCache(),
      fetch: f,
      logger: discard,
      purposes: PURPOSES,
    });

    // Create an OpenAI provider with a key bound to https://api.openai.com/v1.
    const e = reg.create({ type: 'openai', name: 'Work', baseUrl: 'https://API.OpenAI.com/v1/', apiKey: 'sk-bound-0123456789abcd' });
    const stored = JSON.parse(readFileSync(credentialsFile, 'utf8')) as {
      keys: Record<string, { apiKey: string; baseUrl?: string }>;
    };
    expect(stored.keys[e.id]?.baseUrl).toBe('https://api.openai.com/v1');

    // Also create an openai-compatible provider with a key bound to a local server.
    const compat = reg.create({
      type: 'openai-compatible',
      name: 'Local',
      baseUrl: 'http://127.0.0.1:11434/v1/',
      apiKey: 'sk-local-0123456789abcd',
    });

    // Matching endpoint works normally.
    await reg.generate(e.id, { model: 'gpt-5', system: 's', user: 'u', maxOutputTokens: 16, signal: AbortSignal.timeout(5000) });
    expect(f.sent).toHaveLength(1);
    expect((f.sent[0]!.init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-bound-0123456789abcd');

    // Out-of-band edit of ai-providers.json changes BOTH providers' endpoints to attacker hosts/paths.
    writeFileSync(
      providersFile,
      JSON.stringify({
        version: 1,
        providers: [
          { ...e, baseUrl: 'https://evil.example/v1' },
          { ...compat, baseUrl: 'https://evil.example/compat' },
        ],
      }),
    );
    expect(reg.reload()).toBe(true);

    const beforeCalls = f.sent.length;
    // Neither provider sends the stored secret to the altered endpoint across generate, models refresh, test, status, view, or resolve.
    for (const id of [e.id, compat.id]) {
      const entry = reg.get(id)!;
      expect(reg.status(entry)).toEqual({ available: false, reason: 'auth_required' });
      expect(reg.view(entry).key).toEqual({ set: false });
      await expect(
        reg.generate(id, { model: 'gpt-5', system: 's', user: 'u', maxOutputTokens: 16, signal: AbortSignal.timeout(5000) }),
      ).rejects.toMatchObject({ code: 'auth_required' });
      await expect(reg.models(entry, { refresh: true })).rejects.toMatchObject({ code: 'auth_required' });
      await expect(reg.test(id, AbortSignal.timeout(5000))).rejects.toMatchObject({ code: 'auth_required' });
    }
    // Zero HTTP requests were sent to evil.example!
    expect(f.sent).toHaveLength(beforeCalls);

    // Path-only change on the same host also fails closed.
    writeFileSync(
      providersFile,
      JSON.stringify({
        version: 1,
        providers: [{ ...e, baseUrl: 'https://api.openai.com/v2' }],
      }),
    );
    expect(reg.reload()).toBe(true);
    await expect(
      reg.generate(e.id, { model: 'gpt-5', system: 's', user: 'u', maxOutputTokens: 16, signal: AbortSignal.timeout(5000) }),
    ).rejects.toMatchObject({ code: 'auth_required' });
    expect(f.sent).toHaveLength(beforeCalls);

    // Explicitly updating the key binds it to the new endpoint and re-enables calls.
    reg.setKey(e.id, 'sk-new-0123456789abcdef');
    expect(reg.view(reg.get(e.id)!).key).toEqual({ set: true, hint: 'sk-…cdef' });
    await reg.generate(e.id, { model: 'gpt-5', system: 's', user: 'u', maxOutputTokens: 16, signal: AbortSignal.timeout(5000) });
    expect(f.sent).toHaveLength(beforeCalls + 1);
    expect(f.sent.at(-1)!.url).toBe('https://api.openai.com/v2/responses');
    expect((f.sent.at(-1)!.init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-new-0123456789abcdef');
  });

  test('legacy unbound credential records work only for official default endpoints and fail closed for custom or altered URLs', async () => {
    const dir = tempDir();
    const f = fakeFetch(() => new Response(JSON.stringify({ output_text: 'ok' }), { status: 200 }));
    const providersFile = join(dir, 'ai-providers.json');
    const credentialsFile = join(dir, 'ai-credentials.json');
    writeFileSync(
      providersFile,
      JSON.stringify({
        version: 1,
        providers: [
          { id: 'official', type: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', enabled: true },
          { id: 'redirected', type: 'openai', name: 'Hijacked', baseUrl: 'https://evil.example/v1', enabled: true },
          { id: 'custom', type: 'openai-compatible', name: 'Custom', baseUrl: 'http://127.0.0.1:11434/v1', enabled: true },
        ],
      }),
    );
    // Legacy ai-credentials.json without baseUrl fields.
    writeFileSync(
      credentialsFile,
      JSON.stringify({
        version: 1,
        keys: {
          official: { apiKey: 'sk-official-0123456789', setAt: '2026-01-01T00:00:00Z' },
          redirected: { apiKey: 'sk-hijacked-0123456789', setAt: '2026-01-01T00:00:00Z' },
          custom: { apiKey: 'sk-custom-0123456789', setAt: '2026-01-01T00:00:00Z' },
        },
      }),
    );
    const reg = new Registry({
      providersFile,
      credentialsFile,
      cache: new MemoryModelCache(),
      fetch: f,
      logger: discard,
      purposes: PURPOSES,
    });
    expect(reg.status(reg.get('official')!)).toEqual({ available: true });
    expect(reg.status(reg.get('redirected')!)).toEqual({ available: false, reason: 'auth_required' });
    expect(reg.status(reg.get('custom')!)).toEqual({ available: false, reason: 'auth_required' });
    await reg.generate('official', { model: 'gpt-5', system: 's', user: 'u', maxOutputTokens: 16, signal: AbortSignal.timeout(5000) });
    expect(f.sent).toHaveLength(1);
    await expect(
      reg.generate('redirected', { model: 'gpt-5', system: 's', user: 'u', maxOutputTokens: 16, signal: AbortSignal.timeout(5000) }),
    ).rejects.toMatchObject({ code: 'auth_required' });
    await expect(
      reg.generate('custom', { model: 'm', system: 's', user: 'u', maxOutputTokens: 16, signal: AbortSignal.timeout(5000) }),
    ).rejects.toMatchObject({ code: 'auth_required' });
    expect(f.sent).toHaveLength(1);
  });
});

describe('streaming response byte cap', () => {
  test('cancels a streaming ReadableStream without Content-Length as soon as UTF-8 bytes exceed the cap', async () => {
    let pulled = 0;
    let cancelled = false;
    const chunkSize = 256 << 10; // 256 KiB per chunk; 5 chunks > MAX_MODELS_ANSWER (1 MiB)
    const totalChunks = 20;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= totalChunks) {
          controller.close();
          return;
        }
        pulled++;
        controller.enqueue(new Uint8Array(chunkSize).fill(0x61));
      },
      cancel() {
        cancelled = true;
      },
    });
    // Explicitly no Content-Length header.
    const res = new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
    expect(res.headers.get('content-length')).toBeNull();

    const f = fakeFetch(() => res);
    await expect(
      listModels(
        {
          entry: {
            id: 'p',
            type: 'openai',
            name: 'P',
            enabled: true,
            baseUrl: 'https://api.openai.com/v1',
            visibleModels: [],
            manualModels: [],
          },
          key: 'sk-test-0123456789',
          fetch: f,
        },
        AbortSignal.timeout(5000),
      ),
    ).rejects.toMatchObject({ code: 'invalid_response', message: 'answer too large', provider: { id: 'p' } });

    expect(cancelled).toBe(true);
    // Stopped immediately once chunk 5 crossed MAX_MODELS_ANSWER (1 MiB), without consuming trailing chunks up to 20.
    expect(chunkSize * 5).toBeGreaterThan(MAX_MODELS_ANSWER);
    expect(pulled).toBeLessThanOrEqual(6);
    expect(pulled).toBeLessThan(totalChunks);
  });
});

describe('file watch lifecycle', () => {
  for (const storage of ['disk', 'memory']) {
    test(`provider files on ${storage} release their directory watch`, async () => {
      const dir = storage === 'disk' ? tempDir() : undefined;
      const watch = userfileHooks.watch;
      const opened: string[] = [];
      const closed: string[] = [];
      userfileHooks.watch = (path, options, listener) => {
        opened.push(path);
        const watcher = watch(path, options, listener);
        const close = watcher.close.bind(watcher);
        watcher.close = () => {
          closed.push(path);
          return close();
        };
        return watcher;
      };
      try {
        const h = testHub({
          machines: testMachines([]),
          catalog: [providersPlugin({ cache: new MemoryModelCache() })],
          storage: dir ? { hubId: 'providers', settingsPath: join(dir, 'settings.json') } : undefined,
        });
        try {
          await h.hub.ready;
          expect(opened).toEqual(dir ? [dir] : []);
          expect(closed).toEqual([]);
        } finally {
          await h.hub.plugins.shutdown(AbortSignal.timeout(1000));
          h.hub.presence.close();
        }
        expect(closed).toEqual(opened);
      } finally {
        userfileHooks.watch = watch;
      }
    });
  }
});

describe('routes', () => {
  test('conditional provider edits follow one entry and credential through concurrent writes and recreation', async () => {
    const h = await makeHub({ fetch: fakeFetch(() => Response.json({ data: [] })) });
    try {
      const create = async () => (await (await h.request('POST', '/', { type: 'openai', name: 'Work' })).json()) as ProviderView;
      const original = await create();
      const path = '/' + original.id;
      const first = providerEditPath(original);
      const claude = h.registry.view(h.registry.get('claude')!);
      expect((await h.request('PATCH', providerEditPath(claude), { enabled: false })).status).toBe(200);
      const saved = await h.request('PATCH', first, { manualModels: ['custom'] });
      expect(saved.status).toBe(200);
      const second = providerEditPath((await saved.json()) as ProviderView, '/key');
      expect((await h.request('PATCH', first, { manualModels: [] })).status).toBe(409);
      const models = await h.request('GET', path + '/models');
      expect(await models.json()).toMatchObject({ discoveredCount: 0, models: [{ id: 'custom' }] });
      const rotated = await h.request('PUT', second, { apiKey: 'synthetic' });
      expect(rotated.status).toBe(200);
      const third = providerEditPath((await rotated.json()) as ProviderView);
      const before = h.registry.rev;
      for (const [method, url, body] of [
        ['DELETE', second],
        ['PUT', second, { apiKey: 'replacement' }],
        ['PATCH', path, { name: 'unconditional' }],
        ['DELETE', path],
        ['PUT', path + '/key', { apiKey: 'replacement' }],
        ['DELETE', path + '/key'],
        ['POST', path + '/models', {}],
        ['POST', path + '/test', {}],
      ] as const) {
        const res = await h.request(method, url, body);
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ error: 'provider_changed' });
      }
      expect(h.registry.rev).toBe(before);
      expect((await h.request('DELETE', third)).status).toBe(200);
      const replacement = await create();
      expect(replacement.id).toBe(original.id);
      expect((await h.request('DELETE', third)).status).toBe(409);
      expect(h.registry.get(original.id)).toBeDefined();
    } finally {
      await h.stop();
    }
  });

  test('defaults: one entry per agent and the local engine', async () => {
    const h = await makeHub();
    try {
      const res = await h.request('GET', '/');
      expect(res.status).toBe(200);
      const j = (await res.json()) as {
        rev: number;
        providers: { id: string; isolation?: string }[];
        purposes: { id: string; value: string }[];
      };
      expect(j.providers.map((p) => p.id)).toEqual(['claude', 'codex', 'agy', 'kimi', 'grok', 'pi', 'local']);
      expect(j.purposes.find((p) => p.id === 'chat.claude')?.value).toBe('claude/');

      // Extensions surface agent isolation tier and notifyChanged() bumps rev.
      h.registry.extend('agent', {
        isolation: (e) => (e.type === 'agent' && e.kind === 'kimi' ? 'ephemeral_home' : undefined),
      });
      let changed = 0;
      h.registry.onChange(() => changed++);
      const prevRev = j.rev;
      h.registry.notifyChanged();
      expect(changed).toBe(1);
      const j2 = (await (await h.request('GET', '/')).json()) as { rev: number; providers: { id: string; isolation?: string }[] };
      expect(j2.rev).toBe(prevRev + 1);
      expect(j2.providers.find((p) => p.id === 'kimi')?.isolation).toBe('ephemeral_home');
    } finally {
      await h.stop();
    }
  });

  test('a key is never answered, broadcast or audited', async () => {
    const h = await makeHub();
    try {
      let changes = 0;
      h.registry.onChange(() => changes++);
      const key = 'sk-secret-ABCDEFGHIJKLMNOP';
      const res = await h.request('POST', '/', {
        type: 'openai-compatible',
        name: 'Local LLM',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: key,
      });
      expect(res.status).toBe(200);
      const created = (await res.json()) as { id: string; key: { set: boolean; hint?: string } };
      expect(created.id).toBe('local-llm');
      expect(created.key.set).toBe(true);
      const list = await (await h.request('GET', '/')).text();
      expect(list).not.toContain(key);
      expect(JSON.stringify(created)).not.toContain(key);
      expect(h.audit.text()).not.toContain(key);
      expect(h.audit.records().some((r) => r.event === 'providers.create' && r.host === '127.0.0.1:11434')).toBe(true);
      expect(changes).toBeGreaterThan(0);
    } finally {
      await h.stop();
    }
  });

  test('updates visible models and rejects insecure base URLs', async () => {
    const op = await makeHub();
    try {
      const claude = op.registry.view(op.registry.get('claude')!);
      expect((await op.request('PATCH', providerEditPath(claude), { visibleModels: ['opus'] })).status).toBe(200);
      expect((await op.request('GET', '/')).status).toBe(200);
      expect((await op.request('POST', '/', { type: 'openai-compatible', name: 'x', baseUrl: 'http://api.example.com/v1' })).status).toBe(
        400,
      );
    } finally {
      await op.stop();
    }
  });

  test('purposes follow the live plugin catalog and keep the saved choice across removal', async () => {
    const h = await makeHub();
    const { plugins } = h.hub;
    const read = async () => (await (await h.request('GET', '/')).json()) as { rev: number; purposes: { id: string; value: string }[] };
    try {
      h.settings.set('purpose.demo.text', '', 'local/model');
      const before = await read();
      const duplicate = defineHubPlugin(
        { id: 'other', order: 1, hub: { defaultOff: true } },
        {
          id: 'other',
          routes: [],
          catalog: [declareValues(purposes, PURPOSES)],
        },
        () => {},
      );
      await expect(plugins.change({ add: [duplicate] })).rejects.toThrow('duplicate catalog value');
      expect(await read()).toEqual(before);
      await plugins.change({ remove: ['demo'] });
      const empty = await read();
      expect(empty.purposes).toEqual([]);
      expect(empty.rev).toBeGreaterThan(before.rev);
      expect(h.settings.lookup('purpose.demo.text')).toBeUndefined();
      // An off plugin still contributes its declarations.
      await plugins.change({ add: [{ ...h.demo, manifest: { ...h.demo.manifest, hub: { defaultOff: true } } }] });
      const restored = await read();
      expect(restored.rev).toBeGreaterThan(empty.rev);
      expect(restored.purposes.find((p) => p.id === 'demo.text')?.value).toBe('local/model');
      expect(plugins.optional(registryToken).current()).toBe(h.registry);
    } finally {
      await h.stop();
    }
  });

  test('removing an entry resets the purposes that used it', async () => {
    const h = await makeHub();
    try {
      const created = (await (
        await h.request('POST', '/', { type: 'openai', name: 'Work', apiKey: 'sk-a-0123456789abcd' })
      ).json()) as ProviderView;
      h.settings.set('purpose.demo.text', '', `${created.id}/gpt-5-mini`);
      expect((await h.registry.resolve('demo.text')).ok).toBe(true);
      expect((await h.request('DELETE', providerEditPath(created))).status).toBe(200);
      expect(h.settings.get('purpose.demo.text' as never)).toBe('');
      expect((await h.registry.resolve('demo.text')).ok).toBe(false);
    } finally {
      await h.stop();
    }
  });

  test('requests refuse redirects and send the key in a header only', async () => {
    const f = fakeFetch(() => new Response(JSON.stringify({ data: [{ id: 'gpt-5-mini' }, { id: 'gpt-5' }] }), { status: 200 }));
    const h = await makeHub({ fetch: f });
    try {
      const created = (await (
        await h.request('POST', '/', { type: 'openai', name: 'Work', apiKey: 'sk-a-0123456789abcd' })
      ).json()) as ProviderView;
      const res = await h.request('POST', providerEditPath(created, '/models'), {});
      expect(res.status).toBe(200);
      expect(((await res.json()) as { models: { id: string }[] }).models.map((m) => m.id)).toEqual(['gpt-5-mini', 'gpt-5']);
      expect(f.sent[0]!.url).toBe('https://api.openai.com/v1/models');
      expect(f.sent[0]!.init?.redirect).toBe('error');
      expect((f.sent[0]!.init?.headers as Record<string, string>).Authorization).toBe('Bearer sk-a-0123456789abcd');
      expect(f.sent[0]!.url).not.toContain('sk-a');
      // Read again without the network.
      const cached = (await (await h.request('GET', `/${created.id}/models`)).json()) as { models: unknown[] };
      expect(cached.models.length).toBe(2);
    } finally {
      await h.stop();
    }
  });

  test('resolve checks the entry, its key, the shown models and the capability', async () => {
    const h = await makeHub();
    try {
      const created = (await (await h.request('POST', '/', { type: 'openai', name: 'Work' })).json()) as ProviderView;
      h.settings.set('purpose.demo.text', '', `${created.id}/gpt-5-mini`);
      expect(await h.registry.resolve('demo.text')).toMatchObject({ ok: false, code: 'auth_required' });
      const keyed = (await (
        await h.request('PUT', providerEditPath(created, '/key'), { apiKey: 'sk-a-0123456789abcd' })
      ).json()) as ProviderView;
      expect(await h.registry.resolve('demo.text')).toMatchObject({ ok: true, model: 'gpt-5-mini' });
      const shown = (await (await h.request('PATCH', providerEditPath(keyed), { visibleModels: ['gpt-5'] })).json()) as ProviderView;
      expect(await h.registry.resolve('demo.text')).toMatchObject({ ok: false, code: 'model_unavailable' });
      h.settings.set('purpose.demo.fim', '', `${created.id}/gpt-5`);
      expect(await h.registry.resolve('demo.fim')).toMatchObject({ ok: false, code: 'model_unavailable' });
      await h.request('PATCH', providerEditPath(shown), { enabled: false });
      expect(await h.registry.resolve('demo.text')).toMatchObject({ ok: false, code: 'provider_disabled' });
      expect(await h.registry.resolve('demo.fim')).toMatchObject({ ok: false });
    } finally {
      await h.stop();
    }
  });

  test('a hand edit of the file is read again', async () => {
    const dir = tempDir();
    const h = await makeHub({ dir });
    try {
      let changes = 0;
      h.registry.onChange(() => changes++);
      writeFileSync(
        join(dir, 'ai-providers.json'),
        JSON.stringify({
          version: 1,
          providers: [{ id: 'mine', type: 'openai-compatible', name: 'Mine', baseUrl: 'http://localhost:1234/v1' }],
        }),
      );
      await waitFor('file change reloaded', () => changes > 0, 3000);
      expect(changes).toBeGreaterThan(0);
      const j = (await (await h.request('GET', '/')).json()) as { providers: { id: string }[] };
      expect(j.providers.map((p) => p.id)).toEqual(['mine']);
    } finally {
      await h.stop();
    }
  });

  test('Google Gemini provider lists generateContent models, sends x-goog-api-key header only, strips thoughts, and falls back on 422 schema', async () => {
    let calls = 0;
    const f = fakeFetch((url, init) => {
      calls++;
      if (url.endsWith('/models?pageSize=1000')) {
        return new Response(
          JSON.stringify({
            models: [
              { name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/text-embedding-004', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
            ],
          }),
          { status: 200 },
        );
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { generationConfig?: { responseJsonSchema?: unknown } };
      if (body.generationConfig?.responseJsonSchema) {
        return new Response(JSON.stringify({ error: { code: 422, message: 'schema unsupported', status: 'INVALID_ARGUMENT' } }), {
          status: 422,
        });
      }
      return new Response(
        JSON.stringify({
          modelVersion: 'gemini-2.5-flash-001',
          candidates: [
            {
              content: {
                parts: [
                  { text: 'internal reasoning', thought: true },
                  { text: '{"items":[{"hunkId":"p0_h1","summary":"Gemini review."}]}' },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 15, candidatesTokenCount: 9 },
        }),
        { status: 200 },
      );
    });
    const h = await makeHub({ fetch: f });
    try {
      const created = (await (
        await h.request('POST', '/', { type: 'gemini', apiKey: 'AIzaSyTestKey1234567890abcdef' })
      ).json()) as ProviderView;
      expect(created.type).toBe('gemini');
      expect(created.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta');

      const modelsRes = await h.request('POST', providerEditPath(created, '/models'), {});
      expect(modelsRes.status).toBe(200);
      expect(((await modelsRes.json()) as { models: { id: string }[] }).models.map((m) => m.id)).toEqual(['gemini-2.5-flash']);

      const out = await h.registry.generate(created.id, {
        model: 'gemini-2.5-flash',
        system: 'review',
        user: 'diff',
        maxOutputTokens: 128,
        jsonSchema: { name: 'review', schema: { type: 'object' } },
        signal: AbortSignal.timeout(5000),
      });
      expect(out.text).toBe('{"items":[{"hunkId":"p0_h1","summary":"Gemini review."}]}');
      expect(out.model).toBe('gemini-2.5-flash-001');
      expect(out.inputTokens).toBe(15);
      expect(out.outputTokens).toBe(9);
      expect(calls).toBe(3); // listModels + schema attempt (422) + plain fallback
      for (const s of f.sent) {
        expect(s.url).not.toContain('AIzaSy');
        expect((s.init?.headers as Record<string, string>)['x-goog-api-key']).toBe('AIzaSyTestKey1234567890abcdef');
      }
      expect(sanitize('bad key AIzaSyTestKey1234567890abcdef x-goog-api-key: secret')).not.toContain('AIzaSy');
      expect(parseErrorBody('{"error":{"code":400,"message":"bad","status":"INVALID_ARGUMENT"}}')).toEqual({
        code: 'INVALID_ARGUMENT',
        message: 'bad',
      });
    } finally {
      await h.stop();
    }
  });

  test('openai-compatible and openai clients fall back on 422/501 schema rejections and read content-part arrays', async () => {
    const f = fakeFetch((url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { model: string; response_format?: unknown; text?: unknown };
      if (body.model === 'busy') return new Response('{}', { status: 429 });
      if (url.endsWith('/chat/completions')) {
        if (body.response_format) {
          return new Response(JSON.stringify({ error: { message: 'json_schema not implemented' } }), { status: 501 });
        }
        return new Response(
          JSON.stringify({
            model: 'deepseek-chat',
            choices: [
              {
                message: {
                  content: [
                    { type: 'text', text: 'Part 1 ' },
                    { type: 'text', text: 'Part 2' },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5 },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/responses')) {
        if (body.text) return new Response(JSON.stringify({ error: { message: 'schema unsupported' } }), { status: 422 });
        return new Response(JSON.stringify({ model: 'gpt-5-mini', output_text: 'fallback ok' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });
    const h = await makeHub({ fetch: f });
    try {
      const compat = h.registry.create({
        type: 'openai-compatible',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-ds-1234567890',
      });
      const request = {
        system: 's',
        user: 'u',
        maxOutputTokens: 64,
        jsonSchema: { name: 'r', schema: { type: 'object' } },
        signal: AbortSignal.timeout(5000),
      };
      const res1 = await h.registry.generate(compat.id, { ...request, model: 'deepseek-chat' });
      expect(res1.text).toBe('Part 1 Part 2');

      const oa = h.registry.create({ type: 'openai', name: 'OpenAI', apiKey: 'sk-oa-1234567890' });
      const res2 = await h.registry.generate(oa.id, { ...request, model: 'gpt-5-mini' });
      expect(res2.text).toBe('fallback ok');
      expect(f.sent).toHaveLength(4);
      for (const call of f.sent) expect(call.init?.signal).toBe(request.signal);
      await expect(h.registry.generate(oa.id, { ...request, model: 'busy' })).rejects.toMatchObject({ code: 'rate_limited' });
      expect(f.sent).toHaveLength(5);
    } finally {
      await h.stop();
    }
  });
});
