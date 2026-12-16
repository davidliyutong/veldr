// Failures of a provider, with what the user needs to fix them: which
// entry and model, the endpoint's HTTP status and its own error code
// (provider), and the endpoint's own error message as the failure's detail
// (shared/lib/fail.ts), cleaned of control characters and of anything that
// looks like a key. The code is translated by the web UI (codes, not
// prose); the endpoint's message is the endpoint's text, shown as it is
// after the translation.
import { readBoundedText } from '../../../backend/shared/lib/response-body.ts';
import { Fail, type FailBody } from '../../../backend/kernel/fail.ts';
import { sanitize } from '../../../backend/shared/lib/redact.ts';

import type { ProviderInfo } from '../shared/contract.ts';
export type { ProviderInfo } from '../shared/contract.ts';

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

// Even a short administrator-supplied key may be echoed verbatim.
// Redact before truncating the displayed diagnostic.
export function providerDetail(text: string, key?: string, max?: number) {
  if (key && key.length < 4 && text.includes(key)) return '';
  return sanitize(text, { key, max });
}

/** The failure an endpoint's error answer is. */
export async function upstreamFail(
  res: Response,
  o: { provider: string; model?: string; key?: string; signal?: AbortSignal },
): Promise<ProviderFail> {
  // A partial body may look like a complete quota error or cut through a
  // credential before redaction. Only the HTTP status survives a failed read.
  let parsed: ReturnType<typeof parseErrorBody> = {};
  try {
    parsed = parseErrorBody(await readBoundedText(res, MAX_ERROR_BODY, () => new Error('provider error too large'), o.signal));
  } catch {
    o.signal?.throwIfAborted();
  }
  const upstreamCode = parsed.code ? providerDetail(parsed.code, o.key, MAX_UPSTREAM_CODE) : '';
  const info: ProviderInfo = {
    id: o.provider,
    ...(o.model ? { model: o.model } : {}),
    status: res.status,
    ...(upstreamCode ? { code: upstreamCode } : {}),
  };
  const said = { message: `HTTP ${res.status}`, detail: parsed.message ? providerDetail(parsed.message, o.key) : undefined };
  const quota = res.status === 402 || /insufficient_quota|quota|billing|credit/i.test(parsed.code ?? '');
  if (res.status === 401 || res.status === 403) return new ProviderFail('auth_failed', 502, info, said);
  if (quota) return new ProviderFail('quota_exceeded', 502, info, said);
  if (res.status === 429 || res.status === 529) return new ProviderFail('rate_limited', 429, info, said);
  if (res.status >= 500) return new ProviderFail('upstream_error', 502, info, said);
  return new ProviderFail('upstream_rejected', 502, info, said);
}

/** The failure of a request that got no answer: the network's error code
 * (ECONNREFUSED, ENOTFOUND, a refused redirect) as the detail. */
export function unreachable(e: unknown, o: { provider: string; model?: string; url: string; key?: string }): ProviderFail {
  const err = (e ?? {}) as { code?: unknown; cause?: { code?: unknown; message?: unknown }; message?: unknown };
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
    { message: 'unreachable', detail: providerDetail(host ? `${host}: ${text}` : text, o.key) },
  );
}

/** An answer that is not what the API returns: why, for the log, and
 * what the endpoint answered instead when that is worth showing (said,
 * already cleaned of the entry's key). */
export const invalidResponse = (provider: string, model: string | undefined, why: string, said?: string) =>
  new ProviderFail('invalid_response', 502, { id: provider, ...(model ? { model } : {}) }, { message: why, detail: said });
