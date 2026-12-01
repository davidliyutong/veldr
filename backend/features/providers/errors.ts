// Failures of a provider, with what the user needs to fix them: which
// entry and model, the endpoint's HTTP status and its own error code
// (provider), and the endpoint's own error message as the failure's detail
// (shared/lib/fail.ts), cleaned of control characters and of anything that
// looks like a key. The code is translated by the web UI (codes, not
// prose); the endpoint's message is the endpoint's text, shown as it is
// after the translation.
import { Fail, type FailBody } from '#kernel/fail.ts';
import { sanitize } from '#shared/lib/redact.ts';

/** Which entry and model failed, and how the endpoint answered. */
export interface ProviderInfo {
  /** The registry entry's id. */
  id?: string;
  model?: string;
  /** The endpoint's HTTP status. */
  status?: number;
  /** The endpoint's own error code or type. */
  code?: string;
}

export class ProviderFail extends Fail {
  readonly provider: ProviderInfo;

  /** A failure with code and status of the entry and model provider names;
   * detail is what the endpoint (or the network) said. */
  constructor(code: string, status: number, provider: ProviderInfo = {}, o: { message?: string; detail?: string } = {}) {
    super(code, status, o.message ?? code, { detail: o.detail });
    this.provider = provider;
  }

  override body(): FailBody & { provider: ProviderInfo } {
    return { ...super.body(), provider: this.provider };
  }
}

/** The most of an error body read. */
const MAX_ERROR_BODY = 16 << 10;
/** The most of an endpoint's own error code kept. */
const MAX_UPSTREAM_CODE = 64;

/** The body's first bytes, as text. */
async function readSome(res: Response, limit = MAX_ERROR_BODY): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  try {
    while (n < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      n += value.byteLength;
    }
  } catch {
    // what was read is enough
  } finally {
    void reader.cancel().catch(() => {});
  }
  const buf = new Uint8Array(Math.min(n, limit));
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.byteLength, buf.byteLength - off);
    buf.set(c.subarray(0, take), off);
    off += take;
    if (off >= buf.byteLength) break;
  }
  return new TextDecoder().decode(buf);
}

/** The endpoint's code and message from an error body: OpenAI's and
 * Anthropic's {error: {message, type, code}}, {message}, or plain text. */
export function parseErrorBody(text: string): { code?: string; message?: string } {
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const e = (typeof j.error === 'object' && j.error ? j.error : j) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
    const message = str(e.message) ?? str(j.message) ?? str(j.detail) ?? (typeof j.error === 'string' ? str(j.error) : undefined);
    const code = str(e.code) ?? str(e.type) ?? str(e.status) ?? str(j.code);
    return { code, message };
  } catch {
    return { message: text.trim() || undefined };
  }
}

/** The failure an endpoint's error answer is. */
export async function upstreamFail(res: Response, o: { provider: string; model?: string; key?: string }): Promise<ProviderFail> {
  const parsed = parseErrorBody(await readSome(res));
  const upstreamCode = parsed.code ? sanitize(parsed.code, { key: o.key, max: MAX_UPSTREAM_CODE }) : '';
  const info: ProviderInfo = {
    id: o.provider,
    ...(o.model ? { model: o.model } : {}),
    status: res.status,
    ...(upstreamCode ? { code: upstreamCode } : {}),
  };
  const said = { message: `HTTP ${res.status}`, detail: parsed.message ? sanitize(parsed.message, { key: o.key }) : undefined };
  const quota = res.status === 402 || /insufficient_quota|quota|billing|credit/i.test(parsed.code ?? '');
  if (res.status === 401 || res.status === 403) return new ProviderFail('auth_failed', 502, info, said);
  if (quota) return new ProviderFail('quota_exceeded', 502, info, said);
  if (res.status === 429 || res.status === 529) return new ProviderFail('rate_limited', 429, info, said);
  if (res.status >= 500) return new ProviderFail('upstream_error', 502, info, said);
  return new ProviderFail('upstream_rejected', 502, info, said);
}

/** The failure of a request that got no answer: the network's error code
 * (ECONNREFUSED, ENOTFOUND, a refused redirect) as the detail. */
export function unreachable(e: unknown, o: { provider: string; model?: string; url: string }): ProviderFail {
  const err = e as { code?: unknown; cause?: { code?: unknown; message?: unknown }; message?: unknown };
  const code = [err.cause?.code, err.code].find((x) => typeof x === 'string') as string | undefined;
  const text = code ?? (typeof err.message === 'string' ? err.message : 'request failed');
  let host = '';
  try {
    host = new URL(o.url).host;
  } catch {
    // no host to name
  }
  return new ProviderFail(
    'upstream_unreachable',
    502,
    { id: o.provider, ...(o.model ? { model: o.model } : {}) },
    { message: 'unreachable', detail: host ? `${host}: ${text}` : text },
  );
}

/** An answer that is not what the API returns: why, for the log, and
 * what the endpoint answered instead when that is worth showing (said,
 * already cleaned of the entry's key). */
export const invalidResponse = (provider: string, model: string | undefined, why: string, said?: string) =>
  new ProviderFail('invalid_response', 502, { id: provider, ...(model ? { model } : {}) }, { message: why, detail: said });
