// Failures of a provider, with what the user needs to fix them: the
// entry, the model, the endpoint's HTTP status and its own error message,
// cleaned of control characters and of anything that looks like a key.
// The code is translated by the web UI (codes, not prose); the endpoint's
// message is the endpoint's text, shown as it is beside the translation.
import { Fail } from '#kernel/fail.ts';

/** What an answer's detail carries. */
export interface ProviderErrorDetail {
  provider?: string;
  model?: string;
  /** The endpoint's HTTP status. */
  status?: number;
  /** The endpoint's own error code or type. */
  upstreamCode?: string;
  /** The endpoint's message, or the network's error code. */
  message?: string;
}

export class ProviderFail extends Fail {
  readonly detail: ProviderErrorDetail;

  constructor(code: string, status: number, detail: ProviderErrorDetail = {}, message = code) {
    super(code, status, message);
    this.detail = detail;
  }

  override body(): { error: string; message: string; detail: ProviderErrorDetail } {
    return { ...super.body(), detail: this.detail };
  }
}

/** The most of an error body read, and of its message kept. */
const MAX_ERROR_BODY = 16 << 10;
const MAX_MESSAGE = 300;

/** text without control characters, keys or bearer tokens, at most
 * MAX_MESSAGE characters. */
export function sanitize(text: string, key?: string): string {
  let s = text;
  if (key && key.length >= 4) s = s.split(key).join('[key]');
  s = s
    .replace(/\b(sk|pk|rk)-[A-Za-z0-9_-]{8,}/g, '[key]')
    .replace(/\bAIza[0-9A-Za-z_-]{16,}/g, '[key]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [key]')
    .replace(/\bx-(?:api|goog-api)-key:\s*\S+/gi, 'x-api-key: [key]')
    .replace(/\b(key|api_key|apikey|token)=[^\s&]+/gi, '$1=[key]')
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > MAX_MESSAGE ? s.slice(0, MAX_MESSAGE - 1) + '…' : s;
}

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
  const detail: ProviderErrorDetail = {
    provider: o.provider,
    ...(o.model ? { model: o.model } : {}),
    status: res.status,
    ...(parsed.code ? { upstreamCode: sanitize(parsed.code, o.key).slice(0, 64) } : {}),
    ...(parsed.message ? { message: sanitize(parsed.message, o.key) } : {}),
  };
  const quota = res.status === 402 || /insufficient_quota|quota|billing|credit/i.test(parsed.code ?? '');
  if (res.status === 401 || res.status === 403) return new ProviderFail('auth_failed', 502, detail, `HTTP ${res.status}`);
  if (quota) return new ProviderFail('quota_exceeded', 502, detail, `HTTP ${res.status}`);
  if (res.status === 429 || res.status === 529) return new ProviderFail('rate_limited', 429, detail, `HTTP ${res.status}`);
  if (res.status >= 500) return new ProviderFail('upstream_error', 502, detail, `HTTP ${res.status}`);
  return new ProviderFail('upstream_rejected', 502, detail, `HTTP ${res.status}`);
}

/** The failure of a request that got no answer: the network's error code
 * (ECONNREFUSED, ENOTFOUND, a refused redirect) as the message. */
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
    { provider: o.provider, ...(o.model ? { model: o.model } : {}), message: sanitize(host ? `${host}: ${text}` : text) },
    'unreachable',
  );
}

/** An answer that is not what the API returns. */
export const invalidResponse = (provider: string, model: string | undefined, why: string) =>
  new ProviderFail('invalid_response', 502, { provider, ...(model ? { model } : {}), message: why }, why);
