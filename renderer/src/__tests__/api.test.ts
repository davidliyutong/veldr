import { afterEach, describe, expect, it, vi } from 'vitest';
import snapshot from '../../../spec/hub-api/snapshot.json';
import terminal from '../../../plugins/terminals/hub-api.json';
import chat from '../../../plugins/chat/hub-api.json';
import {
  answer,
  apiErrorText,
  ApiError,
  ClientCode,
  codeText,
  ERROR_CODE_HEADER,
  errorText,
  failureOf,
  jsonBody,
  jsonInit,
  makeErrorText,
  plainFailure,
  request,
  withDetail,
} from '../lib/api';
import { setLocale, t } from '../i18n';
import { packageLabel } from '../i18n/runtime';
import { en } from '../i18n/en';
import { zhCN } from '../i18n/zh-CN';
import { UploadCancelled, UploadDisconnected } from '../lib/files';
import { TermError } from '@workspace/terminal/protocol';

class FeatureError extends ApiError {}

const json = (status: number, body: unknown, statusText = '') =>
  new Response(JSON.stringify(body), { status, statusText, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  setLocale('en');
  vi.unstubAllGlobals();
});

it('shares ApiError across terminal and upload failures and preserves client codes', () => {
  const cancelled = new UploadCancelled();
  const disconnected = new UploadDisconnected();
  for (const e of [new TermError('busy'), cancelled, disconnected]) expect(e).toBeInstanceOf(ApiError);
  expect([cancelled.code, disconnected.code]).toEqual([ClientCode.Cancelled, ClientCode.Disconnected]);
});

describe('answer', () => {
  const fail = failureOf((code, message) => new FeatureError(code, message));

  it('gives the JSON of an answer that is ok, {} when it has none', async () => {
    expect(await answer(json(200, { a: 1 }), fail)).toEqual({ a: 1 });
    expect(await answer(new Response('', { status: 200 }), fail)).toEqual({});
    // A list, or null, stays what it is.
    expect(await answer(json(200, [1]), fail)).toEqual([1]);
    expect(await answer(json(200, null), fail)).toBeNull();
    expect(await jsonBody(new Response('not json', { status: 200 }))).toEqual({});
  });

  it('throws the failure with the body’s code and message, or the status', async () => {
    await expect(answer(json(400, { error: 'busy', message: 'm' }), fail)).rejects.toMatchObject({ code: 'busy', message: 'm' });
    const e = await answer(new Response('oops', { status: 502, statusText: 'Bad Gateway' }), fail).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(FeatureError);
    expect(e).toMatchObject({ code: 'http_502', message: 'Bad Gateway' });
  });

  it('makes an ApiError with the status by default', async () => {
    const e = await answer(json(403, { error: 'forbidden', message: 'not allowed' })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ code: 'forbidden', message: 'not allowed', status: 403 });
    expect((e as ApiError).detail).toBeUndefined();
  });

  it('keeps what a program said (the body’s detail), also on a feature’s class that does not take it', async () => {
    const body = { error: 'busy', message: 'operation failed', detail: 'EBUSY' };
    for (const failure of [undefined, fail]) {
      await expect(answer(json(400, body), failure)).rejects.toMatchObject({ code: body.error, detail: body.detail });
    }
    // Only text is a detail.
    expect(((await answer(json(400, { error: 'x', detail: { a: 1 } })).catch((x: unknown) => x)) as ApiError).detail).toBeUndefined();
  });

  it('reads the code of a plain-text failure from its header', () => {
    const r = new Response('is a directory\n', { status: 400, headers: { [ERROR_CODE_HEADER]: 'is_dir' } });
    expect(plainFailure(r)).toMatchObject({ code: 'is_dir', status: 400 });
    expect(plainFailure(new Response('x', { status: 503 })).code).toBe('http_503');
  });

  it('wraps network failures and preserves both signal and transport cancellations', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    const e = await request('/api/x').catch((x: unknown) => x);
    expect(e).toMatchObject({ code: ClientCode.Network });
    expect(errorText(e)).toBe(t('error.network'));
    const ac = new AbortController();
    ac.abort();
    const cancelled = new Error('cancelled by caller');
    vi.stubGlobal('fetch', () => Promise.reject(cancelled));
    await expect(request('/api/x', { signal: ac.signal })).rejects.toBe(cancelled);
    const aborted = new DOMException('aborted', 'AbortError');
    vi.stubGlobal('fetch', () => Promise.reject(aborted));
    await expect(request('/api/x', undefined, FeatureError)).rejects.toBe(aborted);
  });
});

describe('jsonInit', () => {
  it('sends a body as JSON with its type, and none without', () => {
    expect(jsonInit('POST', { a: 1 })).toEqual({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    expect(jsonInit('PUT', { a: 1 }, { 'X-Request-ID': 's' }).headers).toEqual({
      'Content-Type': 'application/json',
      'X-Request-ID': 's',
    });
    const none = jsonInit('GET', undefined, { 'X-Request-ID': 's' });
    expect(none.headers).toEqual({ 'X-Request-ID': 's' });
    expect(none.body).toBeUndefined();
  });
});

describe('error texts', () => {
  it('say a code in the user’s language, never the hub’s message', () => {
    const e = new ApiError('forbidden', 'not allowed', 403);
    expect(errorText(e)).toBe(t('error.forbidden'));
    setLocale('zh-CN');
    expect(errorText(e)).toBe('你的权限不允许这样做。');
    expect(errorText(e)).not.toContain('not allowed');
  });

  it('follow a code’s text with what a program said, as it said it, in every language', () => {
    const said = "You've hit your limit · resets 3pm (Asia/Shanghai)";
    const e = new ApiError('rate_limited', `service: ${said}`, 429, said);
    expect(errorText(e)).toBe(`${t('error.rate_limited')} — ${said}`);
    setLocale('zh-CN');
    expect(errorText(e)).toBe(`已达到用量或频率上限，请稍后再试。——${said}`);
    expect(errorText(e)).not.toContain('service:');
    expect(withDetail('文本', undefined)).toBe('文本');
  });

  it('name a code without a text in the generic one, with what was said, else the hub’s message', () => {
    const unexpected = t('failure.unexpected', { code: 'no_such_code' });
    expect(codeText('no_such_code')).toBe(unexpected);
    // The hub's message is the only account of an unknown failure there is.
    expect(errorText(new ApiError('no_such_code', 'the store is locked'))).toBe(`${unexpected} — the store is locked`);
    // An agent's refusal puts its code before its message.
    expect(errorText(new ApiError('no_such_code', 'no_such_code: the store is locked'))).toBe(`${unexpected} — the store is locked`);
    // What a program said goes before the hub's message; a message that is the code says nothing.
    expect(errorText(new ApiError('no_such_code', 'internal', 500, 'EIO: i/o error'))).toBe(`${unexpected} — EIO: i/o error`);
    expect(errorText(new ApiError('no_such_code'))).toBe(unexpected);
  });

  it('looks up namespaces in order before the shared message', () => {
    expect(codeText('not_found', 'conversation.error', 'backend')).toBe(t('conversation.error.not_found'));
    expect(codeText('forbidden', 'backend')).toBe(t('error.forbidden'));
    expect(apiErrorText(new ApiError('not_found', 'internal', 404, 'ENOENT'), 'backend')).toBe(`${t('backend.not_found')} — ENOENT`);
  });

  it('uses an installed package’s error messages only for its registration lifetime', () => {
    const label = packageLabel('backend.package_issue', { en: 'Package issue' }, true);
    try {
      expect(codeText('package_issue', 'backend')).toBe('Package issue');
    } finally {
      label.dispose();
    }
    expect(codeText('package_issue', 'backend')).toBe(t('failure.unexpected', { code: 'package_issue' }));
  });

  it('dispatches to the most specific registered class and delegates unrelated failures', () => {
    class DetailError extends FeatureError {}
    const text = makeErrorText(FeatureError, 'backend', {
      special: (e) => (e.code === 'busy' ? 'own' : undefined),
      fallback: () => 'fallback',
    });
    const detailed = makeErrorText(DetailError, 'backend', { detail: (e, s) => `${s} [${e.detail}]` });
    const own = new FeatureError('busy');
    expect(text(own)).toBe('own');
    expect(detailed(own)).toBe('own');
    expect(errorText(new DetailError('busy', 'internal', 0, 'cause'))).toBe(`${t('backend.busy')} [cause]`);
    expect(text(new FeatureError('not_found', 'internal'))).toBe(t('backend.not_found'));
    expect(text(new FeatureError('not_found', 'internal', 0, 'detail'))).toBe(`${t('backend.not_found')} — detail`);
    expect(text(new FeatureError('no_such_code', 'm'))).toBe('fallback');
    expect(text(1)).toBe('fallback');
    expect(detailed(new Error('plain'))).toBe('plain');
    expect(detailed('text')).toBe('text');
  });
});

describe('every code the hub sends', () => {
  const missing = (codes: readonly string[], namespaces: string[]) =>
    codes.flatMap((code) => {
      const keys = [...namespaces, 'error'].map((ns) => `${ns}.${code}`);
      const enKey = keys.find((k) => k in en);
      if (!enKey) return [`${code}: no message (${keys.join(', ')})`];
      return enKey in zhCN && zhCN[enKey as keyof typeof zhCN] ? [] : [`${enKey}: no zh-CN message`];
    });

  it('has a text in English and Chinese', () => {
    // Every plugin contributes to the common error vocabulary.
    const plugins = import.meta.glob<{ errorCodes: string[] }>('../../../plugins/*/hub-api.json', { eager: true, import: 'default' });
    const codes = [...snapshot.errorCodes, ...Object.values(plugins).flatMap((p) => p.errorCodes)];
    expect(missing(codes, [])).toEqual([]);
    // The terminal protocol's, which say the terminal service's state.
    expect(missing(terminal.protocols.term.errorCodes, ['backend'])).toEqual([]);
    // The chat protocol's, which the chat says in its own words.
    expect(missing(chat.protocols.chat.errorCodes, ['conversation.error', 'chat.error', 'chat.reason'])).toEqual([]);
    expect(new Set(codes).size).toBeGreaterThan(100);
  });

  it('and the app’s own', () => {
    expect(missing(Object.values(ClientCode), [])).toEqual([]);
  });
});
