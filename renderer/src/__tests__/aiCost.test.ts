import { afterEach, expect, it } from 'vitest';
import { formatAiCost } from '../ai/cost';
import { setLocale, t } from '../i18n';

afterEach(() => setLocale('en'));

it('distinguishes explicitly free, local, incomplete and pre-versioned assistant costs', () => {
  const row = (status: string, version = 'a', requests = 1) => ({ status, version, requests, costUsdMicros: 0 });
  const base = { requests: 1, costUsdMicros: 0 };
  for (const status of ['missing_price', 'missing_tokens', 'legacy', 'other']) {
    expect(formatAiCost({ ...base, costs: [row(status)] })).toBe(t('aiCost.unknownCost', { n: 1 }));
  }
  expect(formatAiCost(base)).toBe(t('aiCost.unknownCost', { n: 1 }));
  expect(formatAiCost({ ...base, costs: [row('free')] })).toBe('$0.00');
  expect(formatAiCost({ ...base, costs: [row('not_applicable')] })).toBe('—');
  expect(formatAiCost({ requests: 3, costUsdMicros: 1200, costs: [row('estimated'), row('missing_price'), row('missing_tokens')] })).toBe(
    t('aiCost.partialCost', { value: '$0.0012', n: 2 }),
  );
  // Disabled pricing plugin records missing_price with an empty version; never falls back to $0.00.
  expect(
    formatAiCost({
      requests: 3,
      costUsdMicros: 0,
      costs: [row('missing_price', '', 2), row('not_applicable', '', 1)],
    }),
  ).toBe(t('aiCost.unknownCost', { n: 2 }));
  expect(formatAiCost({ requests: 2, costUsdMicros: 0, costs: [row('missing_price', '', 2)] })).not.toBe('$0.00');
  setLocale('zh-CN');
  expect(formatAiCost({ requests: 2, costUsdMicros: 0, costs: [row('missing_price', '', 2)] })).toBe(t('aiCost.unknownCost', { n: 2 }));
});
