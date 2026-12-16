// Browser JSON endpoints only. OIDC navigation and live signaling have
// different lifetimes and never pass through this transport.
type Send = (input: string | URL, init?: RequestInit) => Promise<Response>;
type CloudRequest =
  | { purpose: 'config'; path: string }
  | { purpose: 'mobile' | 'portal'; path: string; method: string; headers: Record<string, string>; body?: unknown; signal?: AbortSignal };

const policy = {
  config: { bytes: 64 * 1024, ms: 5000, credentials: 'same-origin' },
  mobile: { bytes: 2 * 1024 * 1024, ms: 15000, credentials: 'include' },
  portal: { bytes: 2 * 1024 * 1024, ms: 15000, credentials: 'same-origin' },
} as const;

export async function cloudRequest(request: CloudRequest, send: Send = fetch) {
  const { bytes, ms, credentials } = policy[request.purpose];
  const caller = request.purpose === 'config' ? undefined : request.signal;
  caller?.throwIfAborted();
  const controller = new AbortController();
  const { signal } = controller;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const stop = () => controller.abort();
  const stopped = new Promise<never>((_, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        void reader?.cancel().catch(() => {});
        reject(new Error('network'));
      },
      { once: true },
    );
  });
  caller?.addEventListener('abort', stop, { once: true });
  const timer = setTimeout(stop, ms);
  async function receive() {
    const res = await send(request.path, {
      ...(request.purpose === 'config'
        ? { cache: 'no-store' as const }
        : {
            method: request.method,
            headers: request.headers,
            ...(request.body === undefined ? {} : { body: JSON.stringify(request.body) }),
          }),
      credentials,
      redirect: 'error',
      signal,
    });
    if (signal.aborted || res.redirected || (res.status >= 300 && res.status < 400) || Number(res.headers.get('content-length')) > bytes) {
      void res.body?.cancel().catch(() => {});
      throw new Error('network');
    }
    const { ok, status, statusText } = res;
    let data: unknown;
    if (res.body) {
      reader = res.body.getReader();
      // Account for decoded bytes even with compression or no length.
      let buffer = new Uint8Array(4096);
      let used = 0;
      try {
        while (true) {
          const part = await reader.read();
          signal.throwIfAborted();
          if (part.done) break;
          const end = used + part.value.byteLength;
          if (end > bytes) {
            void reader.cancel().catch(() => {});
            throw new Error('network');
          }
          if (end > buffer.length) {
            const grown = new Uint8Array(Math.min(bytes, Math.max(end, buffer.length * 2)));
            grown.set(buffer);
            buffer = grown;
          }
          buffer.set(part.value, used);
          used = end;
        }
      } finally {
        reader.releaseLock();
        reader = undefined;
      }
      if (used) {
        try {
          data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, used)));
        } catch {
          // Preserve an HTTP refusal, never a parser error quoting body text.
          if (ok) throw new Error('network');
        }
      }
    }
    if (ok && status !== 204 && data === undefined) throw new Error('network');
    return { ok, status, statusText, data };
  }
  try {
    const reply = await Promise.race([receive(), stopped]);
    signal.throwIfAborted();
    return reply;
  } catch {
    caller?.throwIfAborted();
    throw new Error('network');
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', stop);
  }
}
