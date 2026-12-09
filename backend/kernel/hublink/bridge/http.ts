// Server and client HTTP request bridging over Hublink L1 streams.
import type { StreamKind } from '#shared/proto/hublink/frame.ts';
import type { HublinkSession } from '#shared/proto/hublink/session.ts';
import { Credit, Inbound, bytesStream, pump } from './flow.ts';
import { HublinkStreamPort } from '#shared/proto/hublink/streamport.ts';
import { NULL_BODY, WINDOW, errMsg, isBridgeFrame, type BridgeFrame, type RequestHead, type StreamPort } from './wire.ts';

/** Server side of an HTTP request stream over hublink. */
export async function serveHublinkRequest(
  port: StreamPort,
  head: RequestHead,
  handle: (req: Request) => Promise<Response>,
  sessionSignal?: AbortSignal,
): Promise<void> {
  const aborted = new AbortController();
  const credit = new Credit(WINDOW);
  let closed = false;
  const body = head.body
    ? new Inbound(
        (n) => port.post({ t: 'credit', n } satisfies BridgeFrame),
        () => {},
      )
    : undefined;
  const gone = () => {
    aborted.abort();
    body?.fail(new Error('aborted'));
    credit.end();
  };
  const onSessionAbort = () => {
    closed = true;
    gone();
    port.close();
  };
  if (sessionSignal?.aborted) {
    onSessionAbort();
    return;
  }
  sessionSignal?.addEventListener('abort', onSessionAbort, { once: true });

  port.listen(
    (m) => {
      if (!isBridgeFrame(m)) return;
      switch (m.t) {
        case 'chunk':
          body?.push(m.data);
          return;
        case 'end':
          body?.end();
          return;
        case 'abort':
          gone();
          return;
        case 'credit':
          credit.give(m.n);
          return;
      }
    },
    () => {
      closed = true;
      gone();
    },
  );

  let res: Response;
  try {
    const req = new Request(head.url, {
      method: head.method,
      headers: head.headers,
      body: body?.stream,
      signal: aborted.signal,
      ...({ duplex: 'half' } as object),
    });
    res = await handle(req);
  } catch (e) {
    res = Response.json({ error: 'internal', message: errMsg(e) }, { status: 500 });
  }
  try {
    if (closed || aborted.signal.aborted) {
      void res.body?.cancel().catch(() => {});
      return;
    }
    const headers: [string, string][] = [];
    res.headers.forEach((v, k) => {
      if (k !== 'set-cookie') headers.push([k, v]);
    });
    for (const c of res.headers.getSetCookie()) headers.push(['set-cookie', c]);
    port.post({ t: 'head', head: { status: res.status, statusText: res.statusText, headers } } satisfies BridgeFrame);
    if (head.method === 'HEAD' || NULL_BODY.has(res.status)) {
      void res.body?.cancel().catch(() => {});
      return;
    }
    if (!res.body) {
      port.post({ t: 'end' } satisfies BridgeFrame);
      return;
    }
    try {
      if (await pump(res.body, credit, (data) => port.post({ t: 'chunk', data } satisfies BridgeFrame))) {
        port.post({ t: 'end' } satisfies BridgeFrame);
      }
    } catch (e) {
      if (!closed) port.post({ t: 'error', message: errMsg(e) } satisfies BridgeFrame);
    }
  } finally {
    sessionSignal?.removeEventListener('abort', onSessionAbort);
    port.close();
  }
}

/** Client helper: performs an HTTP request over an established HublinkSession. */
export function sendHublinkRequest(
  session: HublinkSession,
  req: {
    method: string;
    url: string;
    headers?: Record<string, string> | [string, string][];
    body?: Uint8Array | string | ReadableStream<Uint8Array> | null;
    kind?: Extract<StreamKind, 'request' | 'upload' | 'download'>;
    signal?: AbortSignal;
  },
): Promise<Response> {
  const headers: [string, string][] = Array.isArray(req.headers) ? req.headers : Object.entries(req.headers ?? {});
  let bodyStream: ReadableStream<Uint8Array> | null = null;
  if (typeof req.body === 'string') {
    bodyStream = bytesStream(new Uint8Array(Buffer.from(req.body, 'utf8')));
  } else if (req.body instanceof Uint8Array) {
    bodyStream = bytesStream(req.body);
  } else if (req.body) {
    bodyStream = req.body;
  }
  const head: RequestHead = { method: req.method, url: req.url, headers, body: bodyStream !== null };
  const openPayload = Buffer.from(JSON.stringify({ t: 'request', head }), 'utf8');
  const stream = session.openStream({ kind: req.kind ?? 'request', payload: openPayload });
  const port = new HublinkStreamPort('client', stream);

  return new Promise<Response>((resolve, reject) => {
    const credit = new Credit(WINDOW);
    let inbound: Inbound | undefined;
    let settled = false;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      credit.end();
      req.signal?.removeEventListener('abort', abort);
      port.close();
    };
    const abort = () => {
      if (finished) return;
      port.post({ t: 'abort' } satisfies BridgeFrame);
      const e = new Error('aborted');
      inbound?.fail(e);
      if (!settled) {
        settled = true;
        reject(e);
      }
      finish();
    };
    port.listen(
      (m) => {
        if (!isBridgeFrame(m)) return;
        switch (m.t) {
          case 'head': {
            if (settled) return;
            settled = true;
            const empty = head.method === 'HEAD' || NULL_BODY.has(m.head.status);
            if (!empty) {
              inbound = new Inbound(
                (n) => port.post({ t: 'credit', n } satisfies BridgeFrame),
                () => abort(),
              );
            }
            resolve(
              new Response(inbound?.stream ?? null, {
                status: m.head.status,
                statusText: m.head.statusText,
                headers: m.head.headers,
              }),
            );
            if (empty) finish();
            return;
          }
          case 'chunk':
            inbound?.push(m.data);
            return;
          case 'end':
            inbound?.end();
            finish();
            return;
          case 'error': {
            const e = new Error(m.message);
            inbound?.fail(e);
            if (!settled) {
              settled = true;
              reject(e);
            }
            finish();
            return;
          }
          case 'credit':
            credit.give(m.n);
            return;
        }
      },
      () => {
        if (finished) return;
        const reason = port.closeReason;
        const e = new Error(reason ? `hublink stream closed: ${reason}` : 'hublink stream closed');
        inbound?.fail(e);
        if (!settled) {
          settled = true;
          reject(e);
        }
        finish();
      },
    );
    if (req.signal?.aborted) return abort();
    req.signal?.addEventListener('abort', abort, { once: true });
    if (!bodyStream) return;
    void pump(bodyStream, credit, (data) => port.post({ t: 'chunk', data } satisfies BridgeFrame))
      .then((complete) => {
        if (complete && !finished) port.post({ t: 'end' } satisfies BridgeFrame);
      })
      .catch(() => abort());
  });
}
