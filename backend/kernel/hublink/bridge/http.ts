// Unified server and client HTTP request bridging over ports (Hublink L1
// streams and MessagePorts).
import type { StreamKind } from '../../../shared/proto/hublink/frame';
import { classifyHttpStreamKind } from '../../../shared/proto/hublink/lanes';
import { HublinkStreamPort } from '../../../shared/proto/hublink/streamport';
import { Credit, Inbound, bytesStream, pump } from './flow';
import {
  BULK_WINDOW,
  BridgeStreamError,
  NULL_BODY,
  WINDOW,
  errMsg,
  isBridgeFrame,
  utf8Encoder,
  type BridgeFrame,
  type RequestHead,
  type StreamOpener,
  type StreamPort,
} from './wire';

export interface BridgeRequestOptions {
  /** Override error message when the underlying port closes mid-request. */
  readonly closeMessage?: string;
}

/** Server side of an HTTP request over a bridged stream/port. */
export async function serveHublinkRequest(
  port: StreamPort,
  head: RequestHead,
  handle: (req: Request) => Promise<Response>,
  sessionSignal?: AbortSignal,
): Promise<void> {
  const aborted = new AbortController();
  const credit = new Credit(WINDOW);
  let closed = false;
  const reqWin = port.streamKind === 'upload' ? BULK_WINDOW : WINDOW;
  const body = head.body
    ? new Inbound(
        (n) => port.post({ t: 'credit', n } satisfies BridgeFrame),
        () => {},
        {
          window: reqWin,
          onPause: () => port.pause?.(),
          onResume: () => port.resume?.(),
        },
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
  if (body && reqWin > WINDOW && !closed) {
    port.post({ t: 'credit', n: reqWin - WINDOW } satisfies BridgeFrame);
  }

  let res: Response;
  let req: Request | undefined;
  try {
    req = new Request(head.url, {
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
    // If the handler rejected or answered without reading req.body, release
    // any L1 pause immediately so response credit/abort frames still arrive.
    if (body && !req?.bodyUsed) {
      body.discard();
    }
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
    body?.discard();
    sessionSignal?.removeEventListener('abort', onSessionAbort);
    port.close();
  }
}

/** Client side of an HTTP request over an already-opened bridged stream/port. */
export function bridgeRequest(
  port: StreamPort,
  head: RequestHead,
  body: ReadableStream<Uint8Array> | null,
  signal?: AbortSignal,
  opts: BridgeRequestOptions = {},
): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const credit = new Credit(WINDOW);
    let inbound: Inbound | undefined;
    let settled = false;
    let finished = false;
    const finish = (cancelled = false) => {
      if (finished) return;
      finished = true;
      credit.end();
      signal?.removeEventListener('abort', abort);
      if (cancelled && port.cancel) port.cancel('aborted');
      else port.close();
    };
    const abort = () => {
      if (finished) return;
      port.post({ t: 'abort' } satisfies BridgeFrame);
      const e = new BridgeStreamError('aborted', 'aborted');
      inbound?.fail(e);
      if (!settled) {
        settled = true;
        reject(e);
      }
      finish(true);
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
              const resWin = port.streamKind === 'download' ? BULK_WINDOW : WINDOW;
              inbound = new Inbound(
                (n) => port.post({ t: 'credit', n } satisfies BridgeFrame),
                () => abort(),
                {
                  window: resWin,
                  onPause: () => port.pause?.(),
                  onResume: () => port.resume?.(),
                },
              );
              if (resWin > WINDOW) {
                port.post({ t: 'credit', n: resWin - WINDOW } satisfies BridgeFrame);
              }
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
            const e = new BridgeStreamError('hub_error', m.message);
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
        const msg = opts.closeMessage ?? (reason ? `hublink stream closed: ${reason}` : 'hublink stream closed');
        const e = new BridgeStreamError('closed', msg);
        inbound?.fail(e);
        if (!settled) {
          settled = true;
          reject(e);
        }
        finish();
      },
    );
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    if (!body) return;
    void pump(body, credit, (data) => port.post({ t: 'chunk', data } satisfies BridgeFrame))
      .then((complete) => {
        if (complete && !finished) port.post({ t: 'end' } satisfies BridgeFrame);
      })
      .catch(() => abort());
  });
}

/** Client helper: performs an HTTP request over an established HublinkSession or Multiplexer. */
export function sendHublinkRequest(
  session: StreamOpener,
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
    bodyStream = bytesStream(utf8Encoder.encode(req.body));
  } else if (req.body instanceof Uint8Array) {
    bodyStream = bytesStream(req.body);
  } else if (req.body) {
    bodyStream = req.body;
  }
  const head: RequestHead = { method: req.method, url: req.url, headers, body: bodyStream !== null };
  const openPayload = utf8Encoder.encode(JSON.stringify({ t: 'request', head }));
  let kind = req.kind;
  if (!kind) {
    let pathname = req.url;
    try {
      pathname = new URL(req.url).pathname;
    } catch {
      // keep raw path fallback
    }
    kind = classifyHttpStreamKind(req.method, pathname);
  }
  const stream = session.openStream({ kind, payload: openPayload });
  const port = new HublinkStreamPort('client', stream);
  return bridgeRequest(port, head, bodyStream, req.signal);
}
