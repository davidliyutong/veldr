import { describe, expect, it, vi } from 'vitest';
import { MobileCloudClient } from '../auth/cloudClient.ts';
import { loadMobileRuntimeConfig, validateCloudUrl } from '../config.ts';

describe('Mobile PWA Runtime Configuration & Same-Origin Cloud Client', () => {
  it('validates HTTPS and loopback HTTP Cloud URLs while rejecting insecure or malformed URLs', () => {
    expect(validateCloudUrl('')).toBe('');
    expect(validateCloudUrl('   ')).toBe('');
    expect(validateCloudUrl('https://cloud.example.com')).toBe('https://cloud.example.com');
    expect(validateCloudUrl('  https://cloud.example.com///  ')).toBe('https://cloud.example.com');
    expect(validateCloudUrl('https://cloud.example.com/base/')).toBe('https://cloud.example.com/base');
    expect(validateCloudUrl('http://127.0.0.1:8787/')).toBe('http://127.0.0.1:8787');
    expect(validateCloudUrl('http://localhost:8787')).toBe('http://localhost:8787');
    expect(validateCloudUrl('http://[::1]:8787/')).toBe('http://[::1]:8787');

    // Insecure non-loopback HTTP, credentials, query strings, fragments, and non-HTTP schemes are rejected.
    expect(validateCloudUrl('http://cloud.example.com')).toBeNull();
    expect(validateCloudUrl('http://192.168.1.50:8787')).toBeNull();
    expect(validateCloudUrl('https://user:pass@cloud.example.com')).toBeNull();
    expect(validateCloudUrl('https://cloud.example.com?foo=bar')).toBeNull();
    expect(validateCloudUrl('https://cloud.example.com#section')).toBeNull();
    expect(validateCloudUrl('javascript:alert(1)')).toBeNull();
    expect(validateCloudUrl('wss://cloud.example.com')).toBeNull();
    expect(validateCloudUrl('not a url')).toBeNull();
  });

  it('resolves Cloud URL in strict precedence order: VITE_CLOUD_API_URL -> /config.json -> dev proxy -> null', async () => {
    let configFetches = 0;

    // 1. VITE_CLOUD_API_URL wins without fetching /config.json
    const fromEnv = await loadMobileRuntimeConfig({
      envUrl: ' https://cloud.selfhost.test/ ',
      isDev: false,
      fetchImpl: async () => {
        configFetches++;
        return new Response(JSON.stringify({ cloudUrl: 'https://other.test' }), { status: 200 });
      },
    });
    expect(fromEnv).toEqual({ cloudUrl: 'https://cloud.selfhost.test' });
    expect(configFetches).toBe(0);

    // Invalid VITE_CLOUD_API_URL disables cloud safely instead of connecting over plaintext HTTP
    const badEnv = await loadMobileRuntimeConfig({
      envUrl: 'http://insecure.example.com',
      isDev: true,
      fetchImpl: async () => {
        configFetches++;
        return new Response('{}', { status: 200 });
      },
    });
    expect(badEnv).toEqual({ cloudUrl: null });
    expect(configFetches).toBe(0);

    // 2. Same-origin /config.json fetched with cache: 'no-store'
    let capturedInit: RequestInit | undefined;
    const fromJson = await loadMobileRuntimeConfig({
      envUrl: '',
      isDev: false,
      fetchImpl: async (input, init) => {
        expect(String(input)).toBe('/config.json');
        capturedInit = init;
        return new Response(JSON.stringify({ cloudUrl: 'https://cloud.custom.yy/' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    expect(capturedInit?.cache).toBe('no-store');
    expect(fromJson).toEqual({ cloudUrl: 'https://cloud.custom.yy' });

    // Invalid URL inside /config.json is refused
    const badJsonUrl = await loadMobileRuntimeConfig({
      envUrl: undefined,
      isDev: true,
      fetchImpl: async () => new Response(JSON.stringify({ cloudUrl: 'http://evil.example.com' }), { status: 200 }),
    });
    expect(badJsonUrl).toEqual({ cloudUrl: null });

    // Explicit null inside /config.json disables Cloud even in dev
    const explicitNull = await loadMobileRuntimeConfig({
      envUrl: undefined,
      isDev: true,
      fetchImpl: async () => new Response(JSON.stringify({ cloudUrl: null }), { status: 200 }),
    });
    expect(explicitNull).toEqual({ cloudUrl: null });

    // 3. Vite dev mode falls back to same-origin relative URLs ('') when /config.json is 404 or invalid JSON (e.g. SPA HTML)
    const devOn404 = await loadMobileRuntimeConfig({
      envUrl: undefined,
      isDev: true,
      fetchImpl: async () => new Response('Not Found', { status: 404 }),
    });
    expect(devOn404).toEqual({ cloudUrl: '' });

    const devOnHtml = await loadMobileRuntimeConfig({
      envUrl: undefined,
      isDev: true,
      fetchImpl: async () => new Response('<!doctype html><html></html>', { status: 200 }),
    });
    expect(devOnHtml).toEqual({ cloudUrl: '' });

    const devOnNetworkErr = await loadMobileRuntimeConfig({
      envUrl: undefined,
      isDev: true,
      fetchImpl: async () => {
        throw new Error('offline');
      },
    });
    expect(devOnNetworkErr).toEqual({ cloudUrl: '' });

    // 4. Production mode falls back to null (direct WSS-only mode) when /config.json is 404, empty, or invalid
    const prodOn404 = await loadMobileRuntimeConfig({
      envUrl: undefined,
      isDev: false,
      fetchImpl: async () => new Response('Not Found', { status: 404 }),
    });
    expect(prodOn404).toEqual({ cloudUrl: null });

    const prodOnEmpty = await loadMobileRuntimeConfig({
      envUrl: undefined,
      isDev: false,
      fetchImpl: async () => new Response('{}', { status: 200 }),
    });
    expect(prodOnEmpty).toEqual({ cloudUrl: null });
  });

  it('supports empty baseUrl for same-origin relative API requests, OIDC start URLs, and signaling WebSocket URLs', async () => {
    const requestedUrls: string[] = [];
    const relativeClient = new MobileCloudClient({
      baseUrl: '',
      fetchImpl: async (input, init) => {
        requestedUrls.push(String(input));
        expect(init?.credentials).toBe('include');
        expect(init?.redirect).toBe('error');
        return new Response(
          JSON.stringify({
            name: 'Self-Hosted Cloud',
            version: '1.0.0',
            setup_required: false,
            oidc_enabled: true,
            oidc_button_label: 'SSO',
            public_url: 'http://127.0.0.1:8787',
            vapid_public_key: null,
          }),
          { status: 200 },
        );
      },
    });

    const info = await relativeClient.getInfo();
    expect(info.name).toBe('Self-Hosted Cloud');
    expect(requestedUrls).toEqual(['/api/info']);
    expect(relativeClient.oidcStartUrl('http://127.0.0.1:5175/')).toBe('/api/auth/oidc/start?redirect=http%3A%2F%2F127.0.0.1%3A5175%2F');

    // Signaling WebSocket URL resolves against window.location.origin when baseUrl === ''
    const expectedProto = window.location.protocol === 'http:' ? 'ws:' : 'wss:';
    expect(relativeClient.signalingWebSocketUrl('hub/1', 'tkt_abc')).toBe(
      `${expectedProto}//${window.location.host}/v1/signal/hub%2F1?ticket=tkt_abc`,
    );

    // Absolute HTTPS and loopback HTTP base URLs convert cleanly to wss:// and ws://
    const httpsClient = new MobileCloudClient({ baseUrl: 'https://cloud.example.test/' });
    expect(httpsClient.signalingWebSocketUrl('hub_1', 'tkt_1')).toBe('wss://cloud.example.test/v1/signal/hub_1?ticket=tkt_1');
    expect(httpsClient.oidcStartUrl('https://m.example.test/')).toBe(
      'https://cloud.example.test/api/auth/oidc/start?redirect=https%3A%2F%2Fm.example.test%2F',
    );

    const loopbackClient = new MobileCloudClient({ baseUrl: 'http://127.0.0.1:8787' });
    expect(loopbackClient.signalingWebSocketUrl('hub_1', 'tkt_2')).toBe('ws://127.0.0.1:8787/v1/signal/hub_1?ticket=tkt_2');
  });
});

it('cancels redirected and oversized Cloud responses before EOF and never treats them as a successful write', async () => {
  for (const status of [307, 200, 401]) {
    const cancel = vi.fn();
    const cloud = new MobileCloudClient({
      baseUrl: '',
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              if (status !== 307) controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
            },
            cancel,
          }),
          { status },
        ),
    });
    await expect(cloud.logout()).rejects.toThrow('network');
    expect(cancel).toHaveBeenCalledTimes(1);
  }
});

it('ends startup on a stalled fetch and releases a response that arrives after cancellation', async () => {
  vi.useFakeTimers();
  try {
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    const config = loadMobileRuntimeConfig({ envUrl: '', isDev: false, fetchImpl: () => pending });
    await vi.advanceTimersByTimeAsync(5000);
    await expect(config).resolves.toEqual({ cloudUrl: null });
    const cancel = vi.fn();
    finish(new Response(new ReadableStream({ cancel })));
    await Promise.resolve();
    expect(cancel).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
