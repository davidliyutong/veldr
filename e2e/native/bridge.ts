// One real installed desktop core, including its Node. The UI and shell do
// not need to run to exercise the desktop wire, file grants and receipts.
import { replace, waitForLocal } from './workspace.ts';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { smokeDesktop, type DesktopProbe } from '../../backend/scripts/desktop-smoke.ts';

const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const check: DesktopProbe = async (home, request, signal, _channel, core) => {
  async function success(...args: Parameters<typeof request>) {
    const response = await request(...args);
    if (!response.ok) throw Error(`${args[0]} ${args[1].split('?')[0]} ${response.status}: ${(await response.text()).slice(0, 300)}`);
    return response;
  }
  await waitForLocal(request, signal);
  const file = join(home, 'first.bin'),
    copy = join(home, 'copy.bin'),
    partial = join(home, 'interrupted.bin');
  const source = Buffer.alloc((9 << 20) + 113);
  for (let i = 0; i < source.length; i++) source[i] = (i * 17 + (i >> 16)) % 251;
  const expected = hash(source);
  const path = '/api/m/local/';
  const upload = (name: string) => path + 'p/files/upload?' + new URLSearchParams({ path: name });
  const download = path + 'file?' + new URLSearchParams({ path: file });
  const empty = join(home, 'empty');
  await (await success('POST', upload(empty), undefined, [['content-length', '0']])).json();
  assert.equal(readFileSync(empty).length, 0);
  const lease = 'lost-receipt-1';
  const write = await success('POST', upload(file) + '&uploadId=' + lease, source, [['content-length', String(source.length)]]);
  await write.json();
  assert.equal(hash(readFileSync(file)), expected);
  let uploaded = source.length;
  const get = await success('GET', download);
  if (process.argv.includes('--replace')) {
    const input = get.body!.getReader();
    const first = await input.read();
    assert.ok(first.value?.length);
    const received = createHash('sha256').update(first.value!);
    // Hold a leased writer and a download across the very same crash.
    // The native writer has no HTTP handler to acknowledge its commit.
    const target = join(home, 'in-flight.bin');
    const id = 'in-flight-upload';
    let writer!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        writer = c;
        writer.enqueue(source.subarray(0, 65536));
      },
    });
    const result = request('POST', upload(target) + '&uploadId=' + id, body, [['content-length', String(source.length)]]).then(
      (res) => res.status,
      (error) => String(error),
    );
    while ((await core.report()).traffic.uploads! < uploaded + 65536) await delay(50, undefined, { signal });
    const dial = await replace(core);
    writer.enqueue(source.subarray(65536));
    writer.close();
    for (;;) {
      const chunk = await input.read();
      if (chunk.done) break;
      received.update(chunk.value);
    }
    assert.equal(received.digest('hex'), expected);
    // Existing native grants stay usable before the machine's new manifest
    // is ready. A fresh request needs the new business binding.
    await waitForLocal(request, signal);
    assert.match(String(await result), /workspace_restarting|closed|interrupted/);
    const recovered = (await (await success('GET', path + 'p/files/uploads/' + id)).json()) as { commit?: unknown };
    assert.deepEqual(recovered.commit, { state: 'committed', path: target });
    assert.equal(hash(readFileSync(target)), expected);
    uploaded += source.length;
    assert.equal((await core.report()).machines, 1);
    process.kill(dial, 0);
  } else assert.equal(hash(new Uint8Array(await get.arrayBuffer())), expected);
  const committed = (await (await success('GET', path + 'p/files/uploads/' + lease)).json()) as { commit?: unknown };
  assert.deepEqual(committed.commit, { state: 'committed', path: file });
  const range = await success('GET', download, undefined, [['range', 'bytes=17-524312']]);
  assert.equal(range.status, 206);
  assert.equal(hash(new Uint8Array(await range.arrayBuffer())), hash(source.subarray(17, 524313)));
  const copied = await success(
    'POST',
    path + 'p/files/copy-from',
    Buffer.from(JSON.stringify({ from: 'local', fromPath: file, path: copy })),
    [['content-type', 'application/json']],
  );
  const events = (await copied.text())
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(events.at(-1).t, 'done', JSON.stringify(events.at(-1)));
  assert.equal(events.filter((e) => e.t === 'sent').length, 1);
  assert.equal(hash(readFileSync(copy)), expected);
  // Once the native writer owns the body, truncation cancels the stream.
  await assert.rejects(request('POST', upload(partial), source.subarray(0, 37), [['content-length', String(source.length)]]), {
    code: 'closed',
    message: /transfer_failed/,
  });
  assert.equal(existsSync(partial), false);
  const conflict = await request('POST', path + 'p/files/write?' + new URLSearchParams({ path: file, new: '1' }), source.subarray(0, 123));
  assert.equal(conflict.status, 409);
  await conflict.text();
  assert.equal(hash(readFileSync(file)), expected);
  const { traffic } = await core.report();
  console.log(JSON.stringify(traffic));
  assert.equal(traffic.uploads, uploaded + 37);
  assert.equal(traffic.copies, source.length);
  assert.equal(traffic.downloads, source.length + 524296);
  assert.equal(traffic.workspaceChunks, 0);
  console.log(
    JSON.stringify({
      bytes: source.length,
      sha256: expected,
      range: 524296,
      copy: true,
      truncated: 'transfer_failed',
      conflict: conflict.status,
    }),
  );
};
if (import.meta.main) {
  if (!process.argv[2]) throw Error('missing core');
  await smokeDesktop(process.argv[2], undefined, check);
}
