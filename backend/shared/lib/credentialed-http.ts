// The owning integration selects the endpoint and supplies only its own
// credentials. Never use this transport for public metadata or artifacts.
import { discardResponse, receiveResponse } from './response-body.ts';

type Purpose = 'model' | 'cloud-control' | 'cloud-relay' | 'usage' | 'renewal';
type Transport = (url: string, init: RequestInit) => Promise<Response>;

// Usage distinguishes a redirect from a failed connection. In particular
// a refused renewal must not be retried as a transient network error.
function redirectMode(purpose: Purpose): 'manual' | 'error' {
  switch (purpose) {
    case 'usage':
    case 'renewal':
      return 'manual';
    case 'model':
    case 'cloud-control':
    case 'cloud-relay':
      return 'error';
    default:
      throw new Error('Unknown request purpose');
  }
}

/** One attempt. The caller keeps the same deadline for the response body.
 * If a transport ignores cancellation, retire its eventual response here. */
export async function credentialedRequest(
  purpose: Purpose,
  send: Transport,
  url: string,
  init: Pick<RequestInit, 'method' | 'headers' | 'body'>,
  signal: AbortSignal,
): Promise<Response> {
  signal.throwIfAborted();
  const redirect = redirectMode(purpose);
  const res = await receiveResponse(
    () =>
      send(url, {
        method: init.method,
        headers: init.headers,
        ...(init.body === undefined ? {} : { body: init.body }),
        redirect,
        signal,
      }),
    signal,
  );
  const moved = res.status >= 300 && res.status < 400;
  if (signal.aborted || res.redirected || moved) {
    discardResponse(res);
    signal.throwIfAborted();
    if (moved && !res.redirected && redirect === 'manual') return new Response(null, { status: res.status });
    throw new Error('Redirect refused');
  }
  return res;
}
