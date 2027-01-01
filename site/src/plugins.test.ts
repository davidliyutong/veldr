import { expect, test } from 'bun:test';
import { generateKeyPairSync, sign } from 'node:crypto';
import { keyId, registryMessage, rootMessage } from '../../backend/shared/plugins/trust';
import { handleSiteRequest } from './worker';
import { pluginPage } from './plugins';
import { DOMAIN } from '../../backend/shared/lib/brand';

test('only a verified release provides searchable pages, metadata and download redirects', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const root = generateKeyPairSync('ed25519');
  const key = root.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const release = publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const signed = {
    type: 'plugin-root',
    version: 1,
    expires: '2099-01-01T00:00:00Z',
    keys: [key],
    threshold: 1,
    release,
    revokedKeys: [],
    revokedDigests: [],
  };
  const roots = [{ signed, signatures: [{ key, signature: sign(null, rootMessage(signed), root.privateKey).toString('base64') }] }];
  const issued = Math.floor(Date.now() / 1000);
  const repo = 'test/project';
  const url = 'https://github.com/' + repo + '/releases/download/v1/sample-1.0.0.zip';
  const raw = Buffer.from(
    JSON.stringify({
      schemaVersion: 2,
      rootVersion: 1,
      version: 1,
      issued,
      expires: issued + 3600,
      plugins: [
        {
          id: 'sample',
          title: { en: '<Test>' },
          version: '1.0.0',
          engines: { host: '^1' },
          entries: ['hub'],
          url,
          size: 256,
          digest: 'abc'.padEnd(64, '0'),
          signer: await keyId(release),
        },
      ],
    }),
  );
  const signature = sign(null, registryMessage(raw), privateKey);
  const env = {
    ASSETS: { fetch: async () => new Response() },
    GITHUB_REPO: repo,
  };
  let valid = false;
  const page = (path: string) =>
    pluginPage(
      new Request('https://' + DOMAIN + '/plugins' + path),
      env,
      (async (input: string) =>
        new Response(
          input.endsWith('roots.json') ? JSON.stringify(roots) : input.endsWith('.sig') ? (valid ? signature : Buffer.alloc(64)) : raw,
        )) as typeof fetch,
      roots,
    );
  expect((await page('')).status).toBe(503);
  expect(await (await page('/roots.json')).json()).toEqual(roots);
  valid = true;
  expect(await (await page('?q=test')).text()).toContain('&lt;Test&gt;');
  const route = (path: string) => handleSiteRequest(new Request('https://' + DOMAIN + '/plugins' + path), env, '', () => page(path));
  const policy = async (path: string) => (await route(path)).headers.get('Content-Security-Policy');
  expect(await policy('?q=test')).toContain("form-action 'self'");
  expect(await policy('/registry.json')).toContain("form-action 'none'");
  expect(await (await page('/sample')).text()).toContain('SHA-256 abc');
  expect(await (await page('/registry.json')).text()).toBe(raw.toString());
  expect((await page('/sample/download/1.0.0')).headers.get('location')).toBe(url);
  expect((await page('/sample/download/0.0.1')).status).toBe(404);
});
