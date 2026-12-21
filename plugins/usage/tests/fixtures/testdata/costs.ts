import type { CostReport } from '../../../machine/scan.ts';

export const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;

type Row = NonNullable<CostReport['rows']>[number] & {
  cost: number;
  requests: number;
  output: number;
};
/** Aggregate cost, requests and output by provider, model and project across days. */
export function rowsBy(rep: CostReport): Record<string, Row> {
  const out: Record<string, Row> = {};
  for (const r of rep.rows ?? []) {
    const k = `${r.provider}|${r.model}|${r.project ?? ''}`;
    const p = out[k];
    out[k] = p
      ? {
          ...p,
          cost: p.cost + r.cost!,
          requests: p.requests + r.requests!,
          output: p.output + r.output!,
        }
      : (r as Row);
  }
  return out;
}
