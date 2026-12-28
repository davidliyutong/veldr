// Bodies between HTTP and an agent's stream, without holding a file in
// memory: what the agent sends after its reply as a response body (a
// file's bytes, an archive's chunks), read as fast as the client takes it,
// and a request's body sent to the agent as chunks with optional duplex
// early-reply listening so machine-side ENOSPC/offset errors abort upstream
// HTTP reads within milliseconds instead of draining gigabytes.
import { requestTransfer, downloads } from '#shared/proto/hublink/bridge/transfer.ts';
import { MachineChannel } from '#shared/host/machine-network.ts';
import { ChunkReader, ChunkWriter, readLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { Fail } from '../fail.ts';
import { closeStream, type AgentStream } from '../machines/transport/session.ts';

/** How a body ended: all of it went out, the client went away, or it was
 * broken off while the client was there (a cancel, the machine went
 * away). */
export type Ending = 'complete' | 'gone' | 'broken';

/** What a transfer is told and tells. */
export interface Transfer {
  /** The client's request: aborted when it goes away. */
  readonly request: AbortSignal;
  /** Aborted to break the transfer off while the client is still there
   * (the downloads panel). */
  readonly cancelled?: AbortSignal;
  /** Byte range served by this response (start offset, length of this slice, total file size). */
  range?(start: number, length: number, total: number): void;
  /** Bytes of the body as they go out. */
  sent?(n: number): void;
  /** Why the transfer failed, as the downloads panel names it; the first
   * reason counts. */
  fail?(code: string): void;
  /** How the answer ended, once. An answer without a body from the agent
   * (an error, a HEAD) ends as complete or broken right away. */
  ended?(how: Ending): void;
}

/** Ends a response unfinished: the host drops the connection without the
 * body's end. Clients must detect failure even for an archive without
 * a known length. No reason: Bun prints the reason of a response
 * body's error as an uncaught error. */
function breakOff(c: ReadableStreamDefaultController<Uint8Array>): void {
  try {
    c.error();
  } catch {
    // closed already
  }
}

/** The bytes the agent sends after its reply on conn as a response body:
 * length bytes (fs.read), or ChunkWriter chunks up to their end marker
 * (fs.archive with chunked). The agent's stream is read only as the client
 * takes the body, which holds the agent back meanwhile. A client that goes
 * away, or a cancel, resets the stream, which ends the agent's read or
 * walk; a stream that ends before the body does (the machine went away)
 * breaks the body off. */
export function agentBody(conn: AgentStream, src: { length: number } | 'chunked', t: Transfer): ReadableStream<Uint8Array> {
  const frames = src === 'chunked' ? new ChunkReader(conn.reader) : undefined;
  let left = src === 'chunked' ? Infinity : src.length;
  let over = false;
  let ctrl: ReadableStreamDefaultController<Uint8Array> | undefined;
  const end = (how: Ending): boolean => {
    if (over) return false;
    over = true;
    t.request.removeEventListener('abort', gone);
    t.cancelled?.removeEventListener('abort', cancel);
    if (how === 'complete') {
      conn.reader.release();
      closeStream(conn.stream);
    } else conn.stream.destroy();
    t.ended?.(how);
    return true;
  };
  const gone = () => void end('gone');
  const cancel = () => {
    if (end('broken') && ctrl) breakOff(ctrl);
  };
  const body = new ReadableStream<Uint8Array>(
    {
      start(c) {
        ctrl = c;
        if (t.request.aborted) return gone();
        if (t.cancelled?.aborted) return cancel();
        t.request.addEventListener('abort', gone, { once: true });
        t.cancelled?.addEventListener('abort', cancel, { once: true });
      },
      async pull(c) {
        if (over) return;
        let b: Buffer | null | undefined;
        try {
          b = frames ? await frames.read() : left > 0 ? await conn.reader.chunk(left) : null;
        } catch {
          b = undefined; // the stream broke, or ended within a chunk
        }
        if (over) return; // ended meanwhile
        if (b === null && (frames || left === 0)) {
          end('complete');
          return c.close();
        }
        if (!b) {
          end('broken');
          return breakOff(c);
        }
        left -= b.length;
        t.sent?.(b.length);
        c.enqueue(b);
        if (left === 0) {
          end('complete');
          c.close();
        }
      },
      cancel() {
        end('gone');
      },
    },
    { highWaterMark: 0 },
  );
  if (conn.stream instanceof MachineChannel) {
    const source = conn.stream;
    downloads.set(body, async (transfer) => {
      const signal = t.cancelled ? AbortSignal.any([t.request, t.cancelled]) : t.request;
      let sent = 0;
      let grant: Awaited<ReturnType<MachineChannel['takeNativeSpliceHandle']>> | undefined;
      try {
        signal.throwIfAborted();
        if (conn.reader.releaseRaw().length) throw Error('file stream already consumed');
        grant = await source.takeNativeSpliceHandle();
        await transfer.download(grant.handle, src === 'chunked' ? undefined : src.length, signal, (total) => {
          if (total > sent) t.sent?.(total - sent);
          sent = total;
        });
        if (end('complete')) ctrl?.close();
      } catch (error) {
        grant?.abort?.();
        if (end(t.request.aborted ? 'gone' : 'broken') && ctrl) breakOff(ctrl);
        throw error;
      }
    });
  }
  return body;
}

export interface SendChunksOptions {
  /** A persisted receipt lets the client recover if the HTTP handler is lost. */
  readonly leased?: boolean;
  readonly signal?: AbortSignal;
  /** When true, concurrently listens for an early JSON reply line from the
   * agent while streaming chunks so ENOSPC or validation errors abort the
   * upstream body read immediately without draining remaining bytes. */
  readonly earlyReply?: boolean;
}

type EarlyResult = { ok: true; rep: Reply } | { ok: false; err: unknown };

function startEarlyReply(conn: AgentStream, enabled: boolean | undefined) {
  let settled: EarlyResult | undefined;
  const promise: Promise<EarlyResult> | undefined = enabled
    ? readLine<Reply>(conn.reader).then(
        (rep): EarlyResult => (settled = { ok: true, rep }),
        (err): EarlyResult => (settled = { ok: false, err }),
      )
    : undefined;
  return {
    promise,
    peek(): Reply | undefined {
      if (!settled) return undefined;
      if (settled.ok) return settled.rep;
      throw settled.err;
    },
    async race<T>(p: Promise<T>): Promise<{ kind: 'val'; val: T } | { kind: 'early'; res: EarlyResult }> {
      if (!promise) return { kind: 'val', val: await p };
      if (settled) return { kind: 'early', res: settled };
      // Prevent unhandledRejection when early wins and we subsequently tear down streams.
      p.catch(() => {});
      return Promise.race([p.then((val) => ({ kind: 'val' as const, val })), promise.then((res) => ({ kind: 'early' as const, res }))]);
    },
  };
}

/** Sends a body to the agent on conn as ChunkWriter chunks: bytes, or a
 * request's body as it arrives, rejecting with 413 too_large (and tearing down
 * the stream without an end marker so the agent keeps nothing) if it exceeds
 * limit bytes. Then writes the end marker and returns the line the agent
 * answers with; conn is closed. With earlyReply, listens concurrently for an
 * early agent reply (e.g. ENOSPC) and cancels upstream reads immediately. */
export async function sendChunks(
  conn: AgentStream,
  req: Request | Uint8Array,
  limit: number,
  opts: SendChunksOptions = {},
): Promise<Reply> {
  if (req instanceof Request && req.body && conn.stream instanceof MachineChannel) {
    const transfer = requestTransfer.get(req);
    if (transfer) {
      requestTransfer.delete(req);
      let grant: Awaited<ReturnType<MachineChannel['takeNativeSpliceHandle']>> | undefined;
      try {
        const raw = req.headers.get('content-length');
        const declared = raw !== null && /^\d+$/.test(raw) ? Number(raw) : undefined;
        if (declared !== undefined && declared > limit) throw new Fail('too_large', 413, `more than ${limit} bytes`);
        if (conn.reader.releaseRaw().length) throw Error('file stream already consumed');
        grant = await conn.stream.takeNativeSpliceHandle();
        const data = await transfer.upload(grant.handle, limit, declared, !!opts.leased, opts.signal ?? req.signal);
        return await readLine<Reply>({ line: async () => Buffer.from(data).toString('utf8') });
      } catch (error) {
        grant?.abort?.();
        conn.stream.destroy();
        if (error instanceof Error && error.message === 'too_large') throw new Fail('too_large', 413, `more than ${limit} bytes`);
        throw error;
      }
    }
  }
  const cw = new ChunkWriter(conn.stream);
  const put = (b: Uint8Array) => cw.write(b);
  const early = startEarlyReply(conn, opts.earlyReply);
  let finished = false;
  try {
    if (req instanceof Uint8Array) {
      if (req.byteLength > limit) throw new Fail('too_large', 413, `more than ${limit} bytes`);
      for (let off = 0; off < req.byteLength;) {
        const hit = early.peek();
        if (hit) {
          conn.stream.destroy();
          finished = true;
          return hit;
        }
        const end = Math.min(req.byteLength, off + (256 << 10));
        const step = await early.race(put(req.subarray(off, end)));
        if (step.kind === 'early') {
          conn.stream.destroy();
          if (step.res.ok) {
            finished = true;
            return step.res.rep;
          }
          throw step.res.err;
        }
        off = end;
      }
    } else if (req.body) {
      const cl = req.headers.get('Content-Length');
      const declared = cl !== null && /^\d+$/.test(cl) ? Number(cl) : -1;
      if (declared > limit) throw new Fail('too_large', 413, `more than ${limit} bytes`);
      const r = req.body.getReader();
      let n = 0;
      let stoppedEarly: Reply | undefined;
      try {
        for (;;) {
          const hit = early.peek();
          if (hit) {
            stoppedEarly = hit;
            await r.cancel().catch(() => {});
            break;
          }
          const readStep = await early.race(r.read());
          if (readStep.kind === 'early') {
            await r.cancel().catch(() => {});
            if (readStep.res.ok) {
              stoppedEarly = readStep.res.rep;
              break;
            }
            throw readStep.res.err;
          }
          const { done, value } = readStep.val;
          if (done) break;
          if (value.byteLength === 0) continue;
          if (n + value.byteLength > limit) {
            await r.cancel().catch(() => {});
            throw new Fail('too_large', 413, `more than ${limit} bytes`);
          }
          const writeStep = await early.race(put(value));
          if (writeStep.kind === 'early') {
            await r.cancel().catch(() => {});
            if (writeStep.res.ok) {
              stoppedEarly = writeStep.res.rep;
              break;
            }
            throw writeStep.res.err;
          }
          n += value.byteLength;
        }
      } finally {
        try {
          r.releaseLock();
        } catch {
          // already cancelled/released
        }
      }
      if (stoppedEarly) {
        conn.stream.destroy();
        finished = true;
        return stoppedEarly;
      }
      // A host that ends the body of a request whose client went away.
      if (req.signal.aborted || (declared >= 0 && n < declared)) throw new Error('unexpected EOF');
    }
    const preFinish = early.peek();
    if (preFinish) {
      conn.stream.destroy();
      finished = true;
      return preFinish;
    }
    await cw.finish();
    finished = true;
    if (early.promise) {
      const res = await early.promise;
      if (res.ok) return res.rep;
      throw res.err;
    }
    return await readLine<Reply>(conn.reader);
  } catch (e) {
    if (!finished) conn.stream.destroy();
    throw e;
  } finally {
    conn.reader.release();
    closeStream(conn.stream);
  }
}

export interface PipeOptions {
  /** Aborts the transfer: tears down both streams without an end marker so
   * the destination agent removes its temporary file (or preserves a lease). */
  readonly signal?: AbortSignal;
  /** Concurrently listen for an early error reply from the destination agent. */
  readonly earlyReply?: boolean;
  /** Bytes piped to the destination so far. */
  onProgress?(sent: number): void;
  /** All bytes have been sent to the destination and it is finishing the file. */
  onSent?(): void;
}

/** Pipes length bytes directly from a source agent's stream (`fs.read`) into a
 * destination agent's ChunkWriter stream (`fs.write`) on the
 * hub, without buffering the file in memory or routing bytes through the
 * client. Aborting, truncating, or exceeding limit destroys both streams
 * without writing the chunk end marker. With earlyReply, an early error from
 * the destination immediately aborts reading from the source. */
export async function pipeAgentChunks(
  src: AgentStream,
  dst: AgentStream,
  length: number,
  limit: number,
  opts: PipeOptions = {},
): Promise<Reply> {
  if (length > limit) {
    src.reader.release();
    src.stream.destroy();
    dst.reader.release();
    dst.stream.destroy();
    throw new Fail('too_large', 413, `more than ${limit} bytes`);
  }
  if (src.stream instanceof MachineChannel && dst.stream instanceof MachineChannel) {
    const from = src.stream,
      to = dst.stream;
    if (src.reader.releaseRaw().length || dst.reader.releaseRaw().length) {
      from.destroy();
      to.destroy();
      throw Error('file stream already consumed');
    }
    return readLine<Reply>({ line: () => from.copyTo(to, length, limit, opts) });
  }
  const cw = new ChunkWriter(dst.stream);
  const early = startEarlyReply(dst, opts.earlyReply);
  let srcClosed = false;
  let finished = false;
  const onAbort = () => {
    if (!srcClosed) src.stream.destroy();
    if (!finished) dst.stream.destroy();
  };
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    let left = length;
    let sent = 0;
    while (left > 0) {
      if (opts.signal?.aborted) throw new Error('aborted');
      const hit = early.peek();
      if (hit) {
        src.stream.destroy();
        dst.stream.destroy();
        finished = true;
        return hit;
      }
      const chunkStep = await early.race(src.reader.chunk(left));
      if (chunkStep.kind === 'early') {
        src.stream.destroy();
        dst.stream.destroy();
        if (chunkStep.res.ok) {
          finished = true;
          return chunkStep.res.rep;
        }
        throw chunkStep.res.err;
      }
      const chunk = chunkStep.val;
      if (!chunk || chunk.length === 0) throw new Error('unexpected EOF');
      if (sent + chunk.length > limit) throw new Fail('too_large', 413, `more than ${limit} bytes`);
      const writeStep = await early.race(cw.write(chunk));
      if (writeStep.kind === 'early') {
        src.stream.destroy();
        dst.stream.destroy();
        if (writeStep.res.ok) {
          finished = true;
          return writeStep.res.rep;
        }
        throw writeStep.res.err;
      }
      sent += chunk.length;
      left -= chunk.length;
      opts.onProgress?.(sent);
    }
    src.reader.release();
    closeStream(src.stream);
    srcClosed = true;
    if (opts.signal?.aborted) throw new Error('aborted');
    const preFinish = early.peek();
    if (preFinish) {
      dst.stream.destroy();
      finished = true;
      return preFinish;
    }
    opts.onSent?.();
    await cw.finish();
    finished = true;
    if (early.promise) {
      const res = await early.promise;
      if (res.ok) return res.rep;
      throw res.err;
    }
    return await readLine<Reply>(dst.reader);
  } catch (e) {
    if (!srcClosed) src.stream.destroy();
    if (!finished) dst.stream.destroy();
    throw e;
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    if (!srcClosed) {
      src.reader.release();
      closeStream(src.stream);
    }
    dst.reader.release();
    closeStream(dst.stream);
  }
}
