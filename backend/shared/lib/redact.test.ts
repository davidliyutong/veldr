import { describe, expect, test } from 'bun:test';
import vectors from '../../../spec/vectors/redact/basic.json' with { type: 'json' };
import { Fail } from './fail.ts';
import { createRedactor, defaultRedactor, detectSecretPatterns, truncateUtf8 } from './redact.ts';

describe('SecretRedactor shared vectors (spec/vectors/redact/basic.json)', () => {
  for (const tc of vectors.textCases) {
    test(tc.name, () => {
      const r = createRedactor();
      const disposers = (tc.secrets ?? []).map((s) => r.register(s));
      try {
        const out = r.redactText(tc.input, tc.maxBytes !== undefined ? { maxBytes: tc.maxBytes } : undefined);
        expect(out).toBe(tc.expected);
        expect(out).not.toContain('\uFFFD');
      } finally {
        for (const d of disposers) d();
      }
    });
  }

  for (const lc of vectors.lineCases) {
    test(`line: ${lc.name}`, () => {
      const r = createRedactor();
      const out = r.redactLine(lc.input, {
        ...(lc.key !== undefined ? { key: lc.key } : {}),
        ...(lc.maxChars !== undefined ? { maxChars: lc.maxChars } : {}),
      });
      expect(out).toBe(lc.expected);
    });
  }
});

describe('SecretRedactor dynamic registration & 64KB UTF-8 truncation', () => {
  test('registers and immediately unregisters custom unprefixed secrets', () => {
    const r = createRedactor();
    const secret = 'custom_unprefixed_gateway_secret_7741';
    expect(r.redactText(`token=${secret} body ${secret}`)).toContain(secret);

    const disposeA = r.register(secret, 'custom');
    const disposeB = r.register(secret, 'custom');
    expect(r.redactText(`body ${secret}`)).toBe('body [key]');

    // Reference-counted: still registered until all handles are disposed.
    disposeA();
    disposeA(); // idempotent
    expect(r.redactText(`body ${secret}`)).toBe('body [key]');

    disposeB();
    expect(r.redactText(`body ${secret}`)).toBe(`body ${secret}`);
  });

  test('64KB boundary truncation of CJK and 4-byte emoji never emits U+FFFD', () => {
    const limit = 64 * 1024;
    for (const unit of ['中', '你好世界', '😀', 'a😀中']) {
      const repeated = unit.repeat(Math.ceil((limit + 128) / Buffer.byteLength(unit, 'utf8')));
      const { text, truncated } = truncateUtf8(repeated, limit);
      expect(truncated).toBe(true);
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(limit);
      expect(text).not.toContain('\uFFFD');
      // RedactText applies the same UTF-8 safe cap.
      const redacted = createRedactor().redactText(repeated, { maxBytes: limit });
      expect(redacted).toBe(text);
    }
  });

  test('Fail.message is scrubbed by defaultRedactor while preserving newlines', () => {
    const dispose = defaultRedactor.register('my_live_secret_987654');
    try {
      const f = new Fail('upstream', 502, 'line1 sk-proj-0123456789abcdefghij\n  line2 my_live_secret_987654');
      expect(f.message).toBe('line1 [key]\n  line2 [key]');
    } finally {
      dispose();
    }
  });

  test('detectSecretPatterns detects credential families without false positives on prose', () => {
    expect(detectSecretPatterns('hello world\nCookie: chocolate chip')).toEqual([]);
    expect(detectSecretPatterns('-----BEGIN RSA PRIVATE KEY-----\nMIIE...')).toContain('private_key_pem');
    expect(detectSecretPatterns('ghp_0123456789abcdefghij0123')).toContain('github_token');
    expect(detectSecretPatterns('https://user:pass@example.com/repo')).toContain('url_basic_auth');
  });
});
