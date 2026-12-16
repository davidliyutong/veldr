import { expect, it } from 'vitest';
import { createRedactor } from '@workspace/redaction';
import vectors from '../../../../spec/vectors/redact/basic.json';

it.each(vectors.textCases)('$name', ({ input, secrets, maxBytes, expected }) => {
  const r = createRedactor();
  for (const secret of secrets ?? []) r.register(secret);
  expect(r.redactText(input, { maxBytes })).toBe(expected);
});

it.each(vectors.lineCases)('line $name', ({ input, key, maxChars, expected }) => {
  expect(createRedactor().redactLine(input, { key, maxChars })).toBe(expected);
});
