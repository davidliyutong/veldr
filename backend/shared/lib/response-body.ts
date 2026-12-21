// Buffer validated responses without retaining one object per network chunk.
// A complete JSON value at the byte limit is still invalid if more bytes follow.
import { waitForResult, waitForResource } from './wait.ts';

export function discardResponse(response: Response) {
  void response.body?.cancel().catch(() => {});
}

// Own only the response lifetime. Each caller chooses the destination,
// credentials and redirect policy before supplying the transport.
export function receiveResponse(start: () => Promise<Response>, signal: AbortSignal): Promise<Response> {
  return waitForResource(start, signal, discardResponse);
}

export class BoundedBody {
  private readonly chunks: Buffer[] = [];
  private block = Buffer.alloc(0);
  private used = 0;
  private size = 0;
  private readonly limit: number;

  constructor(limit: number) {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid response limit');
    this.limit = limit;
  }

  append(value: Uint8Array): boolean {
    if (value.byteLength > this.limit - this.size) return false;
    for (let from = 0; from < value.byteLength;) {
      if (this.used === this.block.length) {
        this.block = Buffer.allocUnsafe(Math.min(64 << 10, this.limit - this.size));
        this.chunks.push(this.block);
        this.used = 0;
      }
      const n = Math.min(this.block.length - this.used, value.byteLength - from);
      this.block.set(value.subarray(from, from + n), this.used);
      this.used += n;
      this.size += n;
      from += n;
    }
    return true;
  }

  bytes(): Buffer {
    return Buffer.concat(this.chunks, this.size);
  }
}

// Only the byte budget and cancellation are shared. The caller still owns
// destination, redirect and status handling, authentication and error codes.
export async function readResponseBody(res: Response, limit: number, tooLarge: () => Error, signal?: AbortSignal): Promise<Buffer> {
  const body = new BoundedBody(limit);
  await streamResponseBody(res, limit, tooLarge, (chunk) => body.append(chunk), signal);
  return body.bytes();
}

/** A synchronous consumer can hash and write large releases without retaining their bytes. */
export async function streamResponseBody(
  res: Response,
  limit: number,
  tooLarge: () => Error,
  write: (chunk: Uint8Array) => void,
  signal?: AbortSignal,
): Promise<void> {
  const length = Number(res.headers.get('content-length'));
  if (!Number.isSafeInteger(limit) || limit < 0 || (Number.isFinite(length) && length > limit)) {
    discardResponse(res);
    throw tooLarge();
  }
  if (!res.body) return;
  const reader = res.body.getReader();
  let remaining = limit;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await waitForResult(reader.read(), signal);
      signal?.throwIfAborted();
      if (done) return;
      if (value.byteLength > remaining) throw tooLarge();
      remaining -= value.byteLength;
      write(value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Invalid bytes must not become replacement characters in otherwise valid JSON. */
export function responseText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

export async function readBoundedText(res: Response, limit: number, tooLarge: () => Error, signal?: AbortSignal): Promise<string> {
  return responseText(await readResponseBody(res, limit, tooLarge, signal));
}

/** The caller decides whether a missing object is valid for this HTTP status. */
export function responseObject(bytes: Uint8Array): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(responseText(bytes));
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // No upstream text in diagnostics.
  }
}
