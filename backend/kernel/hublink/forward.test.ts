import { describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { Reader } from '#shared/lib/streamio.ts';
import { loadNativeAddonSync, resolveNativeAddonSync } from '#shared/native/index.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { CancelCode, type CancelCodeValue } from '#shared/proto/hublink/frame.ts';
import { HUBLINK_API_VERSION, HUBLINK_PROTO_VERSION, type Hello } from '#shared/proto/hublink/hello.ts';
import { createMemoryTransportPair } from '#shared/proto/hublink/memory.ts';
import { Multiplexer, type MuxStream } from '#shared/proto/hublink/mux.ts';
import { NativeHublinkMuxAdapter } from '#shared/proto/hublink/nativeSession.ts';
import { startFusedRtcClient, startFusedRtcServer } from '#shared/proto/hublink/rtcSession.ts';
import { acceptServerSession, openClientSession } from '#shared/proto/hublink/session.ts';
import { connectSocket, listenSocket } from '#shared/proto/hublink/socket.ts';
import { WssEndpointServer, connectWssTransport } from '#shared/proto/hublink-transports/wss.ts';
import { QuicMux } from '#shared/proto/quicmux.ts';
import type { Audit } from '../audit.ts';
import type { PairedDevice } from '../devices/index.ts';
import {
  serveForwardStream,
  type ForwardDialer,
  type ForwardProvider,
  type ForwardTargetStream,
  type ServeForwardDeps,
} from './forward.ts';
import type { Machine } from '../machines/machine.ts';
import type { Machines } from '../machines/manager.ts';

function makeDeps(
  overrides: {
    dial?: ForwardDialer;
    enabled?: boolean;
    provider?: ForwardProvider | null;
    hasMachine?: boolean;
    sessionAbort?: AbortController;
  } = {},
) {
  const auditLogs: Array<{ op: string; detail: Record<string, unknown> }> = [];
  const active = new AbortController();
  const dial: ForwardDialer =
    overrides.dial ??
    (async () => {
      const pt = new PassThrough();
      return { readable: pt, writable: pt, close: () => pt.destroy() };
    });
  const provider: ForwardProvider | undefined =
    overrides.provider === null
      ? undefined
      : (overrides.provider ??
        (overrides.enabled === false
          ? { owner: 'browser', error: 'plugin_disabled' }
          : { owner: 'browser', run: (serve) => serve(dial, active.signal) }));
  const sessionAbort = overrides.sessionAbort ?? new AbortController();
  const machine = { id: 'm1' } as unknown as Machine;
  const deps: ServeForwardDeps = {
    device: { id: 'dev-1', user: 'alice' } as unknown as PairedDevice,
    audit: {
      log(_who: unknown, op: string, detail?: Record<string, unknown>) {
        auditLogs.push({ op, detail: detail ?? {} });
      },
    } as unknown as Audit,
    machines: {
      get: (id: string) => ((overrides.hasMachine ?? true) && id === 'm1' ? machine : undefined),
    } as unknown as Machines,
    provider,
    sessionSignal: sessionAbort.signal,
  };
  return {
    deps,
    auditLogs,
    sessionAbort,
    active,
  };
}

function forwardPair(opts?: { initialStreamWindow?: number; maxFrameBytes?: number }) {
  const { client, server } = createMemoryTransportPair();
  const serverStream = Promise.withResolvers<MuxStream>();
  const sMux = new Multiplexer(server, {
    role: 'responder',
    initialStreamWindow: opts?.initialStreamWindow,
    maxFrameBytes: opts?.maxFrameBytes,
    onStream: (st) => serverStream.resolve(st),
  });
  const cMux = new Multiplexer(client, {
    role: 'initiator',
    initialStreamWindow: opts?.initialStreamWindow,
    maxFrameBytes: opts?.maxFrameBytes,
  });
  const payload = Buffer.from(JSON.stringify({ t: 'forward', m: 'm1', port: 8080 }));
  return {
    cMux,
    sMux,
    open: (kind: 'forward' | 'request' = 'forward', openPayload: Uint8Array = payload) => {
      const clientStream = cMux.openStream({ kind, payload: openPayload });
      return { clientStream, serverStream: serverStream.promise };
    },
    close: () => {
      cMux.close();
      sMux.close();
    },
  };
}

describe('serveForwardStream bidirectional half-close and backpressure', () => {
  test('preserves remote-first half-close: client FIN ends target writable while target readable finishes response cleanly', async () => {
    const pair = forwardPair();
    try {
      const targetIn = new PassThrough();
      const targetOut = new PassThrough();
      let targetClosed = 0;
      const inChunks: Buffer[] = [];
      const inEnded = Promise.withResolvers<void>();
      targetIn.on('data', (c: Buffer) => inChunks.push(c));
      targetIn.on('end', () => inEnded.resolve());

      const { deps } = makeDeps({
        dial: async () => ({
          readable: targetOut,
          writable: targetIn,
          close: () => {
            targetClosed++;
            targetIn.destroy();
            targetOut.destroy();
          },
        }),
      });

      const { clientStream, serverStream } = pair.open();
      const cancels: Array<[CancelCodeValue, string]> = [];
      clientStream.onCancel((code, reason) => cancels.push([code, reason]));
      const outChunks: Buffer[] = [];
      const clientEnded = Promise.withResolvers<void>();
      clientStream.onMessage((m) => outChunks.push(Buffer.from(m)));
      clientStream.onEnd(() => clientEnded.resolve());

      const served = serveForwardStream(await serverStream, deps);

      // Client sends request and half-closes (FIN) before server sends response.
      await clientStream.send(Buffer.from('GET /'), { fin: true });
      await inEnded.promise;
      expect(Buffer.concat(inChunks).toString()).toBe('GET /');
      expect(targetClosed).toBe(0);

      // Target still writes response after client's write side ended.
      targetOut.write(Buffer.from('HTTP/1.1 200 OK'));
      targetOut.end();

      await Promise.all([clientEnded.promise, served]);
      expect(Buffer.concat(outChunks).toString()).toBe('HTTP/1.1 200 OK');
      expect(cancels).toEqual([]);
      expect(targetClosed).toBe(1);
    } finally {
      pair.close();
    }
  });

  test('preserves local-first half-close: target EOF ends hublink stream while client still writes to target', async () => {
    const pair = forwardPair();
    try {
      const targetIn = new PassThrough();
      const targetOut = new PassThrough();
      let targetClosed = 0;
      const inChunks: Buffer[] = [];
      const inEnded = Promise.withResolvers<void>();
      targetIn.on('data', (c: Buffer) => inChunks.push(c));
      targetIn.on('end', () => inEnded.resolve());

      const { deps } = makeDeps({
        dial: async () => ({
          readable: targetOut,
          writable: targetIn,
          close: () => {
            targetClosed++;
            targetIn.destroy();
            targetOut.destroy();
          },
        }),
      });

      const { clientStream, serverStream } = pair.open();
      const cancels: Array<[CancelCodeValue, string]> = [];
      clientStream.onCancel((code, reason) => cancels.push([code, reason]));
      const outChunks: Buffer[] = [];
      const clientEnded = Promise.withResolvers<void>();
      clientStream.onMessage((m) => outChunks.push(Buffer.from(m)));
      clientStream.onEnd(() => clientEnded.resolve());

      const served = serveForwardStream(await serverStream, deps);

      // Target sends banner and closes its read side first.
      targetOut.end(Buffer.from('ready'));
      await clientEnded.promise;
      expect(Buffer.concat(outChunks).toString()).toBe('ready');
      expect(targetClosed).toBe(0);

      // Client still sends data and finishes cleanly afterwards.
      await clientStream.send(Buffer.from('trailing-upload'), { fin: true });
      await Promise.all([inEnded.promise, served]);
      expect(Buffer.concat(inChunks).toString()).toBe('trailing-upload');
      expect(cancels).toEqual([]);
      expect(targetClosed).toBe(1);
    } finally {
      pair.close();
    }
  });

  test('applies write backpressure (pause/drain) and chunks outbound reads to MAX_CHUNK_BYTES', async () => {
    const pair = forwardPair({ initialStreamWindow: 64 * 1024 });
    try {
      const targetOut = new PassThrough();
      let holdWrite: (() => void) | undefined;
      const receivedByTarget: Buffer[] = [];
      const slowWritable = new Writable({
        highWaterMark: 16,
        write(chunk, _enc, cb) {
          receivedByTarget.push(Buffer.from(chunk));
          if (!holdWrite) {
            holdWrite = () => cb();
            return;
          }
          cb();
        },
      });

      const { deps } = makeDeps({
        dial: async () => ({
          readable: targetOut,
          writable: slowWritable,
          close: () => {
            targetOut.destroy();
            slowWritable.destroy();
          },
        }),
      });

      const { clientStream, serverStream } = pair.open();
      const srv = await serverStream;
      let pauses = 0;
      let resumes = 0;
      const origPause = srv.pause.bind(srv);
      const origResume = srv.resume.bind(srv);
      srv.pause = (bypass) => {
        pauses++;
        origPause(bypass);
      };
      srv.resume = () => {
        resumes++;
        origResume();
      };

      const outboundMsgSizes: number[] = [];
      const clientEnded = Promise.withResolvers<void>();
      clientStream.onMessage((m) => outboundMsgSizes.push(m.byteLength));
      clientStream.onEnd(() => clientEnded.resolve());

      const served = serveForwardStream(srv, deps);

      // Exceed slowWritable highWaterMark so stream.pause() triggers and waits for drain.
      await clientStream.send(Buffer.alloc(100, 0x41));
      await clientStream.send(Buffer.alloc(100, 0x42), { fin: true });
      await new Promise((r) => setImmediate(r));
      expect(pauses).toBeGreaterThanOrEqual(2); // initial dial pause + write backpressure pause
      const resumesBeforeDrain = resumes;
      holdWrite!();

      // Write 80 KiB outbound from target -> must be chunked into <= 32 KiB slices.
      targetOut.end(Buffer.alloc(80 * 1024, 0x55));

      await Promise.all([clientEnded.promise, served]);
      expect(resumes).toBeGreaterThan(resumesBeforeDrain);
      expect(Buffer.concat(receivedByTarget).byteLength).toBe(200);
      expect(outboundMsgSizes).toEqual([32 * 1024, 32 * 1024, 16 * 1024]);
    } finally {
      pair.close();
    }
  });

  test('cancels cleanly on target write error, remote cancel, and session abort during dial', async () => {
    // 1. Target writable error cancels hublink stream once.
    const p1 = forwardPair();
    try {
      const targetIn = new PassThrough();
      const targetOut = new PassThrough();
      const { deps } = makeDeps({
        dial: async () => ({
          readable: targetOut,
          writable: targetIn,
          close: () => {
            targetIn.destroy();
            targetOut.destroy();
          },
        }),
      });
      const { clientStream, serverStream } = p1.open();
      const cancelP = new Promise<[CancelCodeValue, string]>((r) => clientStream.onCancel((c, m) => r([c, m])));
      const served = serveForwardStream(await serverStream, deps);
      await new Promise((r) => setImmediate(r));
      targetIn.emit('error', new Error('EPIPE'));
      expect(await cancelP).toEqual([CancelCode.CANCELLED, 'target write error']);
      await served;
    } finally {
      p1.close();
    }

    // 2. Session abort while dial is in flight closes late-resolved target and cancels stream once.
    const p2 = forwardPair();
    try {
      const gate = Promise.withResolvers<ForwardTargetStream>();
      let lateClosed = 0;
      const { deps, sessionAbort } = makeDeps({ dial: () => gate.promise });
      const { clientStream, serverStream } = p2.open();
      const cancelP = new Promise<[CancelCodeValue, string]>((r) => clientStream.onCancel((c, m) => r([c, m])));
      const served = serveForwardStream(await serverStream, deps);
      await new Promise((r) => setImmediate(r));
      sessionAbort.abort();
      expect(await cancelP).toEqual([CancelCode.CANCELLED, 'session closed']);
      const pt = new PassThrough();
      gate.resolve({
        readable: pt,
        writable: pt,
        close: () => {
          lateClosed++;
          pt.destroy();
        },
      });
      await served;
      expect(lateClosed).toBe(1);
    } finally {
      p2.close();
    }

    // 3. Rejects non-bulk lane, invalid payload, disabled provider, and unknown machine.
    for (const bad of ['lane', 'payload', 'disabled', 'machine'] as const) {
      const p = forwardPair();
      try {
        const { deps } = makeDeps({ enabled: bad !== 'disabled', hasMachine: bad !== 'machine' });
        const { clientStream, serverStream } = p.open(
          bad === 'lane' ? 'request' : 'forward',
          bad === 'payload' ? Buffer.from('not-json') : undefined,
        );
        const cancelP = new Promise<[CancelCodeValue, string]>((r) => clientStream.onCancel((c, m) => r([c, m])));
        await serveForwardStream(await serverStream, deps);
        const [code] = await cancelP;
        expect(code).toBe(bad === 'lane' || bad === 'payload' ? CancelCode.PROTOCOL_ERROR : CancelCode.REFUSED);
      } finally {
        p.close();
      }
    }
  });
});

const hasNativeSplice = Boolean(resolveNativeAddonSync());

describe.skipIf(!hasNativeSplice)('serveForwardStream native Rust net-splice fast path', () => {
  const HELLO: Hello = {
    proto: { min: HUBLINK_PROTO_VERSION, max: HUBLINK_PROTO_VERSION },
    api: { min: HUBLINK_API_VERSION, max: HUBLINK_API_VERSION },
    caps: ['forward'],
    build: 'splice-test',
  };

  async function fusedRtcPair() {
    const serverKp = generateX25519KeyPair();
    const clientKp = generateX25519KeyPair();
    const client = await startFusedRtcClient(
      { includeLoopback: true },
      { hello: HELLO, staticKeyPair: clientKp, serverStaticPubKey: serverKp.publicKey, handshakeTimeoutMs: 10_000 },
    );
    const server = await startFusedRtcServer(
      { includeLoopback: true },
      {
        hello: HELLO,
        staticKeyPair: serverKp,
        lookupDevice: () => ({ status: 'ok', deviceId: 'dev-splice' }),
        handshakeTimeoutMs: 10_000,
      },
    );
    const toSrv: Parameters<typeof server.addIceCandidate>[0][] = [];
    const toCli: Parameters<typeof client.addIceCandidate>[0][] = [];
    let srvReady = false;
    let cliReady = false;
    client.onIceCandidate((c) => {
      if (!c.candidate) return;
      if (srvReady) server.addIceCandidate(c);
      else toSrv.push(c);
    });
    server.onIceCandidate((c) => {
      if (!c.candidate) return;
      if (cliReady) client.addIceCandidate(c);
      else toCli.push(c);
    });
    const offer = await client.createOffer();
    await server.setRemoteDescription(offer);
    srvReady = true;
    for (const c of toSrv.splice(0)) server.addIceCandidate(c);
    const answer = await server.createAnswer();
    await client.setRemoteDescription(answer);
    cliReady = true;
    for (const c of toCli.splice(0)) client.addIceCandidate(c);

    const serverStreams: MuxStream[] = [];
    const streamWaiters: Array<(s: MuxStream) => void> = [];
    const [cSession, sSession] = await Promise.all([
      client.waitSession(),
      server.waitSession({
        onStream: (st) => {
          const w = streamWaiters.shift();
          if (w) w(st);
          else serverStreams.push(st);
        },
      }),
    ]);
    return {
      cSession,
      sSession,
      nextServerStream: () =>
        serverStreams.length > 0
          ? Promise.resolve(serverStreams.shift()!)
          : new Promise<MuxStream>((resolve) => streamWaiters.push(resolve)),
      close: () => {
        cSession.close('done');
        sSession.close('done');
        client.close('done');
        server.close('done');
      },
    };
  }

  async function quicPair() {
    const token = randomBytes(32).toString('hex');
    const qServer = new QuicMux();
    const qClient = new QuicMux();
    const [sr, cr] = await Promise.all([qServer.start(), qClient.start()]);
    const listening = await qServer.listen({ bind: '127.0.0.1:0', peerSpkiSha256: cr.spkiSha256, token, acceptTimeoutMs: 5_000 });
    await Promise.all([
      qClient.dial({ addr: `127.0.0.1:${listening.port}`, peerSpkiSha256: sr.spkiSha256, token, timeoutMs: 5_000 }),
      listening.connected,
    ]);
    return { qServer, qClient, close: () => (qClient.close(), qServer.close()) };
  }

  test('splices fused Rust Hublink forward stream directly into Rust QUIC target with half-close, 256 KiB payload, and immediate cancel', async () => {
    const rtc = await fusedRtcPair();
    const quic = await quicPair();
    try {
      // 1. Bidirectional 256 KiB + initialReadBytes prefix + independent half-close
      const upload = randomBytes(256 * 1024);
      const replyBody = randomBytes(128 * 1024);
      const prefix = Buffer.from('BANNER:');

      const quicBackend = (async () => {
        const st = await quic.qServer.accept();
        const got: Buffer[] = [];
        await new Promise<void>((resolve, reject) => {
          st.on('data', (c: Buffer) => got.push(c))
            .once('end', resolve)
            .once('error', reject);
          st.resume();
        });
        expect(Buffer.concat(got).equals(upload)).toBe(true);
        st.end(replyBody);
      })();

      const { deps, auditLogs } = makeDeps({
        dial: async () => {
          const qs = await quic.qClient.open();
          return {
            readable: qs,
            writable: qs,
            takeNativeSplice: async () => {
              const h = await qs.takeNativeSpliceHandle();
              if (!h) return null;
              return { handle: h.handle, initialReadBytes: prefix };
            },
            close: () => qs.destroy(),
          };
        },
      });

      const payload = Buffer.from(JSON.stringify({ t: 'forward', m: 'm1', port: 8080 }));
      const clientStream = rtc.cSession.openStream({ kind: 'forward', payload });
      const serverStream = await rtc.nextServerStream();

      const recvChunks: Buffer[] = [];
      const recvDone = Promise.withResolvers<void>();
      clientStream.onMessage((m) => recvChunks.push(Buffer.from(m)));
      clientStream.onEnd(() => recvDone.resolve());

      const served = serveForwardStream(serverStream, deps);
      await clientStream.send(upload, { fin: true });

      await Promise.all([quicBackend, recvDone.promise, served]);
      expect(Buffer.concat(recvChunks).equals(Buffer.concat([prefix, replyBody]))).toBe(true);
      expect(auditLogs).toHaveLength(1);
      expect(auditLogs[0]!.detail.status).toBe(200);

      // 2. Immediate cancellation when provider disables mid-stream
      const { deps: cancelDeps, active } = makeDeps({
        dial: async () => {
          const qs = await quic.qClient.open();
          return {
            readable: qs,
            writable: qs,
            takeNativeSplice: () => qs.takeNativeSpliceHandle(),
            close: () => qs.destroy(),
          };
        },
      });
      const srvAccepted = quic.qServer.accept();
      const c2 = rtc.cSession.openStream({ kind: 'forward', payload });
      const s2 = await rtc.nextServerStream();
      const c2Cancel = Promise.withResolvers<void>();
      c2.onCancel(() => c2Cancel.resolve());
      const served2 = serveForwardStream(s2, cancelDeps);
      await c2.send(Buffer.from('wake'));
      const qst2 = await srvAccepted;
      const qst2Err = Promise.withResolvers<Error | null>();
      qst2.on('error', (err) => qst2Err.resolve(err));
      qst2.on('end', () => qst2Err.resolve(null));
      qst2.resume();
      active.abort('off');
      await Promise.all([c2Cancel.promise, served2]);
      // Cancelled QUIC splice MUST deliver RESET_STREAM (not clean EOF)!
      const err2 = await qst2Err.promise;
      expect(err2).not.toBeNull();

      // 3. Half-open OPEN+FIN forward stream + >16 KiB immediate target banner
      //    read ahead via Reader.releaseRaw() splices cleanly with zero duplication!
      const banner = randomBytes(24 * 1024);
      const tail = randomBytes(8 * 1024);
      const srv3 = (async () => {
        const st = await quic.qServer.accept();
        // Send JSON dial reply + immediate 24 KiB banner back-to-back before client writes!
        st.write(Buffer.concat([Buffer.from('{"ok":true}\n'), banner]));
        // Wait for remote half-close EOF from the OPEN+FIN client stream, then send tail + FIN.
        await new Promise<void>((resolve, reject) => {
          st.on('data', () => {})
            .once('end', resolve)
            .once('error', reject);
          st.resume();
        });
        st.end(tail);
      })();

      const { deps: halfOpenDeps } = makeDeps({
        dial: async () => {
          const qs = await quic.qClient.open();
          // Emit the dial request header so QUIC opens the stream on the server.
          qs.write('{"op":"dial"}\n');
          const reader = new Reader(qs);
          // Read only the JSON dial reply line, leaving the 24 KiB banner buffered in Reader.
          let line = '';
          for (;;) {
            const c = await reader.chunk(1);
            if (!c) break;
            const ch = c.toString('utf8');
            if (ch === '\n') break;
            line += ch;
          }
          expect(line).toBe('{"ok":true}');
          return {
            get readable() {
              return reader.release();
            },
            writable: qs,
            takeNativeSplice: async () => {
              const pre = reader.releaseRaw();
              const h = await qs.takeNativeSpliceHandle();
              if (!h) return null;
              const prefix =
                pre.length > 0 && h.initialReadBytes?.length
                  ? Buffer.concat([pre, h.initialReadBytes])
                  : pre.length > 0
                    ? pre
                    : h.initialReadBytes;
              return { handle: h.handle, initialReadBytes: prefix, abort: h.abort };
            },
            close: () => qs.destroy(),
          };
        },
      });
      const cOpenFin = rtc.cSession.openStream({ kind: 'forward', payload, fin: true });
      const sOpenFin = await rtc.nextServerStream();
      const gotBanner: Buffer[] = [];
      const openFinDone = Promise.withResolvers<void>();
      cOpenFin.onMessage((m) => gotBanner.push(Buffer.from(m)));
      cOpenFin.onEnd(() => openFinDone.resolve());
      await Promise.all([srv3, openFinDone.promise, serveForwardStream(sOpenFin, halfOpenDeps)]);
      const combined = Buffer.concat(gotBanner);
      expect(combined.length).toBe(banner.length + tail.length);
      expect(combined.equals(Buffer.concat([banner, tail]))).toBe(true);

      // 4. Aborted/null hublink splice handoff aborts taken target handoff cleanly
      //    without falling through to TS relay or leaking native target streams.
      let targetAborted = false;
      let targetClosed = false;
      let tsWritableUsed = false;
      const { deps: nullHandoffDeps } = makeDeps({
        dial: async () => {
          const qs = await quic.qClient.open();
          const baseClose = () => {
            targetClosed = true;
            qs.destroy();
          };
          return {
            readable: qs,
            writable: new Writable({
              write(_c, _e, cb) {
                tsWritableUsed = true;
                cb();
              },
            }),
            takeNativeSplice: async () => {
              const h = await qs.takeNativeSpliceHandle();
              if (!h) return null;
              return {
                handle: h.handle,
                initialReadBytes: h.initialReadBytes,
                abort: () => {
                  targetAborted = true;
                  h.abort?.();
                },
              };
            },
            close: baseClose,
          };
        },
      });
      const c3 = rtc.cSession.openStream({ kind: 'forward', payload });
      const s3 = await rtc.nextServerStream();
      // Force takeNativeSpliceHandle() on hublink stream to return null after target handoff succeeds.
      s3.takeNativeSpliceHandle = async () => null;
      const c3Cancel = Promise.withResolvers<void>();
      c3.onCancel(() => c3Cancel.resolve());
      await serveForwardStream(s3, nullHandoffDeps);
      await c3Cancel.promise;
      expect(targetAborted).toBe(true);
      expect(targetClosed).toBe(true);
      expect(tsWritableUsed).toBe(false);
    } finally {
      rtc.close();
      quic.close();
    }
  }, 15_000);

  test('automatically hits takeNativeSpliceHandle() over WSS (Mode A) and client.sock (Mode B) into Rust QUIC', async () => {
    loadNativeAddonSync();
    const quic = await quicPair();
    const dir = mkdtempSync(join(tmpdir(), 'hl-fwd-splice-'));
    const sockPath = join(dir, 'c.sock');
    const serverKp = generateX25519KeyPair();
    const clientKp = generateX25519KeyPair();
    const payload = Buffer.from(JSON.stringify({ t: 'forward', m: 'm1', port: 8080 }));

    const verifySpliceOverPair = async (
      cSession: Awaited<ReturnType<typeof openClientSession>>,
      nextServerStream: () => Promise<MuxStream>,
    ) => {
      expect(cSession.mux).toBeInstanceOf(NativeHublinkMuxAdapter);
      let spliceTaken = false;
      let tsWritableUsed = false;
      const upload = randomBytes(192 * 1024);
      const reply = randomBytes(96 * 1024);

      const backend = (async () => {
        const st = await quic.qServer.accept();
        const chunks: Buffer[] = [];
        await new Promise<void>((resolve, reject) => {
          st.on('data', (c: Buffer) => chunks.push(c))
            .once('end', resolve)
            .once('error', reject);
          st.resume();
        });
        expect(Buffer.concat(chunks).equals(upload)).toBe(true);
        st.end(reply);
      })();

      const { deps } = makeDeps({
        dial: async () => {
          const qs = await quic.qClient.open();
          return {
            readable: qs,
            writable: new Writable({
              write(_c, _e, cb) {
                tsWritableUsed = true;
                cb();
              },
            }),
            takeNativeSplice: async () => {
              spliceTaken = true;
              return qs.takeNativeSpliceHandle();
            },
            close: () => qs.destroy(),
          };
        },
      });

      const cs = cSession.openStream({ kind: 'forward', payload });
      const ss = await nextServerStream();
      expect(typeof ss.takeNativeSpliceHandle).toBe('function');

      const got: Buffer[] = [];
      const done = Promise.withResolvers<void>();
      cs.onMessage((m) => got.push(Buffer.from(m)));
      cs.onEnd(() => done.resolve());

      const served = serveForwardStream(ss, deps);
      await cs.send(upload, { fin: true });
      await Promise.all([backend, done.promise, served]);
      expect(spliceTaken).toBe(true);
      expect(tsWritableUsed).toBe(false);
      expect(Buffer.concat(got).equals(reply)).toBe(true);
    };

    try {
      // 1. Over WSS (NativeHublinkMessageBridge)
      let wssStreamWaiter!: (s: MuxStream) => void;
      const wssStreamP = new Promise<MuxStream>((r) => (wssStreamWaiter = r));
      let wssServerSessionP!: Promise<Awaited<ReturnType<typeof acceptServerSession>>>;
      const wssSrv = new WssEndpointServer({
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        tls: { mode: 'self-signed' },
        onConnection: (t) => {
          wssServerSessionP = acceptServerSession(t, {
            hello: HELLO,
            staticKeyPair: serverKp,
            lookupDevice: () => ({ status: 'ok', deviceId: 'wss-splice-dev' }),
            mux: { onStream: (s) => wssStreamWaiter(s) },
          });
        },
      });
      const started = await wssSrv.start();
      try {
        const clientT = await connectWssTransport({
          url: started.url,
          tls: { mode: 'pinned', pinnedSpkiSha256: started.spkiPin! },
        });
        const cSess = await openClientSession(clientT, {
          hello: HELLO,
          staticKeyPair: clientKp,
          serverStaticPubKey: serverKp.publicKey,
        });
        const sSess = await wssServerSessionP;
        expect(sSess.mux).toBeInstanceOf(NativeHublinkMuxAdapter);
        await verifySpliceOverPair(cSess, () => wssStreamP);
        cSess.close('done');
        sSess.close('done');
      } finally {
        await wssSrv.close();
      }

      // 2. Over client.sock relayed (NativeHublinkByteStreamBridge)
      if (process.platform !== 'win32') {
        let sockStreamWaiter!: (s: MuxStream) => void;
        const sockStreamP = new Promise<MuxStream>((r) => (sockStreamWaiter = r));
        let sockServerSessionP!: Promise<Awaited<ReturnType<typeof acceptServerSession>>>;
        const sockSrv = await listenSocket(
          sockPath,
          (t) => {
            sockServerSessionP = acceptServerSession(t, {
              hello: HELLO,
              staticKeyPair: serverKp,
              lookupDevice: () => ({ status: 'ok', deviceId: 'sock-splice-dev' }),
              mux: { onStream: (s) => sockStreamWaiter(s) },
            });
          },
          { detectRelay: true },
        );
        try {
          const clientT = await connectSocket(sockPath, { relayed: true });
          const cSess = await openClientSession(clientT, {
            hello: HELLO,
            staticKeyPair: clientKp,
            serverStaticPubKey: serverKp.publicKey,
          });
          const sSess = await sockServerSessionP;
          expect(sSess.mux).toBeInstanceOf(NativeHublinkMuxAdapter);
          await verifySpliceOverPair(cSess, () => sockStreamP);
          cSess.close('done');
          sSess.close('done');
        } finally {
          await sockSrv.close();
        }
      }
    } finally {
      quic.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 15_000);
});
