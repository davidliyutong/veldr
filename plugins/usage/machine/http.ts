// The limits' requests: to the providers' fixed hosts with fetch, which
// goes through the proxy of HTTPS_PROXY / HTTP_PROXY unless NO_PROXY names
// the host (Bun's fetch reads them from the agent's environment at each
// request), keeps its connections for the next poll, follows no redirect
// (a 3xx is an error, http_<n>, so credentials reach the fixed hosts
// only), times out after UsageTiming.requestMs and reads at most MAX_BODY
// of an answer; and to Antigravity's language server on loopback only
// (127.0.0.1 or ::1), through no proxy, its own certificate accepted there
// alone.
//
// No error carries a request's headers or an answer's body: they hold
// tokens.
import * as http from 'node:http';
import * as https from 'node:https';
import { credentialedRequest } from '../../../backend/shared/lib/credentialed-http.ts';
import { createOutboundFetch } from '../../../backend/shared/lib/outbound.ts';
import { BoundedBody, discardResponse, readResponseBody, responseObject } from '../../../backend/shared/lib/response-body.ts';
import { ACCOUNT_URLS, type Account, type UsageEnv } from './env.ts';

/** Bounds a provider's answer. */
export const MAX_BODY = 4 << 20;

/** A request that failed: code for the account (network, unauthorized,
 * rate_limited, http_<n>, bad_response), retryAfter in seconds for a 429. */
export class HttpError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfter: number;

  constructor(code: string, status = 0, retryAfter = 0) {
    super(code);
    this.name = 'HttpError';
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

async function bodyOf(res: Response, max: number, signal: AbortSignal): Promise<Buffer> {
  try {
    return await readResponseBody(res, max, () => new HttpError('bad_response'), signal);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError('network');
  }
}

type AccountEndpoint = keyof typeof ACCOUNT_URLS;

function usageTransport(e: UsageEnv): (url: string, init: RequestInit) => Promise<Response> {
  if (e.fetch) return e.fetch;
  return createOutboundFetch({
    policy: { kind: 'credentialed' },
    env: () => ({ ...process.env, ...e.env }),
  });
}

/** Account reads take only a known feed. The renewal endpoint is never
 * a destination for an account's authorization headers. */
export async function getJSON(e: UsageEnv, endpoint: AccountEndpoint, headers: Record<string, string>): Promise<Record<string, unknown>> {
  if (!Object.hasOwn(ACCOUNT_URLS, endpoint)) throw new HttpError('bad_response');
  const signal = AbortSignal.any([e.signal, AbortSignal.timeout(e.t.requestMs)]);
  let res: Response;
  try {
    res = await credentialedRequest(
      'usage',
      usageTransport(e),
      e.urls[endpoint],
      {
        method: 'GET',
        headers: { Accept: 'application/json', 'User-Agent': 'usage-monitor', ...headers },
      },
      signal,
    );
  } catch {
    throw new HttpError('network');
  }
  if (!res.ok) discardResponse(res);
  if (res.status === 401 || res.status === 403) throw new HttpError('unauthorized', res.status);
  if (res.status === 429) throw new HttpError('rate_limited', res.status, retryAfter(res.headers.get('Retry-After') ?? '', e.now()));
  if (res.status < 200 || res.status > 299) throw new HttpError(`http_${res.status}`, res.status);
  const m = responseObject(await bodyOf(res, MAX_BODY, signal));
  if (!m) throw new HttpError('bad_response');
  return m;
}

/** Posts the Kimi renewal form and returns the status and the JSON object it
 * answers ({} when it is none). The request is not ended with the poll
 * once sent (UsageEnv.signal is not its): an answer that spends a refresh
 * token must be read. Network failures are HttpError network. */
export async function postForm(
  e: UsageEnv,
  headers: Record<string, string>,
  form: string,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const signal = AbortSignal.timeout(e.t.requestMs);
  let res: Response;
  try {
    e.signal.throwIfAborted();
    res = await credentialedRequest(
      'renewal',
      usageTransport(e),
      e.urls.kimiToken,
      {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: form,
      },
      signal,
    );
  } catch {
    throw new HttpError('network');
  }
  const data = await bodyOf(res, 1 << 20, signal);
  return { status: res.status, body: responseObject(data) ?? {} };
}

/** Reads a Retry-After header (seconds or an HTTP date): 60 s when it says
 * nothing usable, at most a day. now in ms. */
export function retryAfter(h: string, now: number): number {
  h = h.trim();
  let s = 60;
  if (/^\d+$/.test(h) && Number(h) > 0) s = Number(h);
  else if (h !== '' && !/^\d+$/.test(h)) {
    const t = Date.parse(h);
    if (!Number.isNaN(t) && Math.trunc((t - now) / 1000) > 0) s = Math.trunc((t - now) / 1000);
  }
  return Math.min(s, 86_400);
}

/** a marked with the error of a request. */
export function failed(a: Account, err: unknown): Account {
  if (!(err instanceof HttpError)) return { ...a, status: 'error', code: 'failed' };
  if (err.code === 'unauthorized') return { ...a, status: 'unauth', code: err.code };
  return { ...a, status: 'error', code: err.code, retryAfter: err.retryAfter || undefined };
}

/** The only hosts localPost will ever contact: IPv4 or IPv6 loopback. */
export type LoopbackHost = '127.0.0.1' | '::1';

/** Posts body to the local language server on loopback (127.0.0.1 or ::1)
 * port, whatever a URL would name, through no proxy (node:http dials the
 * address itself), its self-signed certificate accepted (over https: on
 * loopback only), no connection kept; the JSON object it answers, or
 * HttpError (network when it could not be asked). */
export function localPost(
  port: number,
  scheme: 'https' | 'http',
  path: string,
  headers: Record<string, string>,
  body: string,
  ms: number,
  signal?: AbortSignal,
  host: LoopbackHost = '127.0.0.1',
): Promise<Record<string, unknown>> {
  if (signal?.aborted || (host !== '127.0.0.1' && host !== '::1')) return Promise.reject(new HttpError('network'));
  return new Promise((resolve, reject) => {
    const o: https.RequestOptions = {
      host,
      family: host === '::1' ? 6 : 4,
      port,
      path,
      method: 'POST',
      headers: { Accept: 'application/json', 'User-Agent': 'usage-monitor', ...headers, 'Content-Length': Buffer.byteLength(body) },
      agent: false,
      timeout: ms,
      signal,
    };
    let settled = false;
    const done = (f: () => void) => {
      if (!settled) {
        settled = true;
        f();
      }
    };
    const onResponse = (res: http.IncomingMessage) => {
      const bytes = new BoundedBody(MAX_BODY);
      res.on('data', (chunk: Buffer) => {
        if (!settled && !bytes.append(chunk)) {
          done(() => reject(new HttpError('bad_response')));
          res.destroy();
        }
      });
      res.on('error', () => done(() => reject(new HttpError('network'))));
      res.on('end', () =>
        done(() => {
          const st = res.statusCode ?? 0;
          if (st < 200 || st > 299) return reject(new HttpError(`http_${st}`, st));
          const m = responseObject(bytes.bytes());
          return m ? resolve(m) : reject(new HttpError('bad_response'));
        }),
      );
    };
    const req = scheme === 'https' ? https.request({ ...o, rejectUnauthorized: false }, onResponse) : http.request(o, onResponse);
    const timer = setTimeout(() => req.destroy(new Error('timeout')), ms);
    req.on('close', () => clearTimeout(timer));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => done(() => reject(new HttpError('network'))));
    req.end(body);
  });
}
