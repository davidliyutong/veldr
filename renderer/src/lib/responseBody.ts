/** Read one complete payload without trusting its declared size or retaining
 * a separate allocation for each transport chunk. An undefined result means
 * the caller must choose its own over-limit behavior. */
export async function boundedBytes(response: Response, limit: number, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer> | undefined> {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new RangeError('Invalid byte limit');
  if (Number(response.headers.get('Content-Length')) > limit) {
    void response.body?.cancel().catch(() => {});
    return;
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });
  let bytes = new Uint8Array();
  let size = 0;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return bytes.subarray(0, size);
      if (value.byteLength > limit - size) return;
      const needed = size + value.byteLength;
      if (needed > bytes.length) {
        const next = new Uint8Array(Math.min(limit, Math.max(4096, needed, bytes.length * 2)));
        next.set(bytes);
        bytes = next;
      }
      bytes.set(value, size);
      size = needed;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}
