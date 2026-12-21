// Cost coverage is shared by AI settings and the usage overview. Older
// hubs have only the subtotal, so a zero cannot establish a free call.
import { t } from '@workspace/session-i18n';

export interface AiCostTotals {
  requests: number;
  costUsdMicros: number;
  costs?: Array<{ status: string; version: string; requests: number; costUsdMicros: number }>;
}

function formatUsdMicros(micros: number): string {
  if (micros <= 0) return '$0.00';
  const usd = micros / 1_000_000;
  if (usd < 0.0001) return `$${usd.toFixed(6)}`;
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatAiCost(totals: AiCostTotals | undefined): string {
  if (!totals?.requests) return '—';
  let known = 0,
    excluded = 0;
  if (Array.isArray(totals.costs)) {
    for (const c of totals.costs) {
      if (!c || !Number.isSafeInteger(c.requests) || c.requests <= 0) continue;
      if (c.status === 'estimated' || c.status === 'free') known += c.requests;
      if (c.status === 'not_applicable') excluded += c.requests;
    }
  }
  const missing = Math.max(0, totals.requests - known - excluded);
  const value = formatUsdMicros(totals.costUsdMicros);
  if (missing > 0) {
    return known || totals.costUsdMicros > 0 ? t('aiCost.partialCost', { value, n: missing }) : t('aiCost.unknownCost', { n: missing });
  }
  return known ? value : '—';
}
