// Tests for desktop/src/remoteRouter.ts unified stream bridge & bulk lane
// classification (Plan 04 Step 1):
//   - Unified `classifyHttpStreamKind` (and `chooseRequestStreamKind` alias)
//     across file uploads, copy-from, downloads, code-server proxy, and control routes.
//   - Large un-chunked uploads (8 x 3 MiB = 24 MiB) pushed through
//     `sendHublinkRequest` automatically slice at `MAX_BODY_CHUNK` and complete
//     without tripping L1's 16 MiB `CancelCode.OVERFLOW`.
//   - Slow consumer backpressure wires `Inbound` -> `HublinkStreamPort.pause()/resume()`
//     -> `MuxStream.pause()/resume()`, and early 4xx handler responses that never
//     read `req.body` discard/resume cleanly without deadlocking response delivery.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  HublinkStreamPort,
  MAX_BODY_CHUNK,
  classifyHttpStreamKind,
  parseRequestHead,
  serveHublinkRequest,
} from '../../backend/kernel/hublink/bridge';
import {
  acceptServerSession,
  createMemoryTransportPair,
  generateX25519KeyPair,
  HUBLINK_API_VERSION,
  HUBLINK_PROTO_VERSION,
  openClientSession,
  type Hello,
  type HublinkSession,
  type MuxStream,
} from '../../backend/shared/proto/hublink/index';
import { APP_ORIGIN } from './origin';
import { chooseRequestStreamKind, sendHublinkRequest } from './remoteRouter';

async function openSessionPair(onServerStream: (stream: MuxStream) => void): Promise<{ client: HublinkSession; server: HublinkSession }> {
  const { client: cT, server: sT } = createMemoryTransportPair();
  const cKeys = generateX25519KeyPair();
  const sKeys = generateX25519KeyPair();
  const hello: Hello = {
    proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
    api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
    caps: [],
    build: 'test',
  };
  const [server, client] = await Promise.all([
    acceptServerSession(sT, {
      hello,
      staticKeyPair: sKeys,
      lookupDevice: () => ({ status: 'ok', deviceId: 'dev-test' }),
      mux: { onStream: onServerStream },
    }),
    openClientSession(cT, {
      hello,
      staticKeyPair: cKeys,
      serverStaticPubKey: sKeys.publicKey,
    }),
  ]);
  return { client, server };
}

test('classifyHttpStreamKind classifies bulk upload, download, code proxy, and control routes consistently', () => {
  assert.equal(chooseRequestStreamKind, classifyHttpStreamKind);

  const cases: Array<[string, string, 'request' | 'upload' | 'download']> = [
    ['POST', '/api/m/box/upload', 'upload'],
    ['POST', '/api/m/box/upload?name=a.bin&dir=/tmp', 'upload'],
    ['POST', '/api/m/box/copy-from', 'upload'],
    ['POST', '/api/m/box/p/files/upload', 'upload'],
    ['POST', '/api/m/box/p/files/write', 'upload'],
    ['POST', '/api/m/box/p/files/copy-from', 'upload'],
    ['GET', '/api/m/box/download', 'download'],
    ['GET', '/api/m/box/download?path=/tmp/a', 'download'],
    ['GET', '/api/m/box/file', 'download'],
    ['GET', '/api/m/box/file?path=/etc/hosts', 'download'],
    ['GET', '/m/box/code', 'download'],
    ['GET', '/m/box/code/static/app.js', 'download'],
    ['POST', '/m/box/code/upload', 'upload'],
    ['PUT', '/m/box/code/file', 'upload'],
    ['DELETE', '/m/box/code/file', 'request'],
    ['GET', '/api/m/box/code/status', 'request'],
    ['POST', '/api/m/box/code/start', 'request'],
    ['GET', '/api/machines', 'request'],
    ['POST', '/api/m/box/p/files/stat', 'request'],
    ['GET', '/api/m/box/upload', 'request'],
    ['POST', '/api/m/box/download', 'request'],
  ];

  for (const [method, pathname, expected] of cases) {
    assert.equal(classifyHttpStreamKind(method, pathname), expected, `${method} ${pathname}`);
  }
});

test('sendHublinkRequest automatically slices 8 x 3 MiB un-chunked chunks without L1 OVERFLOW', async () => {
  const CHUNK_COUNT = 8;
  const CHUNK_SIZE = 3 * 1024 * 1024; // 3 MiB per un-chunked push -> 24 MiB total (> 16 MiB maxStreamRecvBytes)
  let maxObservedChunk = 0;
  let observedKind = '';

  const { client, server } = await openSessionPair((stream) => {
    observedKind = stream.kind;
    const envelope = JSON.parse(Buffer.from(stream.openPayload).toString('utf8')) as { t: string; head: unknown };
    const head = parseRequestHead(envelope.head);
    assert.ok(head);
    const port = new HublinkStreamPort('server', stream);
    void serveHublinkRequest(port, head, async (req) => {
      const reader = req.body!.getReader();
      let total = 0;
      let checksum = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength > maxObservedChunk) maxObservedChunk = value.byteLength;
        total += value.byteLength;
        checksum = (checksum + value[0] + value[value.byteLength - 1]) & 0xffffffff;
      }
      return Response.json({ total, checksum });
    });
  });

  try {
    let pushed = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pushed >= CHUNK_COUNT) {
          c.close();
          return;
        }
        const buf = new Uint8Array(CHUNK_SIZE);
        buf.fill((pushed + 1) & 0xff);
        pushed++;
        c.enqueue(buf);
      },
    });
    const req = new Request(`${APP_ORIGIN}/api/m/box/upload?name=24mb.bin`, {
      method: 'POST',
      body,
      ...({ duplex: 'half' } as object),
    });
    const res = await sendHublinkRequest(client, req);
    assert.equal(res.status, 200);
    const json = (await res.json()) as { total: number; checksum: number };
    assert.equal(observedKind, 'upload');
    assert.equal(json.total, CHUNK_COUNT * CHUNK_SIZE);
    assert.ok(maxObservedChunk <= MAX_BODY_CHUNK, `expected chunks <= ${MAX_BODY_CHUNK}, got ${maxObservedChunk}`);
    assert.equal(client.mux.closed, false);
  } finally {
    client.close('done');
    server.close('done');
  }
});

test('early rejection of unread bulk POST body discards and resumes stream cleanly without deadlocking response', async () => {
  const { client, server } = await openSessionPair((stream) => {
    const envelope = JSON.parse(Buffer.from(stream.openPayload).toString('utf8')) as { t: string; head: unknown };
    const head = parseRequestHead(envelope.head);
    assert.ok(head);
    const port = new HublinkStreamPort('server', stream);
    void serveHublinkRequest(port, head, async (_req) => {
      // Deliberately reject immediately without reading req.body, while returning
      // a multi-chunk response body that requires client credit frames to flow.
      const respBody = new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < 16; i++) c.enqueue(new Uint8Array(MAX_BODY_CHUNK).fill(i));
          c.close();
        },
      });
      return new Response(respBody, { status: 413 });
    });
  });

  try {
    // Push enough upload chunks to saturate Inbound highWaterMark if unread.
    let pushed = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        if (pushed >= 80) {
          c.close();
          return;
        }
        pushed++;
        c.enqueue(new Uint8Array(MAX_BODY_CHUNK).fill(0xaa));
      },
    });
    const req = new Request(`${APP_ORIGIN}/api/m/box/p/files/upload?name=huge.bin`, {
      method: 'POST',
      body,
      ...({ duplex: 'half' } as object),
    });
    const res = await sendHublinkRequest(client, req);
    assert.equal(res.status, 413);
    const received = new Uint8Array(await res.arrayBuffer());
    assert.equal(received.byteLength, 16 * MAX_BODY_CHUNK);
  } finally {
    client.close('done');
    server.close('done');
  }
});
