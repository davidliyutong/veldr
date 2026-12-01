// A failure's answer: its code, its message for the log, and what a
// program outside the hub said (detail), cleaned and bounded.
import { describe, expect, test } from 'bun:test';
import { Fail, failOf } from './fail.ts';
import { MAX_EXTERNAL_TEXT, sanitize } from './redact.ts';

describe('Fail', () => {
  test('answers with its code and message, and its detail when it has one', () => {
    expect(new Fail('busy', 503, 'two runs').body()).toEqual({ error: 'busy', message: 'two runs' });
    const f = new Fail('git_failed', 400, 'git push: rejected', { detail: 'rejected: main -> main (fetch first)' });
    expect(f.detail).toBe('rejected: main -> main (fetch first)');
    expect(f.body()).toEqual({ error: 'git_failed', message: 'git push: rejected', detail: 'rejected: main -> main (fetch first)' });
    // Nothing said is no detail.
    expect(new Fail('x', 400, 'm', { detail: ' \n\t' }).body()).toEqual({ error: 'x', message: 'm' });
    expect('detail' in new Fail('x', 400, 'm', { detail: '' }).body()).toBe(false);
  });

  test('cleans its detail of control characters and secrets, and bounds it', () => {
    const f = new Fail('provider_error', 502, 'claude', {
      detail: "\u001b[31mYou've hit your limit\u001b[0m\n· resets 3pm (Asia/Shanghai) Bearer abc.def sk-abcdefghijklmnop",
    });
    expect(f.detail).toBe("You've hit your limit · resets 3pm (Asia/Shanghai) Bearer [key] [key]");
    expect(new Fail('x', 400, 'm', { detail: 'y'.repeat(5000) }).detail!.length).toBe(MAX_EXTERNAL_TEXT);
  });

  test('anything else answers as the server’s failure, its message kept for the log', () => {
    expect(failOf(new Error('boom')).body()).toEqual({ error: 'failed', message: 'boom' });
  });
});

describe('sanitize', () => {
  test('drops a URL’s credentials and common tokens', () => {
    expect(sanitize("fatal: Authentication failed for 'https://me:ghp_0123456789abcdefghij0123@github.com/o/r.git/'")).toBe(
      "fatal: Authentication failed for 'https://[key]@github.com/o/r.git/'",
    );
    expect(sanitize('remote: token ghp_0123456789abcdefghijABCD rejected')).toBe('remote: token [key] rejected');
    expect(sanitize('see ?access_token=abc&x=1')).toBe('see ?access_token=[key]&x=1');
    expect(sanitize('key ABCD and ABCD', { key: 'ABCD' })).toBe('key [key] and [key]');
  });

  test('keeps the start of a long text', () => {
    const s = sanitize('a'.repeat(10) + 'b'.repeat(100), { max: 20 });
    expect(s).toBe('a'.repeat(10) + 'b'.repeat(9) + '…');
  });
});
