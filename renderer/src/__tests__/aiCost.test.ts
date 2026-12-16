import { expect, it } from 'vitest';
import { formatAiCost } from '../ai/cost';
import { t } from '../i18n';

it('distinguishes explicitly free, local, incomplete and pre-versioned assistant costs', () => {
  const row = (status: string) => ({ status, version: 'a', requests: 1, costUsdMicros: 0 });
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
});
