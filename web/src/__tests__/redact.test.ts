import { describe, expect, it } from 'vitest';
import vectors from '../../../spec/vectors/redact/basic.json';
import { createRedactor, truncateUtf8 } from '../lib/redact';

describe('SecretRedactor (web/src/lib/redact.ts) shared vectors (spec/vectors/redact/basic.json)', () => {
  for (const tc of vectors.textCases) {
    it(tc.name, () => {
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
    it(`line: ${lc.name}`, () => {
      const r = createRedactor();
      const out = r.redactLine(lc.input, {
        ...(lc.key !== undefined ? { key: lc.key } : {}),
        ...(lc.maxChars !== undefined ? { maxChars: lc.maxChars } : {}),
      });
      expect(out).toBe(lc.expected);
    });
  }

  it('unregisters custom secrets cleanly upon dispose', () => {
    const r = createRedactor();
    const secret = 'custom_web_secret_90210';
    const dispose = r.register(secret);
    expect(r.redactText(`leak ${secret}`)).toBe('leak [key]');
    dispose();
    expect(r.redactText(`leak ${secret}`)).toBe(`leak ${secret}`);
  });

  it('truncates CJK and 4-byte emoji at 64KB boundary without U+FFFD', () => {
    const limit = 64 * 1024;
    const enc = new TextEncoder();
    for (const unit of ['中', '你好世界', '😀', 'a😀中']) {
      const repeated = unit.repeat(Math.ceil((limit + 128) / enc.encode(unit).byteLength));
      const { text, truncated } = truncateUtf8(repeated, limit);
      expect(truncated).toBe(true);
      expect(enc.encode(text).byteLength).toBeLessThanOrEqual(limit);
      expect(text).not.toContain('\uFFFD');
      expect(createRedactor().redactText(repeated, { maxBytes: limit })).toBe(text);
    }
  });
});
