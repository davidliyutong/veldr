// Tests for the desktop's use of the shared Hublink stream bridge.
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
  batchedElectronPort,
  classifyHttpStreamKind,
  parseChannelHead,
  parseRequestHead,
  serveHublinkChannel,
  serveHublinkRequest,
  type ElectronPort,
} from '../../backend/shared/proto/hublink/bridge';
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
import { APP_ORIGIN, remoteHubOrigin } from './origin';
import { RemoteWindowRouter, sendHublinkRequest } from './remoteRouter';

async function openSessionPair(
  onServerStream: (stream: MuxStream) => void,
  serverCaps: string[] = [],
  clientCaps: string[] = [],
): Promise<{ client: HublinkSession; server: HublinkSession }> {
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
      hello: { ...hello, caps: serverCaps },
      staticKeyPair: sKeys,
      lookupDevice: () => ({ status: 'ok', deviceId: 'dev-test' }),
      mux: { onStream: onServerStream },
    }),
    openClientSession(cT, {
      hello: { ...hello, caps: clientCaps },
      staticKeyPair: cKeys,
      serverStaticPubKey: sKeys.publicKey,
    }),
  ]);
  return { client, server };
}

test('classifyHttpStreamKind classifies bulk upload, download, code proxy, and control routes consistently', () => {
  const cases: Array<[string, string, 'request' | 'upload' | 'download']> = [
    ['POST', '/api/m/box/upload', 'upload'],
    ['POST', '/api/m/box/upload?name=a.bin&dir=/tmp', 'upload'],
    // A copy exchanges paths and progress with the desktop. Its body stays between machines.
    ['POST', '/api/m/box/copy-from', 'request'],
    ['POST', '/api/m/box/p/files/upload', 'upload'],
    ['POST', '/api/m/box/p/files/write', 'upload'],
    ['POST', '/api/m/box/p/files/copy-from', 'request'],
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

test('a paired desktop only sends protected saves over a session that negotiated the preconditions', async () => {
  const caps = ['save.preconditions', 'save.recreate'];
  for (const offered of [[], caps.slice(0, 1), caps]) {
    const received: string[] = [];
    const { client, server } = await openSessionPair(
      (stream) => {
        const head = parseRequestHead(JSON.parse(Buffer.from(stream.openPayload).toString('utf8')).head);
        assert.ok(head);
        void serveHublinkRequest(new HublinkStreamPort('server', stream), head, async (req) => {
          received.push(await req.text());
          return Response.json({ ok: true });
        });
      },
      offered,
      caps,
    );
    try {
      const send = (path: string, body: string) =>
        sendHublinkRequest(client, new Request(APP_ORIGIN + '/api/m/local/p/' + path, { method: 'POST', body }));
      const staged = JSON.stringify({ expectedMode: '100755', text: 'staged edit' });
      const sent: string[] = [];
      for (const [path, body, supported] of [
        ['files/write?recreate=1&size=4&mtime=12&sha256=' + 'a'.repeat(64), 'text edit', offered.includes('save.recreate')],
        ['git/writeIndex', staged, offered.includes('save.preconditions')],
      ] as const) {
        if (supported) sent.push(body);
        const response = await send(path, body);
        assert.equal(response.status, supported ? 200 : 400);
        assert.deepEqual(await response.json(), supported ? { ok: true } : { error: 'hub_outdated' });
      }
      assert.equal((await send('files/write?new=1', 'new file')).status, 200);
      assert.deepEqual(received, [...sent, 'new file']);
    } finally {
      client.close('done');
      server.close('done');
    }
  }
});

test('RemoteWindowRouter pipes batchedElectronPort channels raw over remote hublink without decoding', async () => {
  const { client, server } = await openSessionPair((stream) => {
    const env = JSON.parse(Buffer.from(stream.openPayload).toString('utf8')) as { t: string; head: unknown };
    const head = parseChannelHead(env.head);
    assert.ok(head);
    void serveHublinkChannel(new HublinkStreamPort('server', stream), head, async (_req, upgrade) =>
      upgrade((ch) => {
        ch.send('远程你好');
        return { message: (d) => ch.send(d) };
      }),
    );
  });

  try {
    const hubId = 'remote-raw';
    const router = new RemoteWindowRouter({
      hubId,
      localHub: {
        request: async () => new Response('ok'),
        connect: async () => assert.fail('unexpected local connect'),
      },
      remote: {
        snapshot: () => ({ state: 'connected', session: client }),
      },
      portOf: () => assert.fail('pre-wrapped batchedElectronPort should not invoke portOf'),
    });

    const posted: unknown[] = [];
    const gotFirst = Promise.withResolvers<void>();
    const fakeEnd: ElectronPort = {
      on() {},
      start() {},
      close() {},
      postMessage(msg) {
        posted.push(msg);
        gotFirst.resolve();
      },
    };
    const origin = remoteHubOrigin(hubId);
    await router.connectChannel({ url: `${origin}/ws`, headers: [] }, batchedElectronPort(fakeEnd));
    await gotFirst.promise;
    const first = posted[0] as { t?: string; b?: Uint8Array };
    assert.equal(first?.t, 'raw');
    assert.ok(first.b instanceof Uint8Array);
  } finally {
    client.close('done');
    server.close('done');
  }
});
