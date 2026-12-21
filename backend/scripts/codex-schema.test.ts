import { expect, test } from 'bun:test';
import { zstdCompressSync } from 'node:zlib';
import { fetchSchema, schemaFromExports, SCHEMA_FILE } from './codex-schema.ts';
import type { DownloadTransport } from './download.ts';

const text = '{"description":"示例"}';
const bytes = Buffer.from(JSON.stringify({ json_schema: { [SCHEMA_FILE]: text } }));
const archive = zstdCompressSync(bytes);
const lookup = async () => [{ address: '1.1.1.1' }];

test('only a release tag can select the experimental Codex schema', async () => {
  const seen: string[] = [];
  const transport: DownloadTransport = {
    lookup,
    async fetch(url, init) {
      seen.push(url);
      expect(new Headers(init?.headers).get('host')).toBe('raw.githubusercontent.com');
      return new Response(archive);
    },
  };
  await expect(fetchSchema('1.2.3/../../main', transport)).rejects.toThrow('version');
  expect(await fetchSchema('1.2.3', transport)).toBe(text);
  expect(seen).toEqual([
    'https://1.1.1.1/openai/codex/rust-v1.2.3/codex-rs/app-server-protocol/schema/precomputed/app-server-exports-experimental.json.zst',
  ]);
});

test('partial, oversized and redirected exports are rejected before decompression', async () => {
  for (const response of [
    new Response(archive, { status: 206 }),
    new Response(archive, { headers: { 'Content-Length': String((8 << 20) + 1) } }),
    new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/file' } }),
  ]) {
    let requests = 0;
    const fetch = async () => {
      requests++;
      return response;
    };
    await expect(fetchSchema('1.2.3', { lookup, fetch })).rejects.toThrow();
    expect(requests).toBe(1);
  }
});

test('expansion is bounded and malformed UTF-8 cannot silently change a schema string', () => {
  expect(schemaFromExports(archive, bytes.length)).toBe(text);
  expect(() => schemaFromExports(archive, bytes.length - 1)).toThrow();
  const invalid = Buffer.from(bytes);
  invalid[invalid.indexOf('示')] = 0xff;
  expect(() => schemaFromExports(zstdCompressSync(invalid))).toThrow();
  expect(() => schemaFromExports(zstdCompressSync(Buffer.from('{}')))).toThrow(SCHEMA_FILE);
});
