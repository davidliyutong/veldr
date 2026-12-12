import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { Access, type Level } from '#kernel/access/index.ts';
import { hubModules } from '#kernel/config/registry.ts';
import { defineModule, Settings } from '#kernel/config/settings/index.ts';
import { defineFeature } from '#kernel/feature.ts';
import { createHub } from '#kernel/hub.ts';
import { Guard } from '#kernel/http/guard.ts';
import { localSpec, memoryAudit, running, TEST_HOST, TEST_ORIGIN, testMachines, testPeer, waitFor } from '#kernel/testing.ts';
import { discard } from '#shared/lib/log.ts';
import { listModels, MAX_MODELS_ANSWER, readBoundedText } from './clients.ts';
import { MAX_EXTERNAL_TEXT, sanitize } from '#shared/lib/redact.ts';
import { parseErrorBody, ProviderFail, upstreamFail } from './errors.ts';
import { parseEntries } from './files.ts';
import { hooks as userfileHooks } from '#shared/host/userfile.ts';
import { providersFeature } from './hub.ts';
import { MemoryModelCache } from './modelcache.ts';
import { checkPurpose, parsePurpose, purposeSettings } from './purpose.ts';
import { Registry } from './registry.ts';
import type { FetchLike, PurposeDecl } from './types.ts';
import { checkBaseUrl, privateHost } from './url.ts';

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

function makeHub(o: { level?: Level; dir?: string; fetch?: FetchLike } = {}) {
  const feature = providersFeature({ purposes: PURPOSES, fetch: o.fetch, cache: new MemoryModelCache(), pollMs: 20 });
  const demo = defineFeature({ id: 'demo', toggle: false, settings: defineModule({ settings: purposeSettings(PURPOSES) }), setup() {} });
  const modules = hubModules([feature, demo]);
  const settings = new Settings(o.dir ? join(o.dir, 'settings.json') : '', { modules });
  const audit = memoryAudit();
  const hub = createHub({
    guard: new Guard(),
    audit: audit.audit,
    access: new Access([{ subject: '*', tag: '*', level: o.level ?? 'admin' }]),
    logger: discard,
    machines: testMachines([localSpec()]),
    settings,
    features: [feature, demo],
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
  return { hub, settings, audit, registry: feature.registry(), stop, request };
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

  test('keys live apart, 0600, never in the providers file', () => {
    const dir = tempDir();
    const reg = new Registry({
      providersFile: join(dir, 'ai-providers.json'),
      credentialsFile: join(dir, 'ai-credentials.json'),
      cache: new MemoryModelCache(),
      logger: discard,
      purposes: PURPOSES,
    });
    const e = reg.create({ type: 'openai', name: 'Work', apiKey: 'sk-test-0123456789abcdef' });
    expect(readFileSync(join(dir, 'ai-providers.json'), 'utf8')).not.toContain('sk-test');
    expect(readFileSync(join(dir, 'ai-credentials.json'), 'utf8')).toContain('sk-test-0123456789abcdef');
    expect(readFileSync(join(dir, 'ai-credentials.json'), 'utf8')).toContain('https://api.openai.com/v1');
    if (process.platform !== 'win32') expect(statSync(join(dir, 'ai-credentials.json')).mode & 0o777).toBe(0o600);
    if (process.platform !== 'win32') expect(statSync(join(dir, 'ai-providers.json')).mode & 0o777).toBe(0o600);
    expect(reg.credentials.hint(e.id, 'https://api.openai.com/v1')).toBe('sk-…cdef');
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
      expect(reg.view(entry, true).key).toEqual({ set: false });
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
    expect(reg.view(reg.get(e.id)!, true).key).toEqual({ set: true, hint: 'sk-…cdef' });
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

  test('counts UTF-8 bytes rather than UTF-16 code units and handles split multi-byte chunks cleanly', async () => {
    // 4-byte emoji (😀 = 4 UTF-8 bytes, length 2 in UTF-16): 3 emojis = 12 UTF-8 bytes > 10 byte limit.
    const emojiBytes = new TextEncoder().encode('😀😀😀');
    expect(emojiBytes.byteLength).toBe(12);
    let cancelled = false;
    let step = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        step++;
        if (step === 1) controller.enqueue(emojiBytes.subarray(0, 5));
        else if (step === 2) controller.enqueue(emojiBytes.subarray(5));
        else controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readBoundedText(new Response(stream), 10, () => new Error('too big'))).rejects.toThrow('too big');
    expect(cancelled).toBe(true);
    expect(step).toBeLessThanOrEqual(2);

    // Split a single 4-byte UTF-8 sequence across two chunks within the limit -> decodes cleanly.
    const splitStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(emojiBytes.subarray(0, 2));
        controller.enqueue(emojiBytes.subarray(2, 4));
        controller.close();
      },
    });
    expect(await readBoundedText(new Response(splitStream), 10, () => new Error('too big'))).toBe('😀');
  });
});

describe('file watch lifecycle', () => {
  type AbortListener = Parameters<AbortSignal['addEventListener']>[1];

  function spyAbortSignal() {
    const ac = new AbortController();
    const sig = ac.signal;
    const listeners = new Set<AbortListener>();
    let peak = 0;
    let added = 0;
    let removed = 0;
    const origAdd = sig.addEventListener.bind(sig);
    const origRemove = sig.removeEventListener.bind(sig);
    sig.addEventListener = ((type: string, listener: AbortListener, opts?: boolean | AddEventListenerOptions) => {
      if (type === 'abort') {
        added++;
        listeners.add(listener);
        if (listeners.size > peak) peak = listeners.size;
      }
      return origAdd(type, listener, opts);
    }) as typeof sig.addEventListener;
    sig.removeEventListener = ((type: string, listener: AbortListener, opts?: boolean | EventListenerOptions) => {
      if (type === 'abort') {
        removed++;
        listeners.delete(listener);
      }
      return origRemove(type, listener, opts);
    }) as typeof sig.removeEventListener;
    return {
      ac,
      sig,
      active: () => listeners.size,
      peak: () => peak,
      added: () => added,
      removed: () => removed,
    };
  }

  test('providersFeature files service uses one directory watcher for both files and cleans up abort listeners & watcher on abort', async () => {
    const dir = tempDir();
    const origWatch = userfileHooks.watch;
    let opened = 0;
    let closed = 0;
    userfileHooks.watch = (d, o, l) => {
      opened++;
      const w = origWatch(d, o, l);
      const origClose = w.close.bind(w);
      w.close = () => {
        closed++;
        return origClose();
      };
      return w;
    };
    try {
      const feature = providersFeature({ purposes: PURPOSES, cache: new MemoryModelCache() });
      const demo = defineFeature({
        id: 'demo',
        toggle: false,
        settings: defineModule({ settings: purposeSettings(PURPOSES) }),
        setup() {},
      });
      const settings = new Settings(join(dir, 'settings.json'), { modules: hubModules([feature, demo]) });
      let filesService: ((signal: AbortSignal) => Promise<void>) | undefined;
      const origSetup = feature.setup.bind(feature);
      const wrapped = {
        ...feature,
        setup(ctx: Parameters<typeof feature.setup>[0]) {
          origSetup({
            ...ctx,
            service(name, fn) {
              if (name === 'files') filesService = fn;
              ctx.service(name, fn);
            },
          });
        },
      };
      createHub({
        guard: new Guard(),
        audit: memoryAudit().audit,
        access: new Access([{ subject: '*', tag: '*', level: 'admin' }]),
        logger: discard,
        machines: testMachines([]),
        settings,
        features: [wrapped, demo],
      });
      expect(filesService).toBeDefined();

      const spy = spyAbortSignal();
      const done = filesService!(spy.sig);
      await waitFor('files service watcher and abort listener attached', () => opened === 1 && spy.added() === 1);
      expect(opened).toBe(1);
      expect(spy.added()).toBe(1);
      expect(spy.peak()).toBe(1);
      expect(spy.active()).toBe(1);
      spy.ac.abort();
      await done;
      expect(closed).toBe(1);
      expect(spy.active()).toBe(0);
      expect(spy.removed()).toBe(spy.added());
    } finally {
      userfileHooks.watch = origWatch;
    }
  });

  test('providersFeature files service with in-memory settings attaches no fs watcher and cleans up on abort', async () => {
    const feature = providersFeature({ purposes: PURPOSES, cache: new MemoryModelCache() });
    const demo = defineFeature({ id: 'demo', toggle: false, settings: defineModule({ settings: purposeSettings(PURPOSES) }), setup() {} });
    const settings = new Settings('', { modules: hubModules([feature, demo]) });
    let filesService: ((signal: AbortSignal) => Promise<void>) | undefined;
    const origSetup = feature.setup.bind(feature);
    const wrapped = {
      ...feature,
      setup(ctx: Parameters<typeof feature.setup>[0]) {
        origSetup({
          ...ctx,
          service(name, fn) {
            if (name === 'files') filesService = fn;
            ctx.service(name, fn);
          },
        });
      },
    };
    createHub({
      guard: new Guard(),
      audit: memoryAudit().audit,
      access: new Access([{ subject: '*', tag: '*', level: 'admin' }]),
      logger: discard,
      machines: testMachines([]),
      settings,
      features: [wrapped, demo],
    });
    expect(filesService).toBeDefined();

    const spy = spyAbortSignal();
    const done = filesService!(spy.sig);
    await waitFor('abort listener attached', () => spy.added() === 1);
    expect(spy.added()).toBe(1);
    expect(spy.peak()).toBe(1);
    spy.ac.abort();
    await done;
    expect(spy.active()).toBe(0);
    expect(spy.removed()).toBe(spy.added());
  });
});

describe('routes', () => {
  test('defaults: one entry per agent and the local engine', async () => {
    const h = makeHub();
    try {
      const res = await h.request('GET', '/');
      expect(res.status).toBe(200);
      const j = (await res.json()) as {
        rev: number;
        providers: { id: string; isolation?: string }[];
        purposes: { id: string; value: string }[];
      };
      expect(j.providers.map((p) => p.id)).toEqual(['claude', 'codex', 'agy', 'kimi', 'grok', 'local']);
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
    const h = makeHub();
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

  test('operators change switches and shown models, not endpoints or keys', async () => {
    const admin = makeHub();
    const op = makeHub({ level: 'operate' });
    try {
      expect((await op.request('POST', '/', { type: 'openai', apiKey: 'sk-x' })).status).toBe(403);
      expect((await op.request('PUT', '/claude/key', { apiKey: 'sk-x' })).status).toBe(403);
      expect((await op.request('DELETE', '/claude')).status).toBe(403);
      expect((await op.request('PATCH', '/claude', { visibleModels: ['opus'] })).status).toBe(200);
      expect((await op.request('PATCH', '/claude', { name: 'Renamed' })).status).toBe(403);
      expect((await op.request('GET', '/')).status).toBe(200);
      // A viewer is refused the providers, reads too (AI is no operation of
      // a viewer).
      const viewer = makeHub({ level: 'view' });
      try {
        expect((await viewer.request('PATCH', '/claude', { enabled: false })).status).toBe(403);
        expect((await viewer.request('GET', '/')).status).toBe(403);
      } finally {
        await viewer.stop();
      }
      expect(
        (await admin.request('POST', '/', { type: 'openai-compatible', name: 'x', baseUrl: 'http://api.example.com/v1' })).status,
      ).toBe(400);
    } finally {
      await admin.stop();
      await op.stop();
    }
  });

  test('removing an entry resets the purposes that used it', async () => {
    const h = makeHub();
    try {
      const created = (await (await h.request('POST', '/', { type: 'openai', name: 'Work', apiKey: 'sk-a-0123456789abcd' })).json()) as {
        id: string;
      };
      h.settings.set('purpose.demo.text', '', `${created.id}/gpt-5-mini`);
      expect((await h.registry.resolve('demo.text')).ok).toBe(true);
      expect((await h.request('DELETE', `/${created.id}`)).status).toBe(200);
      expect(h.settings.get('purpose.demo.text' as never)).toBe('');
      expect((await h.registry.resolve('demo.text')).ok).toBe(false);
    } finally {
      await h.stop();
    }
  });

  test('requests refuse redirects and send the key in a header only', async () => {
    const f = fakeFetch(() => new Response(JSON.stringify({ data: [{ id: 'gpt-5-mini' }, { id: 'gpt-5' }] }), { status: 200 }));
    const h = makeHub({ fetch: f });
    try {
      const created = (await (await h.request('POST', '/', { type: 'openai', name: 'Work', apiKey: 'sk-a-0123456789abcd' })).json()) as {
        id: string;
      };
      const res = await h.request('POST', `/${created.id}/models`, {});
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
    const h = makeHub();
    try {
      const created = (await (await h.request('POST', '/', { type: 'openai', name: 'Work' })).json()) as { id: string };
      h.settings.set('purpose.demo.text', '', `${created.id}/gpt-5-mini`);
      expect(await h.registry.resolve('demo.text')).toMatchObject({ ok: false, code: 'auth_required' });
      await h.request('PUT', `/${created.id}/key`, { apiKey: 'sk-a-0123456789abcd' });
      expect(await h.registry.resolve('demo.text')).toMatchObject({ ok: true, model: 'gpt-5-mini' });
      await h.request('PATCH', `/${created.id}`, { visibleModels: ['gpt-5'] });
      expect(await h.registry.resolve('demo.text')).toMatchObject({ ok: false, code: 'model_unavailable' });
      h.settings.set('purpose.demo.fim', '', `${created.id}/gpt-5`);
      expect(await h.registry.resolve('demo.fim')).toMatchObject({ ok: false, code: 'model_unavailable' });
      await h.request('PATCH', `/${created.id}`, { enabled: false });
      expect(await h.registry.resolve('demo.text')).toMatchObject({ ok: false, code: 'provider_disabled' });
      expect(await h.registry.resolve('demo.fim')).toMatchObject({ ok: false });
    } finally {
      await h.stop();
    }
  });

  test('a hand edit of the file is read again', async () => {
    const dir = tempDir();
    const h = makeHub({ dir });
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
    const h = makeHub({ fetch: f });
    try {
      const created = (await (await h.request('POST', '/', { type: 'gemini', apiKey: 'AIzaSyTestKey1234567890abcdef' })).json()) as {
        id: string;
        baseUrl: string;
        type: string;
      };
      expect(created.type).toBe('gemini');
      expect(created.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta');

      const modelsRes = await h.request('POST', `/${created.id}/models`, {});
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
      const body = JSON.parse(String(init?.body ?? '{}')) as { response_format?: unknown; text?: unknown };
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
    const h = makeHub({ fetch: f });
    try {
      const compat = h.registry.create({
        type: 'openai-compatible',
        name: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-ds-1234567890',
      });
      const res1 = await h.registry.generate(compat.id, {
        model: 'deepseek-chat',
        system: 's',
        user: 'u',
        maxOutputTokens: 64,
        jsonSchema: { name: 'r', schema: { type: 'object' } },
        signal: AbortSignal.timeout(5000),
      });
      expect(res1.text).toBe('Part 1 Part 2');

      const oa = h.registry.create({ type: 'openai', name: 'OpenAI', apiKey: 'sk-oa-1234567890' });
      const res2 = await h.registry.generate(oa.id, {
        model: 'gpt-5-mini',
        system: 's',
        user: 'u',
        maxOutputTokens: 64,
        jsonSchema: { name: 'r', schema: { type: 'object' } },
        signal: AbortSignal.timeout(5000),
      });
      expect(res2.text).toBe('fallback ok');
    } finally {
      await h.stop();
    }
  });
});
