// The app's requests to the hub, and how their failures reach the user.
//
// The hub answers a failure as {error: code, message, detail?}
// (backend/shared/lib/fail.ts): the code is what the UI reads, the message
// is English for logs and developers, and the detail is what a program or
// service outside the hub said (a provider's or an agent's CLI's message,
// such as a usage limit and when it resets; git's refusal; the system's
// error), which no translation can say. Every helper that reads an answer
// makes an ApiError of a failed one (a feature may use a class of its own
// under it), and every place that shows a failure says it with errorText:
// the text of its code in the user's language, looked up under the
// feature's messages (makeErrorText) and then the common ones
// (`error.<code>`, i18n/errors), followed by the detail as it was said
// (withDetail). A code without a text is named in a translated generic
// text, followed by the detail, else by the hub's message: then the message
// is the only account of the failure there is. The hub's message is not
// shown beside a code that has a text: it is English whatever the user's
// language, and may hold details of the hub (paths, a schema's issues) that
// are the log's. An Error that is not an ApiError carries the app's own
// text, already translated.

import { hasMessage, t, type MessageNamespace } from '../i18n';

/** Where the common texts of failure codes are: `error.<code>`. */
export const ERROR_MESSAGES: MessageNamespace = 'error';

/** Codes of failures the app makes itself, besides the hub's. */
export const ClientCode = {
  /** The request did not reach the hub (fetch failed). */
  Network: 'network',
  /** The connection broke while the request was under way. */
  Disconnected: 'disconnected',
  /** The user cancelled it. */
  Cancelled: 'cancelled',
} as const;

/** The code of an answer that gave none: its HTTP status as http_NNN. */
export const httpCode = (status: number): string => `http_${status}`;

/** A failed request: the code the hub or the machine gave (or a ClientCode,
 * or http_NNN for an answer without one), its message for the log, the
 * HTTP status (0 when there was no answer), and what a program outside the
 * hub said about it (detail). */
export class ApiError extends Error {
  /** What a program or service outside the hub said (the answer's detail:
   * backend/shared/lib/fail.ts Fail.detail), shown as it is after the
   * code's text; undefined when nothing was said. */
  detail?: string;

  constructor(
    readonly code: string,
    message = code,
    readonly status = 0,
    detail?: string,
  ) {
    super(message);
    this.name = 'ApiError';
    if (detail) this.detail = detail;
  }
}

/** A failure's text followed by what a program said about it, when it
 * said something. */
export const withDetail = (text: string, detail?: string): string => (detail ? t('failure.withDetail', { text, detail }) : text);

/** The hub's message of e when it says more than the code (without the
 * "code: " an agent's refusal puts before it). */
export function hubMessage(e: ApiError): string | undefined {
  const m = e.message.startsWith(`${e.code}: `) ? e.message.slice(e.code.length + 2) : e.message;
  return m && m !== e.code ? m : undefined;
}

/** A failure as the user reads it by its code (knownCodeText), with what
 * a program said (detail); a code without a text is named in the generic
 * text, with the detail, else with the hub's message, the only words there
 * are about it. */
export function apiErrorText(e: ApiError, ...namespaces: MessageNamespace[]): string {
  const known = knownCodeText(e.code, ...namespaces);
  if (known !== undefined) return withDetail(known, e.detail);
  return withDetail(t('failure.unexpected', { code: e.code }), e.detail ?? hubMessage(e));
}

/** The text of a failure code when there is one: the first of
 * `<namespace>.<code>` that has a message, then the common `error.<code>`. */
export function knownCodeText(code: string, ...namespaces: MessageNamespace[]): string | undefined {
  for (const ns of [...namespaces, ERROR_MESSAGES]) {
    const k = `${ns}.${code}`;
    if (hasMessage(k)) return t(k);
  }
  return undefined;
}

/** The text of a failure code (knownCodeText), else the generic text
 * naming the code. */
export const codeText = (code: string, ...namespaces: MessageNamespace[]): string =>
  knownCodeText(code, ...namespaces) ?? t('failure.unexpected', { code });

type ErrorClass = abstract new (...args: never[]) => ApiError;

/** The texts of failures of a feature's own class (makeErrorText). */
const texts: Array<[ErrorClass, (e: ApiError) => string]> = [];

/** Any failure as the user reads it: an ApiError by its class's text (a
 * feature's makeErrorText) or its code's (apiErrorText), any other Error by
 * its message, which the app wrote. */
export function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    // The most derived class with a text of its own.
    let best: [ErrorClass, (e: ApiError) => string] | undefined;
    for (const x of texts) if (e instanceof x[0] && (!best || x[0].prototype instanceof best[0])) best = x;
    return best ? best[1](e) : apiErrorText(e);
  }
  if (e instanceof Error) return e.message || e.name;
  return String(e);
}

/** A function that says a failure as the user reads it, which errorText
 * uses for failures of type too: special answers for codes with a text of
 * their own, else the message `${prefix}.${code}` followed by the
 * failure's detail (detail, when given, says the two instead), else
 * fallback (default: apiErrorText, the common text of the code with the
 * detail), which says a failure of type without errorText (that would come
 * back here). A failure of another class is errorText's. One call per
 * class, at its module's top level: the first one is the class's. */
export function makeErrorText<E extends ApiError>(
  type: abstract new (...args: never[]) => E,
  prefix: MessageNamespace,
  o: { special?: (e: E) => string | undefined; detail?: (e: E, text: string) => string; fallback?: (e: unknown) => string } = {},
): (e: unknown) => string {
  const own = (e: E): string => {
    const s = o.special?.(e);
    if (s !== undefined) return s;
    const k = `${prefix}.${e.code}`;
    if (hasMessage(k)) return o.detail ? o.detail(e, t(k)) : withDetail(t(k), e.detail);
    return o.fallback ? o.fallback(e) : apiErrorText(e);
  };
  texts.push([type, own as (e: ApiError) => string]);
  return (e) => (e instanceof type ? own(e) : o.fallback ? o.fallback(e) : errorText(e));
}

/** What a failed answer's JSON may hold. */
export interface AnswerBody {
  error?: string;
  message?: string;
  detail?: unknown;
  [key: string]: unknown;
}

/** An answer's JSON as it is (an ok answer's may be a list or null); {}
 * when it has none (the status says it). */
export async function jsonBody(r: Response): Promise<AnswerBody> {
  try {
    return (await r.json()) as AnswerBody;
  } catch {
    return {};
  }
}

/** The code of a failed answer: the body's, or the status as http_NNN. */
export const failureCode = (r: { status: number }, j: AnswerBody): string =>
  typeof j.error === 'string' && j.error ? j.error : httpCode(r.status);

/** What a program outside the hub said about a failed answer (its body's
 * detail), if anything. */
export const failureDetail = (j: AnswerBody): string | undefined => (typeof j.detail === 'string' && j.detail ? j.detail : undefined);

/** A `fail` for answer: the failure make makes of the body's code, message
 * and detail and the status (the status's text when the body has no
 * message). An ApiError make leaves without the detail gets it. */
export const failureOf =
  (make: (code: string, message: string, status: number, detail?: string) => Error) =>
  (r: Response, j: AnswerBody): Error => {
    const detail = failureDetail(j);
    const e = make(failureCode(r, j), typeof j.message === 'string' ? j.message : r.statusText, r.status, detail);
    if (e instanceof ApiError && detail && e.detail === undefined) e.detail = detail;
    return e;
  };

/** The ApiError of a failed answer. */
export const apiFailure = failureOf((code, message, status, detail) => new ApiError(code, message, status, detail));

/** The answer's JSON, or the failure `fail` makes of an answer that is
 * not ok (from its status and what its body holds; an ApiError by
 * default). */
export async function answer<T>(r: Response, fail: (r: Response, j: AnswerBody) => Error = apiFailure): Promise<T> {
  const j = await jsonBody(r);
  if (!r.ok) throw fail(r, j);
  return j as T;
}

/** The header that carries a failure's code where the answer's body is
 * its message as plain text (backend/shared/lib/fail.ts ERROR_CODE_HEADER:
 * a file or a download, which a browser tab may show). */
export const ERROR_CODE_HEADER = 'X-Error-Code';

/** The ApiError of a failed answer whose body is plain text. */
export const plainFailure = (r: Response): ApiError =>
  new ApiError(r.headers.get(ERROR_CODE_HEADER) || httpCode(r.status), r.statusText, r.status);

/** fetch whose failure to reach the hub is an ApiError (network); one the
 * signal aborted stays the AbortError it is. */
export async function request(input: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(input, init);
  } catch (e) {
    if (init?.signal?.aborted) throw e;
    throw new ApiError(ClientCode.Network, e instanceof Error ? e.message : String(e));
  }
}

/** The fetch options of a request with a JSON body (none: no body and no
 * Content-Type), with the caller's other headers. */
export function jsonInit(method: string, body?: unknown, headers: Record<string, string> = {}): RequestInit {
  if (body === undefined) return { method, headers, body: undefined };
  return { method, headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) };
}
