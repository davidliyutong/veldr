// Bodies between HTTP and an agent's stream, without holding a file in
// memory: what the agent sends after its reply as a response body (a
// file's bytes, an archive's chunks), read as fast as the client takes it,
// and a request's body sent to the agent as chunks.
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
 * body's end (its response is a breakableResponse), so the client sees a
 * failed transfer rather than a complete one that is short (an archive has
 * no length to check). No reason: Bun prints the reason of a response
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
  return new ReadableStream<Uint8Array>(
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
}

/** Sends a body to the agent on conn as ChunkWriter chunks: bytes, or a
 * request's body as it arrives, rejecting with 413 too_large (and tearing down
 * the stream without an end marker so the agent keeps nothing) if it exceeds
 * limit bytes. Then writes the end marker and returns the line the agent
 * answers with; conn is closed. A body that breaks off (the client went away)
 * is not ended with the marker, so the agent keeps nothing of it: the error is
 * thrown. */
export async function sendChunks(conn: AgentStream, req: Request | Uint8Array, limit: number): Promise<Reply> {
  const cw = new ChunkWriter(conn.stream);
  const put = (b: Uint8Array) => cw.write(b);
  let finished = false;
  try {
    if (req instanceof Uint8Array) {
      if (req.byteLength > limit) throw new Fail('too_large', 413, `more than ${limit} bytes`);
      if (req.byteLength > 0) await put(req);
    } else if (req.body) {
      const cl = req.headers.get('Content-Length');
      const declared = cl !== null && /^\d+$/.test(cl) ? Number(cl) : -1;
      if (declared > limit) throw new Fail('too_large', 413, `more than ${limit} bytes`);
      const r = req.body.getReader();
      let n = 0;
      try {
        for (;;) {
          const { done, value } = await r.read();
          if (done) break;
          if (value.byteLength === 0) continue;
          if (n + value.byteLength > limit) {
            void r.cancel().catch(() => {});
            throw new Fail('too_large', 413, `more than ${limit} bytes`);
          }
          await put(value);
          n += value.byteLength;
        }
      } finally {
        r.releaseLock();
      }
      // A host that ends the body of a request whose client went away.
      if (req.signal.aborted || (declared >= 0 && n < declared)) throw new Error('unexpected EOF');
    }
    await cw.finish();
    finished = true;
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
   * the destination agent removes its temporary file. */
  readonly signal?: AbortSignal;
  /** Bytes piped to the destination so far. */
  onProgress?(sent: number): void;
  /** All bytes have been sent to the destination and it is finishing the file. */
  onSent?(): void;
}

/** Pipes length bytes directly from a source agent's stream (`fs.read`) into a
 * destination agent's ChunkWriter stream (`fs.write` or `files.upload`) on the
 * hub, without buffering the file in memory or routing bytes through the
 * client. Aborting, truncating, or exceeding limit destroys both streams
 * without writing the chunk end marker so the destination keeps nothing. */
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
  const cw = new ChunkWriter(dst.stream);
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
      const chunk = await src.reader.chunk(left);
      if (!chunk || chunk.length === 0) throw new Error('unexpected EOF');
      if (sent + chunk.length > limit) throw new Fail('too_large', 413, `more than ${limit} bytes`);
      await cw.write(chunk);
      sent += chunk.length;
      left -= chunk.length;
      opts.onProgress?.(sent);
    }
    src.reader.release();
    closeStream(src.stream);
    srcClosed = true;
    if (opts.signal?.aborted) throw new Error('aborted');
    opts.onSent?.();
    await cw.finish();
    finished = true;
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
