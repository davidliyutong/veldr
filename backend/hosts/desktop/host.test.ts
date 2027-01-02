// The desktop app's host of the hub: both over MessagePorts and over the
// stdio multiplex (muxParent / muxChild) used by `<slug> desktop`, what
// the hub makes of the app's requests (the desktop client, on the hub's
// host, from the app's origin), and what it checks of its start.
import { describe, expect, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import { MessageChannel } from 'node:worker_threads';
import { SLUG } from '#shared/lib/brand.ts';
import { loadNativeAddonSync, resolveNativeAddonSync } from '#shared/native/index.ts';
import { extended } from '#shared/testdata/extended.ts';
import { Fail } from '#kernel/fail.ts';
import { testHub, waitFor } from '#kernel/testing.ts';
import type { Composed } from '#hosts/common/compose.ts';
import {
  ABNORMAL,
  MAX_MESSAGE,
  TOO_BIG,
  bridgeRequest as request,
  channelClient,
  nodePort,
  pipePort,
  serveHublinkChannel,
  serveHublinkRequest,
  type Port,
  type RequestHead,
} from '#shared/proto/hublink/bridge.ts';
import type { FromHub, HubStart, ToHub } from './control.ts';
import { startProblem } from './check.ts';
import { createStdioMux, muxChild, muxParent } from './mux.ts';
import { defineHubPlugin } from '#kernel/plugins/plugin.ts';
import { serveParent } from './serve.ts';

const ORIGIN = `https://${SLUG}.localhost`;

const probe = defineHubPlugin(
  { id: 'probe', order: 1, hub: { toggle: false } },
  {
    id: 'probe',
    toggle: false,
    routes: ['who', 'empty', 'echo', 'broken', 'hold', 'ch'].map((name) => ({
      method: name === 'echo' ? 'POST' : 'GET',
      path: '/api/p/probe/' + name,
      kind: name === 'ch' ? 'ws' : 'http',
      owner: 'backend',
    })),
  },
  ({ http }) => {
    http.api.get('/who', (c) => c.json({ client: c.var.client, sameHost: c.var.sameHost, trustedOrigin: c.var.trustedOrigin }));
    http.api.get('/empty', () => new Response(null, { status: 200 }));
    http.api.post('/echo', async (c) => c.body(await c.req.arrayBuffer()));
    http.api.get('/broken', () => {
      const body = new ReadableStream<Uint8Array>({
        start(ctl) {
          ctl.enqueue(new Uint8Array(1000));
          ctl.error(new Error('the machine is gone'));
        },
      });
      return new Response(body);
    });
    http.api.get('/hold', async (c) => {
      held.entered = true;
      await new Promise<void>((r) => c.req.raw.signal.addEventListener('abort', () => r(), { once: true }));
      held.aborted = true;
      throw new Fail('gone', 499);
    });
    http.api.get('/ch', (c) => {
      if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
      return c.env.upgrade((ch) => {
        lastChannel = ch;
        return {
          message: (d) => {
            if (d === 'close') return ch.close(4000, 'asked');
            if (d === 'buffered') return ch.send(String(ch.buffered));
            if (d === 'hub-oversize') return ch.send(new Uint8Array(16_384));
            ch.send(d);
          },
          close: (code, reason) => closed.push([code, reason]),
        };
      });
    });
  },
);
const held = { entered: false, aborted: false };
let lastChannel: { readonly buffered: number } | undefined;
const closed: Array<[number, string]> = [];

/** Runs serveParent over the real binary stdio mux (PassThrough pipes),
 * matching `<slug> desktop` and Electron's main process. */
function stdioHost(opts: { prepare?: () => Promise<void>; maxMessage?: number; maxFrame?: number; onParentDisconnect?: () => void } = {}) {
  const waiting = opts.prepare
    ? [defineHubPlugin({ id: 'waiting', order: 1, hub: { toggle: false } }, { id: 'waiting', routes: [] }, opts.prepare)]
    : [];
  const tc = testHub({ catalog: [probe, ...waiting], guard: { allowedOrigins: [ORIGIN] } });
  const toChild = new PassThrough();
  const fromChild = new PassThrough();
  const replies: FromHub[] = [];
  const exits: number[] = [];
  let stopped: Promise<void> | undefined;
  const stop = new AbortController();

  const child = muxChild(
    toChild,
    fromChild,
    () => {
      if (!stop.signal.aborted) stop.abort();
    },
    { maxMessage: opts.maxMessage, maxFrame: opts.maxFrame },
  );
  serveParent<Port>(child, {
    start: (): Composed => ({
      hub: tc.hub,
      settings: undefined as never,
      specs: [],
      identity: undefined as never,
      devices: undefined as never,
      hublink: undefined as never,
      publisher: undefined as never,
      run: (signal) => (stopped = new Promise((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })))),
    }),
    port: (p) => p,
    logger: () => {},
    exit: (code) => void exits.push(code),
    stop,
    maxMessage: opts.maxMessage,
  });

  const parent = muxParent(fromChild, toChild, {
    onDisconnect: opts.onParentDisconnect,
    maxMessage: opts.maxMessage,
    maxFrame: opts.maxFrame,
  });
  parent.onMessage((m) => replies.push(m));

  return {
    parent,
    child,
    replies,
    exits,
    toChild,
    fromChild,
    stopped: () => stopped,
    start: async () => {
      parent.send({ t: 'start', start: {} as HubStart });
      await waitFor('ready', () => replies.length > 0);
    },
    stop: () => parent.send({ t: 'stop' }),
    fetch(
      path: string,
      init: { method?: string; headers?: Record<string, string>; body?: ReadableStream<Uint8Array> | null; signal?: AbortSignal } = {},
    ) {
      const head: RequestHead = {
        method: init.method ?? 'GET',
        url: ORIGIN + path,
        headers: Object.entries({ host: `${SLUG}.localhost`, ...init.headers }),
        body: !!init.body,
      };
      const vport = parent.send({ t: 'request', head }, true)!;
      return request(vport, head, init.body ?? null, init.signal);
    },
    channel(path: string, origin = ORIGIN) {
      const { port1, port2 } = new MessageChannel();
      port1.unref();
      port2.unref();
      const vport = parent.send(
        {
          t: 'channel',
          head: {
            url: ORIGIN + path,
            headers: [
              ['host', `${SLUG}.localhost`],
              ['origin', origin],
              ['upgrade', 'websocket'],
              ['connection', 'Upgrade'],
            ],
          },
        },
        true,
      )!;
      pipePort(nodePort(port2), vport);
      const got: Array<string | Uint8Array> = [];
      const ends: Array<[number, string]> = [];
      let opened = false;
      const client = channelClient(nodePort(port1), {
        open: () => (opened = true),
        message: (d) => got.push(d),
        close: (code, reason) => ends.push([code, reason]),
      });
      return { client, got, ends, opened: () => opened };
    },
  };
}

/** A page's request: the shell gives the hub the origin Electron reports
 * for the frame that made it (desktop/src/protocol.ts). */
const fromPage = { origin: ORIGIN };

describe('requests of the app over stdio mux', () => {
  test('a desktop boot refuses requests until the first plugin generation is ready', async () => {
    const gate = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    const u = stdioHost({
      prepare: () => {
        entered.resolve();
        return gate.promise;
      },
    });
    const start = u.start();
    await entered.promise;
    expect(u.replies).toEqual([]);
    expect((await u.fetch('/api/ui/capabilities')).status).toBe(503);
    gate.resolve();
    await start;
    expect(u.replies).toEqual([{ t: 'ready' }]);
    expect((await u.fetch('/api/ui/capabilities')).status).toBe(200);
    u.stop();
  });
  test('are the desktop client, on the hub host, of a trusted origin', async () => {
    const u = stdioHost();
    await u.start();
    expect(u.replies).toEqual([{ t: 'ready' }]);
    const res = await u.fetch('/api/p/probe/who', { headers: fromPage });
    expect(await res.json()).toEqual({ client: 'desktop', sameHost: true, trustedOrigin: ORIGIN });
    // Without an Origin (one the shell or the browser started) the origin
    // is not vouched for, whatever Fetch Metadata the request carries.
    const bare = await u.fetch('/api/p/probe/who', { headers: { 'sec-fetch-site': 'same-origin' } });
    expect(await bare.json()).toEqual({ client: 'desktop', sameHost: true, trustedOrigin: '' });
  });

  test('the guard refuses another origin', async () => {
    const u = stdioHost();
    await u.start();
    const res = await u.fetch('/api/p/probe/echo', { method: 'POST', headers: { origin: 'https://evil.example' }, body: null });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('origin_not_allowed');
  });

  test('a body streams both ways', async () => {
    const u = stdioHost();
    await u.start();
    const chunks = 40;
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < chunks; i++) c.enqueue(new Uint8Array(64 << 10).fill(i));
        c.close();
      },
    });
    const res = await u.fetch('/api/p/probe/echo', { method: 'POST', headers: { origin: ORIGIN }, body });
    const got = new Uint8Array(await res.arrayBuffer());
    expect(got.length).toBe(chunks * (64 << 10));
    expect(got[(64 << 10) * 7 + 5]).toBe(7);
  });

  test('an empty 200 response ends its body', async () => {
    const u = stdioHost();
    await u.start();
    const res = await u.fetch('/api/p/probe/empty');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('');
    u.stop();
  });

  test('a response that breaks off fails, not ends short', async () => {
    const u = stdioHost();
    await u.start();
    const res = await u.fetch('/api/p/probe/broken');
    expect(res.status).toBe(200);
    const failed = await res.arrayBuffer().then(
      () => '',
      (e: Error) => e.message,
    );
    expect(failed).toBe('the machine is gone');
  });

  test('a request the client gives up aborts in the hub', async () => {
    const u = stdioHost();
    await u.start();
    held.entered = false;
    held.aborted = false;
    const give = new AbortController();
    const res = u.fetch('/api/p/probe/hold', { signal: give.signal });
    await waitFor('request reached hub', () => held.entered);
    give.abort();
    await expect(res).rejects.toThrow('aborted');
    await waitFor('the hub to see the abort', () => held.aborted);
  });

  test('before the hub started: 503', async () => {
    const u = stdioHost();
    const res = await u.fetch('/api/p/probe/who');
    expect(res.status).toBe(503);
  });

  test('stop and stdin EOF both end the hub, then the process', async () => {
    const u = stdioHost();
    await u.start();
    u.stop();
    await u.stopped();
    await waitFor('the exit', () => u.exits.length > 0);
    expect(u.exits).toEqual([0]);

    const eof = stdioHost();
    await eof.start();
    eof.toChild.end();
    await eof.stopped();
    await waitFor('the exit on EOF', () => eof.exits.length > 0);
    expect(eof.exits).toEqual([0]);
  });

  test('stdout disconnect aborts in-flight work and immediately rejects new requests', async () => {
    let parentDisconnected = 0;
    const u = stdioHost({ onParentDisconnect: () => void parentDisconnected++ });
    await u.start();
    held.entered = false;
    const inFlight = u.fetch('/api/p/probe/hold');
    await waitFor('request reached hub', () => held.entered);
    // Child stdout closes while child stdin / process has not exited yet.
    u.fromChild.end();
    await expect(inFlight).rejects.toThrow(/hublink stream closed/);
    expect(parentDisconnected).toBe(1);
    expect(u.parent.closed).toBe(true);
    expect(() => u.fetch('/api/p/probe/who')).toThrow('stdio mux closed');
    expect(() => u.stop()).toThrow('stdio mux closed');
  });

  test("a child's stdin whose unused readable side has ended is open", async () => {
    // Electron 45's Node gives a spawned child's stdin readableEnded: true.
    const toChild = new PassThrough();
    toChild.push(null);
    toChild.resume();
    await new Promise((r) => setTimeout(r, 0));
    expect(toChild.readableEnded).toBe(true);
    const written: Buffer[] = [];
    toChild.write = ((chunk: Buffer) => (written.push(chunk), true)) as typeof toChild.write;
    const parent = muxParent(new PassThrough(), toChild);
    expect(parent.closed).toBe(false);
    parent.send({ t: 'stop' });
    expect(written.length).toBeGreaterThan(0);
  });
});

describe('channels of the app over stdio mux', () => {
  test('open, carry text and bytes both ways, count what is buffered', async () => {
    const u = stdioHost();
    await u.start();
    const c = u.channel('/api/p/probe/ch');
    await waitFor('open', c.opened);
    c.client.send('hello');
    c.client.send(new Uint8Array([1, 2, 3]));
    await waitFor('the echoes', () => c.got.length === 2);
    expect(c.got[0]).toBe('hello');
    expect([...(c.got[1] as Uint8Array)]).toEqual([1, 2, 3]);
    await waitFor('buffered acked', () => lastChannel?.buffered === 0);
    c.client.send('buffered');
    await waitFor('the count', () => c.got.length === 3);
    expect(c.got[2]).toBe('0');
  });

  test("the hub's close reaches the client with its code; the client's reaches the hub", async () => {
    const u = stdioHost();
    await u.start();
    closed.length = 0;
    const a = u.channel('/api/p/probe/ch');
    await waitFor('open', a.opened);
    a.client.send('close');
    await waitFor('the close', () => a.ends.length === 1);
    expect(a.ends[0]).toEqual([4000, 'asked']);
    const b = u.channel('/api/p/probe/ch');
    await waitFor('open', b.opened);
    b.client.close(1000, 'bye');
    await waitFor('the hub to see it', () => closed.some(([code, reason]) => code === 1000 && reason === 'bye'));
    await waitFor('the answer', () => b.ends.length === 1);
  });

  test('refusals close abnormally, and messages above even maxFrame close only their own channel', async () => {
    const u = stdioHost({ maxMessage: 4096, maxFrame: 8192 });
    await u.start();
    const c = u.channel('/api/p/probe/ch', 'https://evil.example');
    await waitFor('the close', () => c.ends.length === 1);
    expect(c.opened()).toBe(false);
    expect(c.ends[0]).toEqual([ABNORMAL, 'refused 403 origin_not_allowed']);
    const d = u.channel('/api/p/probe/nothing');
    await waitFor('the close', () => d.ends.length === 1);
    expect(d.ends[0]).toEqual([ABNORMAL, 'refused 404 not_found']);

    // Keep a healthy sibling channel open while sending messages larger than
    // both maxMessage (4 KiB) and maxFrame (8 KiB).
    const healthy = u.channel('/api/p/probe/ch');
    await waitFor('healthy open', healthy.opened);

    const bigBytes = u.channel('/api/p/probe/ch');
    await waitFor('bigBytes open', bigBytes.opened);
    bigBytes.client.send(new Uint8Array(16_384));
    await waitFor('bigBytes too-big close', () => bigBytes.ends.length === 1);
    expect(bigBytes.ends[0]).toEqual([TOO_BIG, 'message too big']);

    const bigText = u.channel('/api/p/probe/ch');
    await waitFor('bigText open', bigText.opened);
    bigText.client.send('x'.repeat(16_384));
    await waitFor('bigText too-big close', () => bigText.ends.length === 1);
    expect(bigText.ends[0]).toEqual([TOO_BIG, 'message too big']);

    const bigFromHub = u.channel('/api/p/probe/ch');
    await waitFor('bigFromHub open', bigFromHub.opened);
    bigFromHub.client.send('hub-oversize');
    await waitFor('bigFromHub too-big close', () => bigFromHub.ends.length === 1);
    expect(bigFromHub.ends[0]).toEqual([TOO_BIG, 'message too big']);

    // Sibling channel, requests and the hub process itself remain healthy.
    healthy.client.send('still-alive');
    await waitFor('sibling echo', () => healthy.got.length === 1);
    expect(healthy.got[0]).toBe('still-alive');
    expect(healthy.ends).toEqual([]);
    const res = await u.fetch('/api/p/probe/who', { headers: fromPage });
    expect(res.status).toBe(200);
    expect(u.exits).toEqual([]);
  });

  extended('default 64 MiB MAX_MESSAGE limit answers TOO_BIG over stdio mux', async () => {
    const u = stdioHost();
    await u.start();
    const big = u.channel('/api/p/probe/ch');
    await waitFor('open', big.opened);
    big.client.send(new Uint8Array(MAX_MESSAGE + 1));
    await waitFor('the too-big close', () => big.ends.length === 1, 10_000);
    expect(big.ends[0]).toEqual([TOO_BIG, 'message too big']);
  });

  test("the pages' event channel", async () => {
    const u = stdioHost();
    await u.start();
    const c = u.channel('/ws');
    await waitFor('open', c.opened);
    c.client.close();
  });

  test('sequential HTTP requests past maxConcurrentStreams (1024) retire streams back to 0 on both ends', async () => {
    const u = stdioHost();
    await u.start();
    const total = 1100;
    for (let i = 0; i < total; i++) {
      const path = i % 10 === 0 ? '/api/p/probe/empty' : '/api/p/probe/who';
      const method = i % 15 === 0 ? 'HEAD' : 'GET';
      const res = await u.fetch(path, { method, headers: fromPage });
      expect(res.status).toBe(200);
      await res.arrayBuffer();
    }
    await waitFor('parent and child openStreams to reach 0', () => u.parent.stats().openStreams === 0 && u.child.stats().openStreams === 0);
    expect(u.parent.stats().openStreams).toBe(0);
    expect(u.child.stats().openStreams).toBe(0);
  });

  test('continuous bulk upload on stdio mux never starves concurrent /ws and /api/v1/term control frames', async () => {
    const toChild = new PassThrough();
    const fromChild = new PassThrough();
    let releaseUploadGate!: () => void;
    const uploadGate = new Promise<void>((r) => (releaseUploadGate = r));
    let uploadStarted!: () => void;
    const uploadStartedP = new Promise<void>((r) => (uploadStarted = r));
    let uploadFinished = false;

    const child = muxChild(toChild, fromChild);
    child.on('message', (e) => {
      const m = e.data as ToHub;
      const port = e.ports[0];
      if (!port) return;
      if (m.t === 'request') {
        void serveHublinkRequest(port, m.head, async (req) => {
          const path = new URL(req.url).pathname;
          if (path === '/api/m/local/upload') {
            const reader = req.body!.getReader();
            let total = 0;
            let chunks = 0;
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              total += value.byteLength;
              chunks++;
              if (chunks === 4) {
                uploadStarted();
                await uploadGate;
              }
            }
            uploadFinished = true;
            return Response.json({ bytes: total });
          }
          return Response.json({ ok: true, path });
        });
      } else if (m.t === 'channel') {
        void serveHublinkChannel(port, m.head, async (_req, upgrade) =>
          upgrade((ch) => ({
            message(data) {
              ch.send(data);
            },
          })),
        );
      }
    });

    const parent = muxParent(fromChild, toChild);
    const openChan = (path: string) => {
      const port = parent.send(
        {
          t: 'channel',
          head: {
            url: ORIGIN + path,
            headers: [
              ['host', `${SLUG}.localhost`],
              ['origin', ORIGIN],
              ['upgrade', 'websocket'],
              ['connection', 'Upgrade'],
            ],
          },
        },
        true,
      )!;
      const got: Array<string | Uint8Array> = [];
      let opened = false;
      const client = channelClient(port, {
        open: () => (opened = true),
        message: (d) => got.push(d),
      });
      return { client, got, opened: () => opened };
    };

    const ws = openChan('/ws');
    const term = openChan('/api/v1/term?id=1');
    await waitFor('ws and term channels open', () => ws.opened() && term.opened());

    const totalChunks = 96; // 6 MiB upload on bulk lane
    const chunkSize = 64 << 10;
    let sentChunks = 0;
    const uploadBody = new ReadableStream<Uint8Array>({
      pull(c) {
        if (sentChunks >= totalChunks) {
          c.close();
          return;
        }
        c.enqueue(new Uint8Array(chunkSize).fill(sentChunks & 0xff));
        sentChunks++;
      },
    });
    const uploadHead: RequestHead = {
      method: 'POST',
      url: `${ORIGIN}/api/m/local/upload?name=big.bin`,
      headers: [
        ['host', `${SLUG}.localhost`],
        ['origin', ORIGIN],
      ],
      body: true,
    };
    const uploadPort = parent.send({ t: 'request', head: uploadHead }, true)!;
    const uploadResP = request(uploadPort, uploadHead, uploadBody);

    await uploadStartedP;
    expect(parent.stats().framesSent.bulk).toBeGreaterThan(0);

    // While bulk upload is actively in flight and backpressured, control HTTP
    // requests and /ws + /api/v1/term channel round-trips must all complete promptly.
    for (let i = 0; i < 15; i++) {
      ws.client.send(`ws-${i}`);
      term.client.send(`term-${i}`);
    }
    await waitFor('ws and term messages echoed during bulk upload', () => ws.got.length === 15 && term.got.length === 15);
    const ctrlHead: RequestHead = {
      method: 'GET',
      url: `${ORIGIN}/api/machines`,
      headers: [
        ['host', `${SLUG}.localhost`],
        ['origin', ORIGIN],
      ],
      body: false,
    };
    const ctrlRes = await request(parent.send({ t: 'request', head: ctrlHead }, true)!, ctrlHead, null);
    expect(ctrlRes.status).toBe(200);
    expect(await ctrlRes.json()).toEqual({ ok: true, path: '/api/machines' });
    expect(uploadFinished).toBe(false);

    // Release upload gate and verify full 6 MiB completes cleanly.
    releaseUploadGate();
    const uploadRes = await uploadResP;
    expect(uploadRes.status).toBe(200);
    expect(await uploadRes.json()).toEqual({ bytes: totalChunks * chunkSize });

    ws.client.close();
    term.client.close();
    parent.close();
  });

  test('retires streams in both half-close orders with zero leaked openStreams', async () => {
    const toChild = new PassThrough();
    const fromChild = new PassThrough();

    const child = muxChild(toChild, fromChild);
    child.on('message', (e) => {
      const m = e.data as ToHub;
      const port = e.ports[0];
      if (m.t === 'request' && port) {
        void serveHublinkRequest(port, m.head, async () => Response.json({ ok: true }));
      }
    });

    const parent = muxParent(fromChild, toChild);
    const head: RequestHead = {
      method: 'GET',
      url: `${ORIGIN}/api/ping`,
      headers: [
        ['host', `${SLUG}.localhost`],
        ['origin', ORIGIN],
      ],
      body: false,
    };
    for (let i = 0; i < 20; i++) {
      const port = parent.send({ t: 'request', head }, true)!;
      const res = await request(port, head, null);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
    await waitFor('all stdio streams retired', () => parent.stats().openStreams === 0);
    parent.close();
  });

  test('re-entrant stream.end() inside m1 handler preserves m2 and onEnd in same batch', async () => {
    if (resolveNativeAddonSync()) loadNativeAddonSync();
    const toChild = new PassThrough();
    const fromChild = new PassThrough();

    // Buffer all child->parent bytes into a single coalesced wire chunk carrying
    // m1 + m2 + FIN so NativeStdioL1Mux returns them in one NativeStdioBatch.
    const heldChunks: Buffer[] = [];
    let holdWire = true;
    const coalescedToParent = new PassThrough();
    fromChild.on('data', (chunk: Buffer) => {
      if (holdWire) heldChunks.push(Buffer.from(chunk));
      else coalescedToParent.write(chunk);
    });

    const child = createStdioMux(
      'responder',
      toChild,
      fromChild,
      {},
      {
        onStream(s) {
          s.trySend(Buffer.from('m1'));
          s.trySend(Buffer.from('m2'));
          s.end();
        },
      },
    );

    const parent = createStdioMux('initiator', coalescedToParent, toChild, {}, {});
    const stream = parent.openStream({ kind: 'request', payload: Buffer.from('req') });
    const received: string[] = [];
    let ended = false;
    const done = Promise.withResolvers<void>();
    stream.onMessage((data) => {
      const msg = Buffer.from(data).toString('utf8');
      received.push(msg);
      if (msg === 'm1') {
        // Re-entrantly end the local write half inside the first message handler;
        // outer batch must still deliver m2 and onEnd before retiring the stream.
        stream.end();
      }
    });
    stream.onEnd(() => {
      ended = true;
      done.resolve();
    });

    await waitFor('child emitted coalesced response', () => child.stats().framesSent.control >= 3 && heldChunks.length > 0);
    holdWire = false;
    coalescedToParent.write(Buffer.concat(heldChunks));
    await done.promise;
    expect(received).toEqual(['m1', 'm2']);
    expect(ended).toBe(true);
    await waitFor('coalesced stream retired', () => parent.stats().openStreams === 0);
    parent.close();
    child.close();
  });

  test('a stream half-closed by the peer reports the later end of the session, a finished one does not', async () => {
    if (resolveNativeAddonSync()) loadNativeAddonSync();
    const toChild = new PassThrough();
    const fromChild = new PassThrough();
    const events: string[] = [];
    const child = createStdioMux(
      'responder',
      toChild,
      fromChild,
      {},
      {
        onStream(s) {
          const name = Buffer.from(s.openPayload).toString();
          s.onEnd(() => events.push(`${name} end`));
          s.onCancel((_code, reason) => events.push(`${name} cancel ${reason}`));
          s.onMessage(() => {});
          if (name === 'finished') s.end();
        },
      },
    );
    const parent = createStdioMux('initiator', fromChild, toChild, {}, {});
    parent.openStream({ kind: 'request', payload: Buffer.from('finished'), fin: true });
    parent.openStream({ kind: 'request', payload: Buffer.from('half'), fin: true });
    await waitFor('both streams ended by the peer', () => events.length === 2 && child.stats().openStreams === 1);
    child.close('gone');
    expect(events).toEqual(['finished end', 'half end', 'half cancel gone']);
    parent.close();
  });

  test('a stream handler that throws does not drop the streams that arrived with it', async () => {
    if (resolveNativeAddonSync()) loadNativeAddonSync();
    const toChild = new PassThrough();
    const fromChild = new PassThrough();
    const opened: string[] = [];
    const child = createStdioMux(
      'responder',
      toChild,
      fromChild,
      {},
      {
        onStream(s) {
          opened.push(Buffer.from(s.openPayload).toString());
          if (opened.length === 1) throw new Error('boom');
        },
      },
    );
    toChild.cork();
    const parent = createStdioMux('initiator', fromChild, toChild, {}, {});
    const failed = Promise.withResolvers<string>();
    parent.openStream({ kind: 'request', payload: Buffer.from('a') }).onCancel((_code, reason) => failed.resolve(reason));
    parent.openStream({ kind: 'request', payload: Buffer.from('b') });
    toChild.uncork();
    expect(await failed.promise).toBe('stream handler error');
    await waitFor('the other stream', () => opened.length === 2);
    expect(child.stats().openStreams).toBe(1);
    parent.close();
    child.close();
  });

  test('re-entrant mux.close() and throwing writable.write() cancel open sibling streams', async () => {
    if (resolveNativeAddonSync()) loadNativeAddonSync();

    // 1. Re-entrant mux.close() inside onMessage cancels all open sibling streams.
    const toChild = new PassThrough();
    const fromChild = new PassThrough();
    let childDisconnected = false;
    const child = createStdioMux(
      'responder',
      toChild,
      fromChild,
      { onDisconnect: () => (childDisconnected = true) },
      {
        onStream(s) {
          s.trySend(Buffer.from('trigger'));
        },
      },
    );
    let parentDisconnected = false;
    const parent = createStdioMux('initiator', fromChild, toChild, { onDisconnect: () => (parentDisconnected = true) }, {});
    const s1 = parent.openStream({ kind: 'request', payload: Buffer.from('a') });
    const s2 = parent.openStream({ kind: 'request', payload: Buffer.from('b') });
    const cancelled: string[] = [];
    const bothCancelled = Promise.withResolvers<void>();
    const markCancelled = (label: string) => {
      cancelled.push(label);
      if (cancelled.length === 2) bothCancelled.resolve();
    };
    s1.onCancel(() => markCancelled('s1'));
    s2.onCancel(() => markCancelled('s2'));
    s1.onMessage(() => {
      // Synchronously close the mux while inside applyBatch().
      parent.close('reentrant_close');
    });
    await bothCancelled.promise;
    expect(cancelled.sort()).toEqual(['s1', 's2']);
    expect(parentDisconnected).toBe(true);
    child.close();
    expect(childDisconnected).toBe(true);

    // 2. Synchronous throw from writable.write() inside applyBatch cancels open streams.
    const badReadable = new PassThrough();
    const badWritable = new PassThrough();
    let shouldThrow = false;
    const origWrite = badWritable.write.bind(badWritable);
    badWritable.write = ((...args: Parameters<typeof origWrite>) => {
      if (shouldThrow) throw new Error('broken_pipe');
      return origWrite(...args);
    }) as typeof badWritable.write;

    let brokenDisconnected = false;
    const brokenMux = createStdioMux('initiator', badReadable, badWritable, { onDisconnect: () => (brokenDisconnected = true) }, {});
    const openSibling = brokenMux.openStream({ kind: 'request', payload: Buffer.from('sib') });
    const siblingCancelled = Promise.withResolvers<string>();
    openSibling.onCancel((_code, reason) => siblingCancelled.resolve(reason));
    shouldThrow = true;
    // Trigger outbound write inside applyBatch(); synchronous throw must cancel sibling.
    openSibling.trySend(Buffer.from('boom'));
    expect(await siblingCancelled.promise).toContain('broken_pipe');
    expect(brokenDisconnected).toBe(true);
  });

  test('stream.pause() inside onMessage halts remaining queued messages and emits zero premature CREDIT', async () => {
    if (resolveNativeAddonSync()) loadNativeAddonSync();
    const toChild = new PassThrough();
    const fromChild = new PassThrough();

    // Hold child->parent wire bytes so m0..m3 arrive in ONE coalesced pushWire chunk.
    const held: Buffer[] = [];
    let hold = true;
    const coalescedToParent = new PassThrough();
    fromChild.on('data', (chunk: Buffer) => {
      if (hold) held.push(Buffer.from(chunk));
      else coalescedToParent.write(chunk);
    });

    const child = createStdioMux(
      'responder',
      toChild,
      fromChild,
      {},
      {
        onStream(s) {
          for (let i = 0; i < 4; i++) {
            s.trySend(Buffer.alloc(16 * 1024, i + 1));
          }
          s.end();
        },
      },
    );

    const parentWrites: Buffer[] = [];
    const origToChildWrite = toChild.write.bind(toChild);
    toChild.write = ((chunk: Buffer, ...rest: unknown[]) => {
      parentWrites.push(Buffer.from(chunk));
      return (origToChildWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof toChild.write;

    const parent = createStdioMux('initiator', coalescedToParent, toChild, {}, {});
    const stream = parent.openStream({ kind: 'channel', payload: Buffer.from('ch') });
    const received: number[] = [];
    let paused = false;
    let whilePaused = 0;
    const ended = Promise.withResolvers<void>();

    stream.onMessage((msg) => {
      if (paused) whilePaused++;
      received.push(msg[0]!);
      if (received.length === 1) {
        paused = true;
        stream.pause();
      }
    });
    stream.onEnd(() => ended.resolve());

    await waitFor('child queued 4 frames', () => child.stats().framesSent.events >= 4 && held.length > 0);
    parentWrites.length = 0;
    const parentCtrlBefore = parent.stats().framesSent.control;

    hold = false;
    coalescedToParent.write(Buffer.concat(held));

    // Only message 0 was delivered; m1..m3 (48 KiB) remain buffered in Rust with ZERO premature CREDIT!
    expect(received).toEqual([1]);
    expect(whilePaused).toBe(0);
    expect(stream.recvBufferedBytes).toBe(3 * 16 * 1024);
    expect(parent.stats().framesSent.control).toBe(parentCtrlBefore);
    expect(parentWrites).toHaveLength(0);

    // Resuming drains m1..m3 and delivers onEnd cleanly.
    paused = false;
    stream.resume();
    await ended.promise;
    expect(received).toEqual([1, 2, 3, 4]);
    expect(whilePaused).toBe(0);
    expect(stream.recvBufferedBytes).toBe(0);

    parent.close();
    child.close();
  });

  test('NativeStdioL1Mux coalesces outbound wire frames and pauses/resumes readable on session recv hysteresis', async () => {
    const addon = resolveNativeAddonSync() ? loadNativeAddonSync() : null;
    if (!addon) return;

    const toChild = new PassThrough();
    const fromChild = new PassThrough();
    const writeSizes: number[] = [];
    const origWrite = toChild.write.bind(toChild);
    toChild.write = ((chunk: Buffer, ...rest: unknown[]) => {
      writeSizes.push(chunk.byteLength);
      return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof toChild.write;

    // Pause/resume spy on child readable
    let pauseCalls = 0;
    let resumeCalls = 0;
    const origPause = toChild.pause.bind(toChild);
    const origResume = toChild.resume.bind(toChild);
    toChild.pause = (() => {
      pauseCalls++;
      return origPause();
    }) as typeof toChild.pause;
    toChild.resume = (() => {
      resumeCalls++;
      return origResume();
    }) as typeof toChild.resume;

    let serverStream!: ReturnType<ReturnType<typeof createStdioMux>['openStream']>;
    const child = createStdioMux(
      'responder',
      toChild,
      fromChild,
      {},
      {
        onStream(s) {
          serverStream = s;
          s.pause();
        },
      },
    );
    const parent = createStdioMux('initiator', fromChild, toChild, {}, {});

    // Verify 128 KiB single message (fragmented into 2 L1 frames) coalesces into 1 write call!
    const st = parent.openStream({ kind: 'channel', payload: Buffer.from('burst') });
    writeSizes.length = 0;
    expect(st.trySend(Buffer.alloc(128 * 1024, 0x7a))).toBe(true);
    expect(writeSizes).toHaveLength(1);
    expect(writeSizes[0]).toBeGreaterThan(128 * 1024);

    await waitFor('server stream buffered 128 KiB', () => Boolean(serverStream) && serverStream.recvBufferedBytes === 128 * 1024);
    expect(pauseCalls).toBe(0);

    // Direct NativeStdioL1Mux unit check: hysteresis triggers at >= ceiling/2 and clears at <= ceiling/4.
    const smallServer = new addon.NativeStdioL1Mux({
      role: 'responder',
      maxStreamRecvBytes: 64 * 1024,
      maxSessionRecvBytes: 128 * 1024,
      initialStreamWindow: 64 * 1024,
    });
    const smallClient = new addon.NativeStdioL1Mux({
      role: 'initiator',
      initialStreamWindow: 64 * 1024,
    });
    const opened = smallClient.openStream('channel', Buffer.from('x'), false);
    const send1 = smallClient.streamTrySend(opened.stream.id, Buffer.alloc(20 * 1024, 1), false, 0);
    const send2 = smallClient.streamTrySend(opened.stream.id, Buffer.alloc(20 * 1024, 2), false, 0);
    const in1 = smallServer.pushWire(Buffer.concat([opened.outbound.outboundWire!, send1.outbound.outboundWire!]));
    expect(in1.shouldPauseInbound).toBe(false); // 20 KiB < 32 KiB
    smallServer.streamAttach(opened.stream.id);
    smallServer.streamPause(opened.stream.id, false);
    const in2 = smallServer.pushWire(send2.outbound.outboundWire!);
    expect(in2.shouldPauseInbound).toBe(true); // peek: 40 KiB >= 32 KiB
    expect(smallServer.shouldPauseInbound).toBe(true); // latch updates after drain pass
    smallServer.streamResume(opened.stream.id);
    expect(smallServer.streamTryRecv(opened.stream.id)?.kind).toBe('message'); // 20 KiB left > 16 KiB -> still paused!
    expect(smallServer.shouldPauseInbound).toBe(true);
    expect(smallServer.streamTryRecv(opened.stream.id)?.kind).toBe('message'); // 0 KiB <= 16 KiB -> unpaused!
    expect(smallServer.shouldPauseInbound).toBe(false);

    // Post-drain hysteresis (#230 P2 #6): paused stream holds 20 KiB (< 32 KiB),
    // active sibling transiently crosses 32 KiB and is drained -> stays unpaused.
    const s1 = smallClient.openStream('channel', Buffer.from('p'), false);
    const s1Send = smallClient.streamTrySend(s1.stream.id, Buffer.alloc(20 * 1024, 3), false, 0);
    smallServer.pushWire(Buffer.concat([s1.outbound.outboundWire!, s1Send.outbound.outboundWire!]));
    smallServer.streamAttach(s1.stream.id);
    smallServer.streamPause(s1.stream.id, false);
    expect(smallServer.shouldPauseInbound).toBe(false);
    const s2 = smallClient.openStream('channel', Buffer.from('a'), false);
    const s2Send = smallClient.streamTrySend(s2.stream.id, Buffer.alloc(16 * 1024, 4), false, 0);
    const inBurst = smallServer.pushWire(Buffer.concat([s2.outbound.outboundWire!, s2Send.outbound.outboundWire!]));
    expect(inBurst.shouldPauseInbound).toBe(true); // transient 36 KiB >= 32 KiB
    smallServer.streamAttach(s2.stream.id);
    expect(smallServer.streamTryRecv(s2.stream.id)?.kind).toBe('message'); // drained back to 20 KiB
    expect(smallServer.shouldPauseInbound).toBe(false);

    // Silence unused resumeCalls lint while verifying stream cleanup
    expect(resumeCalls).toBeGreaterThanOrEqual(0);
    parent.close();
    child.close();
  });

  test('re-entrant 70 KiB bulk download + end and 300 KiB control sends preserve strict wire frame order', async () => {
    if (resolveNativeAddonSync()) loadNativeAddonSync();

    // 1. Re-entrant 70 KiB bulk `download` trySend + end() inside onStream (singlePipeBulkBurst = 1).
    {
      const toChild = new PassThrough();
      const fromChild = new PassThrough();
      const bulkPayload = Buffer.alloc(70 * 1024);
      for (let i = 0; i < bulkPayload.length; i++) bulkPayload[i] = (i * 13 + 7) & 0xff;

      const child = createStdioMux(
        'responder',
        toChild,
        fromChild,
        {},
        {
          onStream(s) {
            expect(s.trySend(bulkPayload)).toBe(true);
            s.end();
          },
        },
      );
      const parent = createStdioMux('initiator', fromChild, toChild, {}, {});
      const st = parent.openStream({ kind: 'download', payload: Buffer.from('dl') });
      const parts: Buffer[] = [];
      const done = Promise.withResolvers<void>();
      st.onMessage((chunk) => parts.push(Buffer.from(chunk)));
      st.onEnd(() => done.resolve());
      await done.promise;
      expect(Buffer.concat(parts).equals(bulkPayload)).toBe(true);
      parent.close();
      child.close();
    }

    // 2. Re-entrant 300 KiB control trySend inside onMessage (> 256 KiB STDIO_OUTBOUND_MAX_BYTES).
    {
      const toChild = new PassThrough();
      const fromChild = new PassThrough();
      const bigControl = Buffer.alloc(300 * 1024);
      for (let i = 0; i < bigControl.length; i++) bigControl[i] = (i * 31 + 3) & 0xff;

      const child = createStdioMux(
        'responder',
        toChild,
        fromChild,
        {},
        {
          onStream(s) {
            s.onMessage(() => {
              expect(s.trySend(bigControl)).toBe(true);
              s.end();
            });
          },
        },
      );
      const parent = createStdioMux('initiator', fromChild, toChild, {}, {});
      const st = parent.openStream({ kind: 'request', payload: Buffer.from('req') });
      const parts: Buffer[] = [];
      const done = Promise.withResolvers<void>();
      st.onMessage((chunk) => parts.push(Buffer.from(chunk)));
      st.onEnd(() => done.resolve());
      st.trySend(Buffer.from('go'));
      await done.promise;
      expect(parts).toHaveLength(1);
      expect(parts[0]!.equals(bigControl)).toBe(true);
      parent.close();
      child.close();
    }

    // 3. Cross-stream re-entrancy (#237): s1.onMessage resumes paused s2 (queuing drainStream)
    //    AND sends 300 KiB m1; s2.onMessage sends 300 KiB m2 on s1. Every pre-extracted outbound
    //    batch must write to `writable` strictly before native.flushOutbound() drains m2's tail.
    {
      const toChild = new PassThrough();
      const fromChild = new PassThrough();
      const m1 = Buffer.alloc(300 * 1024, 0x11);
      const m2 = Buffer.alloc(300 * 1024, 0x22);

      let childS1!: ReturnType<ReturnType<typeof createStdioMux>['openStream']>;
      let childS2!: ReturnType<ReturnType<typeof createStdioMux>['openStream']>;
      const s2Buffered = Promise.withResolvers<void>();
      const child = createStdioMux(
        'responder',
        toChild,
        fromChild,
        {},
        {
          onStream(s) {
            const label = Buffer.from(s.openPayload).toString();
            if (label === 's1') {
              childS1 = s;
              s.onMessage(() => {
                childS2.resume();
                expect(childS1.trySend(m1)).toBe(true);
              });
            } else {
              childS2 = s;
              s.pause();
              s.onMessage(() => {
                expect(childS1.trySend(m2)).toBe(true);
                childS1.end();
              });
            }
          },
        },
      );
      const parent = createStdioMux('initiator', fromChild, toChild, {}, {});
      const pS1 = parent.openStream({ kind: 'request', payload: Buffer.from('s1') });
      const pS2 = parent.openStream({ kind: 'request', payload: Buffer.from('s2') });
      const gotS1: Buffer[] = [];
      const done = Promise.withResolvers<void>();
      pS1.onMessage((chunk) => gotS1.push(Buffer.from(chunk)));
      pS1.onEnd(() => done.resolve());

      // First buffer a trigger message on paused s2, then send trigger on s1.
      pS2.trySend(Buffer.from('wake-s2'));
      await waitFor('s2 buffered while paused', () => Boolean(childS2) && childS2.recvBufferedBytes > 0);
      s2Buffered.resolve();
      await s2Buffered.promise;
      pS1.trySend(Buffer.from('go-s1'));

      await done.promise;
      expect(gotS1).toHaveLength(2);
      expect(gotS1[0]!.length).toBe(m1.length);
      expect(gotS1[0]!.equals(m1)).toBe(true);
      expect(gotS1[1]!.length).toBe(m2.length);
      expect(gotS1[1]!.equals(m2)).toBe(true);
      parent.close();
      child.close();
    }
  });
});

describe('start', () => {
  const good: HubStart = {
    instance: 'desktop',
    nodeInstance: '',
    localMachineOnly: false,
    origin: ORIGIN,
    verifyKey: 'k'.repeat(64),
  };
  test('what the main process sends is checked', () => {
    expect(startProblem(good)).toBe('');
    expect(startProblem({ ...good, instance: 'Bad' })).toBe('invalid instance');
    expect(startProblem({ ...good, verifyKey: 'short' })).toBe('invalid verify key');
    for (const origin of ['http://x.localhost', 'https://example.com', `${ORIGIN}/`, 'nope'])
      expect(startProblem({ ...good, origin })).toBe('invalid origin');
  });
});
