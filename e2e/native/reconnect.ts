// A new authenticated session must open a fresh grant. Only bytes already
// consumed by the client determine where the interrupted download resumes.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { sendHublinkRequest, type StreamOpener } from '../../backend/shared/proto/hublink/bridge.ts';
import { waitForLocal } from './workspace.ts';

export const impaired = process.argv.includes('--impaired');
export const reconnected: Record<string, { bytes: number; offset: number; sha256: string; reconnectMs: number }> = {};

export async function interrupt(link: string, previous: StreamOpener, hub: string, home: string, machine: string, signal: AbortSignal) {
  const host = hub + '.hub.localhost';
  const origin = 'https://' + host;
  const headers: [string, string][] = [
    ['host', host],
    ['origin', origin],
  ];
  const path = new URLSearchParams({ path: join(home, link + '-interrupted.bin') });
  const url = origin + '/api/m/' + machine + '/';
  if (machine === 'local') {
    await waitForLocal((method, route) => sendHublinkRequest(previous, { method, url: origin + route, headers, signal }), signal);
  }
  const source = Buffer.alloc((8 << 20) + 17);
  for (let i = 0; i < source.length; i++) source[i] = (i * 29 + (i >>> 12)) % 251;
  const sent = await sendHublinkRequest(previous, {
    method: 'POST',
    url: url + 'p/files/upload?' + path,
    headers: [...headers, ['content-length', String(source.length)]],
    body: source,
    signal,
  });
  assert.ok(sent.ok);
  await sent.json();
  const file = url + 'file?' + path;
  const r = await sendHublinkRequest(previous, { method: 'GET', url: file, headers, signal });
  assert.equal(r.status, 200);
  const reader = r.body!.getReader();
  // Commit a fixed prefix on both builds, independently of frame sizes.
  const offset = 256 << 10;
  const prefix = Buffer.alloc(offset);
  for (let count = 0; count < offset;) {
    const { value } = await reader.read();
    assert.ok(value?.length);
    const n = Math.min(value.length, offset - count);
    prefix.set(value.subarray(0, n), count);
    count += n;
  }
  const start = performance.now();
  return async (next: StreamOpener) => {
    const reconnectMs = performance.now() - start;
    assert.notEqual(next, previous);
    await reader.cancel().catch(() => {});
    const resumed = await sendHublinkRequest(next, {
      method: 'GET',
      url: file,
      headers: [...headers, ['range', 'bytes=' + offset + '-']],
      signal,
    });
    assert.equal(resumed.status, 206);
    const hash = createHash('sha256')
      .update(prefix)
      .update(new Uint8Array(await resumed.arrayBuffer()))
      .digest('hex');
    assert.equal(hash, createHash('sha256').update(source).digest('hex'));
    reconnected[link] = { bytes: source.length, offset, sha256: hash, reconnectMs };
  };
}
