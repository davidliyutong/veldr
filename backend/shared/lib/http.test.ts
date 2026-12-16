import { expect, test } from 'bun:test';
import { publicAddress, isLoopbackHost, readBoundedResponse, publicMetadata, PRICE_REVIEW_URL, type MetadataOptions } from './http.ts';
import { readBoundedText } from './response-body.ts';

const url = 'https://catalog.example.org/manifest.json';
const pair = { purpose: 'manifest' as const, url, signature: url + '.sig', maxManifest: 16, maxSignature: 4 };
const review = { purpose: 'price-review' as const };

test('a trailing DNS root dot applies to localhost but not IPv6 literals', () => {
  expect(isLoopbackHost('[::1]')).toBe(true);
  expect(isLoopbackHost('[::1].')).toBe(false);
  expect(isLoopbackHost('localhost.')).toBe(true);
});

test('DNS rejects mixed, zoned and malformed results before a connection', async () => {
  await expect(publicAddress('no-address.example', async () => [])).rejects.toThrow();
  await expect(
    publicAddress('failed.example', async () => {
      throw new Error('dns');
    }),
  ).rejects.toThrow();
  for (const badAddr of [
    'fe80::1%en0',
    '::1%lo0',
    '2606:4700:4700::1111%en0',
    '',
    'not-an-ip',
    'releases.example.com',
    '0177.0.0.1',
    '[::1]',
    '127.0.0.1',
    '169.254.169.254',
    '::ffff:8.8.8.8',
    '64:ff9b::8.8.8.8',
    '2001:db8::1',
    '3fff::1',
    '2001:2::1',
    '2001:10::1',
    '2001:20::1',
  ]) {
    await expect(publicAddress('releases.example.com', async () => [{ address: badAddr }])).rejects.toMatchObject({
      code: 'manifest_url_refused',
    });
  }
  await expect(
    publicAddress('releases.example.com', async () => [{ address: '1.1.1.1' }, { address: 'fe80::1%en0' }]),
  ).rejects.toMatchObject({ code: 'manifest_url_refused' });
  await expect(publicAddress('releases.example.com', async () => [{ address: undefined as unknown as string }])).rejects.toMatchObject({
    code: 'manifest_url_refused',
  });

  await expect(
    publicAddress('releases.example.com', async () => [{ address: '2606:4700:4700::1111' }, { address: '1.1.1.1' }]),
  ).resolves.toBe('1.1.1.1');
});

test('a transport that followed a redirect cannot supply public metadata', async () => {
  const res = new Response('unexpected');
  Object.defineProperty(res, 'redirected', { value: true });
  await expect(readBoundedResponse(res, 16, url)).rejects.toMatchObject({ code: 'manifest_redirect_refused' });
});

test('complete-file requests reject a partial response even when it contains valid JSON', async () => {
  const fetch = async () => new Response('{}', { status: 206 });
  for (const request of [
    review,
    pair,
    { purpose: 'signed-pricing', url },
    { purpose: 'provider-status', provider: 'codex' },
    { purpose: 'doi', id: '10.1234/record' },
    { purpose: 'arxiv', id: '1706.03762' },
  ] as const) {
    await expect(publicMetadata(request, { fetch })).rejects.toMatchObject({ code: 'manifest_fetch_failed' });
  }
});

test('offline, pre-cancelled, unknown and untrusted inputs make no lookup or HTTP request', async () => {
  const touched: string[] = [];
  const opts: MetadataOptions = {
    lookup: async (host) => {
      touched.push(host);
      return [{ address: '1.1.1.1' }];
    },
    fetch: async (address) => {
      touched.push(address);
      return new Response('ok');
    },
  };
  await expect(publicMetadata(pair, { ...opts, offline: true })).rejects.toMatchObject({ code: 'offline' });
  const ctl = new AbortController();
  ctl.abort();
  await expect(publicMetadata(review, { ...opts, signal: ctl.signal })).rejects.toMatchObject({ code: 'cancelled' });
  await expect(publicMetadata({ purpose: 'unknown' } as never, opts)).rejects.toMatchObject({ code: 'bad_request' });
  for (const item of [
    { ...pair, signature: 'https://malicious.example' },
    { ...pair, url: 'http://example.org/a', signature: 'http://example.org/a.sig' },
    { ...pair, url: 'https://169.254.169.254/a', signature: 'https://169.254.169.254/a.sig' },
    { ...pair, url: 'https://user:secret@catalog.example.org/path', signature: 'https://user:secret@catalog.example.org/path.sig' },
  ]) {
    await expect(publicMetadata(item, opts)).rejects.toMatchObject({ code: 'manifest_url_refused' });
  }
  expect(touched).toEqual([]);
  await expect(
    publicMetadata(review, { ...opts, lookup: async () => [{ address: '1.1.1.1' }, { address: '127.0.0.1' }] }),
  ).rejects.toMatchObject({ code: 'manifest_url_refused' });
  expect(touched).toEqual([]);
});

test('cancellation during resolution prevents a late lookup from opening a connection', async () => {
  const dns = Promise.withResolvers<{ address: string }[]>();
  const ctl = new AbortController();
  const touched: string[] = [];
  const request = publicMetadata(pair, {
    signal: ctl.signal,
    lookup(host) {
      touched.push(host);
      return dns.promise;
    },
    async fetch(address) {
      touched.push(address);
      return new Response('late');
    },
  });
  ctl.abort();
  await expect(request).rejects.toMatchObject({ code: 'cancelled' });
  dns.resolve([{ address: '1.1.1.1' }]);
  await dns.promise;
  expect(touched).toEqual(['catalog.example.org']);
});

test('fixed review source, manual redirects and omitted credentials for every member', async () => {
  const seen: string[] = [];
  const opts: MetadataOptions = {
    fetch: async (address, init) => {
      expect(init?.credentials).toBe('omit');
      expect(init?.redirect).toBe('manual');
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      seen.push(address);
      return new Response('ok');
    },
  };
  expect((await publicMetadata(review, opts))[0].toString()).toBe('ok');
  await publicMetadata(pair, opts);
  expect(seen).toEqual([PRICE_REVIEW_URL, url, pair.signature]);
  await expect(
    publicMetadata(review, { fetch: async () => new Response(null, { status: 302, headers: { Location: 'http://localhost' } }) }),
  ).rejects.toMatchObject({ code: 'manifest_redirect_refused' });
});

test('a failed member stops its sibling, streamed limits apply without Content-Length', async () => {
  let sibling: AbortSignal | undefined;
  const fetch: NonNullable<MetadataOptions['fetch']> = async (address, init) => {
    if (address === url) {
      sibling = init!.signal!;
      return new Promise<Response>(() => {});
    }
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array(3));
          c.enqueue(new Uint8Array(2));
        },
      }),
    );
  };
  await expect(publicMetadata(pair, { fetch })).rejects.toMatchObject({ code: 'manifest_too_large' });
  expect(sibling?.aborted).toBe(true);
});

test('cancellation releases a stalled reader even when the transport and cancel hook never settle', async () => {
  const ctl = new AbortController();
  const ready = Promise.withResolvers<void>();
  let stopped = false;
  const res = new Response(
    new ReadableStream(
      {
        pull() {
          ready.resolve();
        },
        cancel() {
          stopped = true;
          return new Promise<void>(() => {});
        },
      },
      { highWaterMark: 0 },
    ),
  );
  const task = publicMetadata(review, { signal: ctl.signal, fetch: async () => res });
  await ready.promise;
  ctl.abort();
  await expect(task).rejects.toMatchObject({ code: 'cancelled' });
  expect(stopped).toBe(true);
  expect(res.body?.locked).toBe(false);
});

test('bounded bodies survive arbitrary chunk boundaries without padding the last block', async () => {
  const input = Buffer.alloc(65539, 0x41);
  input[65536] = 0x42;
  const stream = new ReadableStream({
    start(c) {
      for (const part of [input.subarray(0, 9), input.subarray(9, 65538), input.subarray(65538)]) c.enqueue(part);
      c.close();
    },
  });
  expect(await readBoundedResponse(new Response(stream), 65540, url)).toEqual(input);
});

test('bounded text counts bytes and decodes split UTF-8 only after the complete read', async () => {
  const emoji = Buffer.from('😀');
  const read = (limit: number, bytes = emoji) =>
    readBoundedText(
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(bytes.subarray(0, 2));
            c.enqueue(bytes.subarray(2));
            c.close();
          },
        }),
      ),
      limit,
      () => new Error('too large'),
    );
  expect(await read(4)).toBe('😀');
  await expect(read(3)).rejects.toThrow('too large');
  await expect(read(4, emoji.subarray(0, 3))).rejects.toThrow();
});

test('a signed pair connects only to the same checked IP and retains the original authority', async () => {
  for (const address of ['1.1.1.1', '2606:4700:4700::1111']) {
    let lookups = 0;
    const seen: string[] = [];
    await publicMetadata(pair, {
      lookup: async (host) => {
        expect(host).toBe('catalog.example.org');
        return [{ address: lookups++ ? '127.0.0.1' : address }];
      },
      fetch: async (wire, init) => {
        const url = new URL(wire);
        expect(url.hostname).toBe(address.includes(':') ? '[' + address + ']' : address);
        expect(new Headers(init?.headers).get('host')).toBe('catalog.example.org');
        expect(init).toMatchObject({
          tls: { serverName: 'catalog.example.org', rejectUnauthorized: true },
          redirect: 'manual',
          keepalive: false,
        });
        seen.push(url.pathname);
        return new Response('ok');
      },
    });
    expect(lookups).toBe(1);
    expect(seen).toEqual(['/manifest.json', '/manifest.json.sig']);
  }
});

test('provider status accepts only fixed feeds and complete public responses', async () => {
  const touched: string[] = [];
  const opts: MetadataOptions = {
    lookup: async (host) => {
      touched.push(host);
      return [{ address: '1.1.1.1' }];
    },
    fetch: async (url, init) => {
      touched.push(url);
      expect(new Headers(init?.headers).get('host')).toBe('status.openai.com');
      expect(init?.redirect).toBe('manual');
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      return new Response('{}');
    },
  };
  const request = { purpose: 'provider-status' as const, provider: 'codex' };
  await expect(publicMetadata(request, { ...opts, offline: true })).rejects.toMatchObject({ code: 'offline' });
  for (const provider of ['constructor', '__proto__', 'https://example.org/', 'grok'])
    await expect(publicMetadata({ ...request, provider }, opts)).rejects.toMatchObject({ code: 'bad_request' });
  expect(touched).toEqual([]);
  expect((await publicMetadata(request, opts))[0].toString()).toBe('{}');
  expect(touched).toEqual(['status.openai.com', 'https://1.1.1.1/api/v2/status.json']);
  await expect(
    publicMetadata(request, { fetch: async () => new Response('{}', { headers: { 'Content-Length': String((8 << 20) + 1) } }) }),
  ).rejects.toMatchObject({ code: 'manifest_too_large' });
});
