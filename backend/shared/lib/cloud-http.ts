// Both callers use administrator-configured Cloud origins, including
// local test servers. They never follow a redirect with a device code,
// authorization header or encrypted push payload.
import { readResponseBody, responseObject } from './response-body.ts';
import { credentialedRequest } from './credentialed-http.ts';

type CloudResponse = { ok: boolean; status: number; body: Record<string, unknown> };
export async function cloudRequest(
  fetchImpl: (url: string, init: RequestInit) => Promise<Response>,
  url: string,
  init: Pick<RequestInit, 'method' | 'headers' | 'body'>,
  signal: AbortSignal,
  purpose: 'control' | 'relay',
): Promise<CloudResponse> {
  const res = await credentialedRequest(`cloud-${purpose}`, fetchImpl, url, init, signal);
  const bytes = await readResponseBody(res, purpose === 'relay' ? 16 << 10 : 1 << 20, () => new Error('Cloud response too large'), signal);
  signal.throwIfAborted();
  // An HTML error page cannot override an authentication failure.
  const body = bytes.length ? responseObject(bytes) : {};
  if (!body && res.ok) throw new Error('Invalid Cloud response');
  return { ok: res.ok, status: res.status, body: body ?? {} };
}
