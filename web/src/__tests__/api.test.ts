// What the app's requests to the hub share (lib/api.ts): failures with the
// hub's code (ApiError, a feature's class under it), the options of a JSON
// request, and a failure's text by its code in the user's language followed
// by what a program outside the hub said (detail), never the hub's English
// message beside a code with a text; a code without one is named with the
// detail, else the message. Every code the hub's failures carry has a text
// (spec/hub-api/snapshot.json, backend/scripts/hub-api.ts).
import { afterEach, describe, expect, it, vi } from 'vitest';
import snapshot from '../../../spec/hub-api/snapshot.json';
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
import { en } from '../i18n/en';
import { zhCN } from '../i18n/zh-CN';
import { UploadCancelled, UploadDisconnected } from '../lib/files';
import { ConflictError, errorText as filesText, FilesError } from '../plugins/files/api';
import { errorText as gitText, GitError } from '../plugins/git/api';
import { errorText as searchText, SearchError } from '../plugins/search/api';
import { errorText as vaultText, VaultError } from '../plugins/vault/api';
import { BrowserError } from '../plugins/browser/api';
import { TermError } from '../term/protocol';

const json = (status: number, body: unknown, statusText = '') =>
  new Response(JSON.stringify(body), { status, statusText, headers: { 'Content-Type': 'application/json' } });

afterEach(() => {
  setLocale('en');
  vi.unstubAllGlobals();
});

describe('failures', () => {
  it('keep their own classes under the shared one', () => {
    const f = new FilesError('busy', 'x');
    const g = new GitError('git_failed', 'git_failed: boom');
    const v = new VaultError('vault_session');
    const b = new BrowserError('network', '');
    for (const e of [f, g, v, b, new TermError('busy'), new UploadCancelled(), new UploadDisconnected()])
      expect(e).toBeInstanceOf(ApiError);
    expect(f).not.toBeInstanceOf(GitError);
    expect(g).not.toBeInstanceOf(FilesError);
    expect([f.name, g.name, b.name]).toEqual(['FilesError', 'GitError', 'BrowserError']);
    // A vault failure without a message says its code.
    expect([v.code, v.message, v.variable]).toEqual(['vault_session', 'vault_session', undefined]);
    expect(new VaultError('invalid', 'bad', 'A').variable).toBe('A');
    const c = new ConflictError({ path: '/a', exists: true, size: 1, mtime: 2 });
    expect(c).toBeInstanceOf(FilesError);
    expect(c.code).toBe('conflict');
    // The app's own codes.
    expect([new UploadCancelled().code, new UploadDisconnected().code]).toEqual([ClientCode.Cancelled, ClientCode.Disconnected]);
  });
});

describe('answer', () => {
  const fail = failureOf((code, message) => new GitError(code, message));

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
    expect(e).toBeInstanceOf(GitError);
    expect(e).toMatchObject({ code: 'http_502', message: 'Bad Gateway' });
  });

  it('makes an ApiError with the status by default', async () => {
    const e = await answer(json(403, { error: 'forbidden', message: 'not allowed' })).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ code: 'forbidden', message: 'not allowed', status: 403 });
    expect((e as ApiError).detail).toBeUndefined();
  });

  it('keeps what a program said (the body’s detail), also on a feature’s class that does not take it', async () => {
    const body = { error: 'git_failed', message: 'git push: rejected', detail: '! [rejected] main -> main (fetch first)' };
    expect(await answer(json(400, body)).catch((x: unknown) => x)).toMatchObject({ code: 'git_failed', detail: body.detail });
    const own = failureOf((code, message) => new FilesError(code, message));
    expect(await answer(json(400, body), own).catch((x: unknown) => x)).toMatchObject({ detail: body.detail });
    // Only text is a detail.
    expect(((await answer(json(400, { error: 'x', detail: { a: 1 } })).catch((x: unknown) => x)) as ApiError).detail).toBeUndefined();
  });

  it('reads the code of a plain-text failure from its header', () => {
    const r = new Response('is a directory\n', { status: 400, headers: { [ERROR_CODE_HEADER]: 'is_dir' } });
    expect(plainFailure(r)).toMatchObject({ code: 'is_dir', status: 400 });
    expect(plainFailure(new Response('x', { status: 503 })).code).toBe('http_503');
  });

  it('request: a hub it cannot reach is a network failure, an abort stays one', async () => {
    vi.stubGlobal('fetch', () => Promise.reject(new TypeError('Failed to fetch')));
    const e = await request('/api/x').catch((x: unknown) => x);
    expect(e).toMatchObject({ code: ClientCode.Network });
    expect(errorText(e)).toBe(t('error.network'));
    const ac = new AbortController();
    ac.abort();
    const aborted = new DOMException('aborted', 'AbortError');
    vi.stubGlobal('fetch', () => Promise.reject(aborted));
    await expect(request('/api/x', { signal: ac.signal })).rejects.toBe(aborted);
  });
});

describe('jsonInit', () => {
  it('sends a body as JSON with its type, and none without', () => {
    expect(jsonInit('POST', { a: 1 })).toEqual({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    expect(jsonInit('PUT', { a: 1 }, { 'X-Vault-Session': 's' }).headers).toEqual({
      'Content-Type': 'application/json',
      'X-Vault-Session': 's',
    });
    const none = jsonInit('GET', undefined, { 'X-Vault-Session': 's' });
    expect(none.headers).toEqual({ 'X-Vault-Session': 's' });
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
    const e = new ApiError('rate_limited', `claude: ${said}`, 429, said);
    expect(errorText(e)).toBe(`${t('error.rate_limited')} — ${said}`);
    setLocale('zh-CN');
    expect(errorText(e)).toBe(`已达到用量或频率上限，请稍后再试。——${said}`);
    expect(errorText(e)).not.toContain('claude:');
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
    expect(apiErrorText(new ApiError('offline', 'x', 0, 'ssh: connect to host h port 22: Connection refused'), 'files.error')).toBe(
      `${t('files.error.offline')} — ssh: connect to host h port 22: Connection refused`,
    );
  });

  it('look in a feature’s messages first', () => {
    expect(codeText('offline', 'files.error')).toBe(t('files.error.offline'));
    expect(codeText('label_taken', 'files.error')).toBe(t('error.label_taken'));
    expect(codeText('label_taken', 'machine.error', 'files.error')).toBe(t('machine.error.label_taken'));
  });

  it('say an Error that is not the hub’s by its message, which the app wrote', () => {
    expect(errorText(new Error(t('core.stopped', { machine: 'm' })))).toBe(t('core.stopped', { machine: 'm' }));
    expect(errorText('text')).toBe('text');
  });

  it('say a failure of a feature’s class by the feature’s text, wherever it is shown', () => {
    // errorText goes by the class: the uploads panel shows a file
    // explorer's failure as the explorer says it.
    expect(errorText(new FilesError('partial_write', 'no_space'))).toBe(t('files.error.partial_write.no_space'));
    expect(errorText(new ConflictError({ path: '/a', exists: true, size: 1, mtime: 2 }))).toBe(t('files.error.conflict'));
    expect(errorText(new VaultError('no_such_code', 'secret detail'))).toBe(t('vault.error.failed'));
  });

  it('files: the code’s message, a partial write by its cause, else the common text', () => {
    expect(filesText(new FilesError('partial_write', 'no_space'))).toBe(t('files.error.partial_write.no_space'));
    expect(filesText(new FilesError('partial_write', 'io'))).toBe(t('files.error.partial_write'));
    expect(filesText(new FilesError('label_taken', 'said'))).toBe(t('error.label_taken'));
    expect(filesText(new FilesError('no_such_code', 'said'))).toBe(`${t('failure.unexpected', { code: 'no_such_code' })} — said`);
    expect(filesText(new FilesError('trash_unavailable', 'no trash for /a: EXDEV', 'EXDEV: cross-device link'))).toBe(
      `${t('files.error.trash_unavailable')} — EXDEV: cross-device link`,
    );
    expect(filesText(new Error('plain'))).toBe('plain');
    expect(filesText('text')).toBe('text');
  });

  it('git: what git said (the detail) after the code’s text, never its message', () => {
    expect(gitText(new GitError('git_failed', 'git push: fatal: bad', 'fatal: bad'))).toBe(`${t('git.error.git_failed')} — fatal: bad`);
    expect(gitText(new GitError('git_failed', 'git push: fatal: bad'))).toBe(t('git.error.git_failed'));
    expect(gitText(new GitError('conflicts', 'out', 'CONFLICT (content): Merge conflict in a.txt'))).toBe(
      `${t('git.error.conflicts')} — CONFLICT (content): Merge conflict in a.txt`,
    );
    expect(gitText(new GitError('no_such_code', ''))).toBe(t('failure.unexpected', { code: 'no_such_code' }));
    expect(gitText(new Error('plain'))).toBe('plain');
    // Another feature's failure is that feature's: its text, not Git's.
    expect(gitText(new FilesError('offline', 'other'))).toBe(t('files.error.offline'));
  });

  it('search: a refused expression with the engine’s words', () => {
    expect(searchText(new SearchError('bad_regex', 'bad_regex: missing )', 'missing )'))).toBe(
      `${t('search.error.bad_regex')} — missing )`,
    );
  });

  it('vault: never the failure’s own words', () => {
    expect(vaultText(new VaultError('no_such_code', 'secret detail'))).toBe(t('vault.error.failed'));
    expect(vaultText(new Error('plain'))).toBe(t('vault.error.failed'));
    expect(vaultText(new VaultError('failed'))).toBe(t('vault.error.failed'));
  });

  it('makeErrorText asks special first, then the message, then the fallback', () => {
    const text = makeErrorText(GitError, 'git.error', { special: (e) => (e.code === 'x' ? 'own' : undefined), fallback: () => 'fb' });
    expect(text(new GitError('x', ''))).toBe('own');
    expect(text(new GitError('git_failed', 'git_failed: d'))).toBe(t('git.error.git_failed'));
    expect(text(new GitError('git_failed', 'git_failed: d', 'd'))).toBe(`${t('git.error.git_failed')} — d`);
    expect(text(new GitError('no_such_code', 'm'))).toBe('fb');
    expect(text(1)).toBe('fb');
    // A detail hook says the text and the detail itself.
    const own = makeErrorText(GitError, 'git.error', { detail: (e, s) => `${s} [${e.detail ?? ''}]` });
    expect(own(new GitError('git_failed', 'm', 'd'))).toBe(`${t('git.error.git_failed')} [d]`);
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
    // The hub's routes and the machines' agents (backend/scripts/hub-api.ts
    // scanBackendErrorCodes): the common texts, which any place shows.
    expect(missing(snapshot.errorCodes, [])).toEqual([]);
    // The terminal protocol's, which say the terminal service's state.
    expect(missing(snapshot.protocols.term.errorCodes, ['backend'])).toEqual([]);
    // The chat protocol's, which the chat says in its own words.
    expect(missing(snapshot.protocols.chat.errorCodes, ['conversation.error', 'chat.error', 'chat.reason'])).toEqual([]);
    expect(snapshot.errorCodes.length).toBeGreaterThan(100);
  });

  it('and the app’s own', () => {
    expect(missing(Object.values(ClientCode), [])).toEqual([]);
  });
});
