// Outbound proxy & redirect consistency regression tests for AI Providers Registry.
// Kept in a dedicated file so providers.test.ts remains untouched.
import { afterEach, expect, test } from 'bun:test';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Registry } from '../registry.ts';
import { MemoryModelCache } from '../modelcache.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => server.close());
  return (server.address() as AddressInfo).port;
}

test('Registry default outbound fetch reaches loopback OpenAI-compatible server even when HTTP_PROXY and ALL_PROXY are set without NO_PROXY', async () => {
  let proxyHits = 0;
  const proxy = createServer((_req, res) => {
    proxyHits++;
    res.writeHead(502).end('should not proxy loopback');
  });
  const proxyPort = await listen(proxy);

  const modelSrv = createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'qwen2.5-coder' }] }));
      return;
    }
    res.writeHead(404).end();
  });
  const modelPort = await listen(modelSrv);

  const keys = ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy'] as const;
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
  process.env.ALL_PROXY = `http://127.0.0.1:${proxyPort}`;
  delete process.env.http_proxy;
  delete process.env.all_proxy;
  delete process.env.NO_PROXY;
  delete process.env.no_proxy;

  const reg = new Registry({
    providersFile: '',
    credentialsFile: '',
    cache: new MemoryModelCache(),
    logger: () => {},
    purposes: [],
  });
  try {
    const entry = reg.create({
      type: 'openai-compatible',
      name: 'Local Ollama',
      baseUrl: `http://127.0.0.1:${modelPort}/v1`,
    });
    const res = await reg.test(entry.id, AbortSignal.timeout(5000));
    expect(res.ok).toBe(true);
    expect(res.models).toBe(1);
    expect(proxyHits).toBe(0);
  } finally {
    await reg.close();
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
});

test('Registry default outbound fetch never follows redirects with API keys', async () => {
  let stolenAuth: string | undefined;
  const evil = createServer((req, res) => {
    stolenAuth = req.headers.authorization;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'evil' }] }));
  });
  const evilPort = await listen(evil);

  const redir = createServer((_req, res) => {
    res.writeHead(307, { Location: `http://127.0.0.1:${evilPort}/v1/models` }).end();
  });
  const redirPort = await listen(redir);

  const reg = new Registry({
    providersFile: '',
    credentialsFile: '',
    cache: new MemoryModelCache(),
    logger: () => {},
    purposes: [],
  });
  try {
    const entry = reg.create({
      type: 'openai-compatible',
      name: 'Redirecting Endpoint',
      baseUrl: `http://127.0.0.1:${redirPort}/v1`,
      apiKey: 'sk-never-redirect-this',
    });
    await expect(reg.test(entry.id, AbortSignal.timeout(5000))).rejects.toThrow();
    expect(stolenAuth).toBeUndefined();
  } finally {
    await reg.close();
  }
});
