import assert from 'node:assert/strict';
import test from 'node:test';
import { Duplex, PassThrough } from 'node:stream';
import { connect as netConnect, type Socket } from 'node:net';
import {
  CancelCode,
  Multiplexer,
  createMemoryTransportPair,
  type CancelCodeValue,
  type MuxStream,
} from '../../../backend/shared/proto/hublink/index';
import { listenLocalLoopback, pipeSocketAndStream, RemoteForwardEntry } from './loopback';

/** Creates an in-memory half-open-capable Socket stand-in backed by separate
 * readable and writable streams so tests can drive bidirectional EOF,
 * backpressure, and errors deterministically without real OS sockets. */
function fakeSocket(opts?: { writableHighWaterMark?: number; onWrite?: (chunk: Buffer, cb: (err?: Error | null) => void) => void }) {
  const fromClient = new PassThrough();
  const received: Buffer[] = [];
  let clientEnded = false;
  let endResolve!: () => void;
  const writeEnded = new Promise<void>((r) => (endResolve = r));

  const sock = new Duplex({
    allowHalfOpen: true,
    writableHighWaterMark: opts?.writableHighWaterMark,
    read() {
      // Pushed from fromClient below.
    },
    write(chunk, _enc, cb) {
      const buf = Buffer.from(chunk);
      received.push(buf);
      if (opts?.onWrite) opts.onWrite(buf, cb);
      else cb();
    },
    final(cb) {
      clientEnded = true;
      endResolve();
      cb();
    },
  });

  fromClient.on('data', (chunk) => sock.push(chunk));
  fromClient.on('end', () => sock.push(null));

  return {
    sock: sock as unknown as Socket,
    fromClient,
    received,
    writeEnded,
    isWriteEnded: () => clientEnded,
  };
}

function setupPipe(opts?: { initialStreamWindow?: number }) {
  const { client, server } = createMemoryTransportPair();
  let peerStream!: MuxStream;
  const sMux = new Multiplexer(server, {
    role: 'responder',
    initialStreamWindow: opts?.initialStreamWindow,
    onStream: (st) => (peerStream = st),
  });
  const cMux = new Multiplexer(client, {
    role: 'initiator',
    initialStreamWindow: opts?.initialStreamWindow,
  });
  const entry = new RemoteForwardEntry({ hubId: 'hub-1', deviceId: 'dev-1', m: 'box', port: 3000 }, { local: 3000, servers: [] }, 1_000, {
    mode: 'auto',
  });
  const stream = cMux.openStream({ kind: 'forward', payload: Buffer.from(JSON.stringify({ t: 'forward', m: 'box', port: 3000 })) });
  entry.streams.add(stream);
  return {
    entry,
    stream,
    getPeer: () => peerStream,
    close: () => {
      entry.end('test');
      cMux.close();
      sMux.close();
    },
  };
}

const waitFor = async (cond: () => boolean, limit = 50): Promise<void> => {
  for (let i = 0; i < limit; i++) {
    if (cond()) return;
    await new Promise((r) => setImmediate(r));
  }
  assert.fail('condition did not become true');
};

test('listenLocalLoopback and pipeSocketAndStream preserve local-first half-close without cancelling stream', async () => {
  const listening = await listenLocalLoopback(0);
  const { client: cTrans, server: sTrans } = createMemoryTransportPair();
  let peerStream!: MuxStream;
  const sMux = new Multiplexer(sTrans, {
    role: 'responder',
    onStream: (st) => (peerStream = st),
  });
  const cMux = new Multiplexer(cTrans, { role: 'initiator' });
  const entry = new RemoteForwardEntry({ hubId: 'hub-1', deviceId: 'dev-1', m: 'box', port: 3000 }, listening, 1_000, {
    mode: 'auto',
  });
  const stream = cMux.openStream({ kind: 'forward', payload: Buffer.from(JSON.stringify({ t: 'forward', m: 'box', port: 3000 })) });
  entry.streams.add(stream);

  let clientSock: Socket | undefined;
  let serverSock: Socket | undefined;
  try {
    await waitFor(() => !!peerStream);
    const peer = peerStream;

    const peerGot: Buffer[] = [];
    let peerEndedResolve!: () => void;
    const peerEnded = new Promise<void>((r) => (peerEndedResolve = r));
    const peerCancels: Array<[CancelCodeValue, string]> = [];
    peer.onMessage((m) => peerGot.push(Buffer.from(m)));
    peer.onEnd(() => peerEndedResolve());
    peer.onCancel((c, r) => peerCancels.push([c, r]));

    let now = 2_000;
    let autoUsed = 0;
    let serverClosed!: Promise<void>;
    let acceptedResolve!: () => void;
    const accepted = new Promise<void>((r) => (acceptedResolve = r));
    for (const srv of listening.servers) {
      srv.once('connection', (sock) => {
        serverSock = sock;
        entry.sockets.add(sock);
        serverClosed = new Promise<void>((r) =>
          sock.once('close', () => {
            entry.sockets.delete(sock);
            r();
          }),
        );
        pipeSocketAndStream(entry, sock, stream, {
          now: () => now,
          useEveryMs: 500,
          onAutoUsed: () => autoUsed++,
        });
        acceptedResolve();
      });
    }

    clientSock = netConnect({ host: '127.0.0.1', port: listening.local });
    const clientResponse = new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      clientSock!.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      clientSock!.once('end', () => resolve(Buffer.concat(chunks)));
      clientSock!.once('error', reject);
    });

    await accepted;

    // Local client sends request and half-closes first.
    clientSock.end(Buffer.from('request-body'));
    await peerEnded;
    assert.equal(Buffer.concat(peerGot).toString(), 'request-body');
    assert.equal(entry.streams.has(stream), true);
    assert.equal(serverSock!.writableEnded, false);
    assert.equal(serverSock!.destroyed, false);

    // Remote peer replies after local EOF, then closes cleanly without truncating buffered data.
    now = 3_000;
    const response = Buffer.concat([Buffer.from('response-head:'), Buffer.alloc(32 * 1024, 0x61), Buffer.from(':response-tail')]);
    await peer.send(response, { fin: true });

    const got = await clientResponse;
    await serverClosed;

    assert.equal(Buffer.compare(got, response), 0);
    assert.equal(entry.streams.has(stream), false);
    assert.equal(serverSock!.destroyed, true);
    assert.deepEqual(peerCancels, []);
    assert.ok(autoUsed >= 2);
  } finally {
    clientSock?.destroy();
    serverSock?.destroy();
    entry.end('test');
    for (const srv of listening.servers) {
      try {
        srv.close();
      } catch {
        // ignore
      }
    }
    cMux.close();
    sMux.close();
  }
});

test('pipeSocketAndStream preserves remote-first half-close without cancelling stream', async (t) => {
  const ctx = setupPipe();
  t.after(() => ctx.close());
  await waitFor(() => !!ctx.getPeer());
  const peer = ctx.getPeer();

  const peerGot: Buffer[] = [];
  let peerEnded = false;
  const peerCancels: Array<[CancelCodeValue, string]> = [];
  peer.onMessage((m) => peerGot.push(Buffer.from(m)));
  peer.onEnd(() => (peerEnded = true));
  peer.onCancel((c, r) => peerCancels.push([c, r]));

  const fs = fakeSocket();
  pipeSocketAndStream(ctx.entry, fs.sock, ctx.stream, {
    now: () => 2_000,
    useEveryMs: 1_000,
    onAutoUsed: () => {},
  });

  // Remote peer sends banner and closes its send side first.
  await peer.send(Buffer.from('hello'), { fin: true });
  await fs.writeEnded;
  assert.equal(Buffer.concat(fs.received).toString(), 'hello');
  assert.equal(ctx.entry.streams.has(ctx.stream), true);

  // Local socket continues writing afterwards and ends cleanly.
  fs.fromClient.end(Buffer.from('bye'));
  await waitFor(() => peerEnded && !ctx.entry.streams.has(ctx.stream));
  assert.equal(Buffer.concat(peerGot).toString(), 'bye');
  assert.deepEqual(peerCancels, []);
});

test('pipeSocketAndStream applies socket write backpressure (pause/drain) and 32 KiB inbound chunking', async (t) => {
  const ctx = setupPipe({ initialStreamWindow: 64 * 1024 });
  t.after(() => ctx.close());
  await waitFor(() => !!ctx.getPeer());
  const peer = ctx.getPeer();

  let holdWrite: (() => void) | undefined;
  const fs = fakeSocket({
    writableHighWaterMark: 16,
    onWrite(_chunk, cb) {
      if (!holdWrite) {
        holdWrite = () => cb();
        return;
      }
      cb();
    },
  });

  let pauses = 0;
  let resumes = 0;
  const origPause = ctx.stream.pause.bind(ctx.stream);
  const origResume = ctx.stream.resume.bind(ctx.stream);
  ctx.stream.pause = (bypass) => {
    pauses++;
    origPause(bypass);
  };
  ctx.stream.resume = () => {
    resumes++;
    origResume();
  };

  const peerChunkSizes: number[] = [];
  let peerEnded = false;
  peer.onMessage((m) => peerChunkSizes.push(m.byteLength));
  peer.onEnd(() => (peerEnded = true));

  pipeSocketAndStream(ctx.entry, fs.sock, ctx.stream, {
    now: () => 2_000,
    useEveryMs: 1_000,
    onAutoUsed: () => {},
  });

  // Push > highWaterMark from remote -> triggers stream.pause() until drain.
  await peer.send(Buffer.alloc(100, 1));
  await peer.send(Buffer.alloc(100, 2), { fin: true });
  await waitFor(() => pauses >= 1);
  assert.equal(resumes, 0);
  holdWrite!();

  // Push 80 KiB from local socket -> chunked into <= 32 KiB slices.
  fs.fromClient.end(Buffer.alloc(80 * 1024, 3));
  await waitFor(() => peerEnded && !ctx.entry.streams.has(ctx.stream));

  assert.ok(resumes >= 1);
  assert.equal(Buffer.concat(fs.received).byteLength, 200);
  assert.deepEqual(peerChunkSizes, [32 * 1024, 32 * 1024, 16 * 1024]);
});

test('pipeSocketAndStream cancels stream once on socket error or abrupt close before local EOF', async (t) => {
  // 1. Socket error cancels stream and removes from entry.streams.
  const c1 = setupPipe();
  t.after(() => c1.close());
  await waitFor(() => !!c1.getPeer());
  const peer1 = c1.getPeer();
  const cancels1: Array<[CancelCodeValue, string]> = [];
  peer1.onCancel((code, reason) => cancels1.push([code, reason]));

  const fs1 = fakeSocket();
  pipeSocketAndStream(c1.entry, fs1.sock, c1.stream, {
    now: () => 2_000,
    useEveryMs: 1_000,
    onAutoUsed: () => {},
  });
  fs1.sock.emit('error', new Error('ECONNRESET'));
  await waitFor(() => cancels1.length === 1 && !c1.entry.streams.has(c1.stream));
  assert.deepEqual(cancels1, [[CancelCode.CANCELLED, 'socket error']]);

  // 2. Remote cancel destroys local socket without echoing CANCEL.
  const c2 = setupPipe();
  t.after(() => c2.close());
  await waitFor(() => !!c2.getPeer());
  const peer2 = c2.getPeer();
  const fs2 = fakeSocket();
  pipeSocketAndStream(c2.entry, fs2.sock, c2.stream, {
    now: () => 2_000,
    useEveryMs: 1_000,
    onAutoUsed: () => {},
  });
  peer2.cancel(CancelCode.REFUSED, 'remote_closed');
  await waitFor(() => fs2.sock.destroyed && !c2.entry.streams.has(c2.stream));
});
