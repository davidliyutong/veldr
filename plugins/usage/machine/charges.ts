import { createHash } from 'node:crypto';
import type { CostPricer, CostQuote } from '../../pricing/shared/index.ts';
import type { Rec } from './parsers.ts';

export interface ChargeBatch {
  scope: string;
  now: number;
  keys: string[];
  /** Visible while a synchronous worker waits for the SQLite write lock. */
  cancelled?: Int32Array;
  save?: { key: string; quote: CostQuote; version: string }[];
}
export type Ledger = (batch: ChargeBatch, signal: AbortSignal) => Promise<(CostQuote | null)[]>;
export type ChargeItem = { prov: string; r: Rec; path?: string };

// Request ids survive file rotation. For id-less logs, distinguish repeated
// identical lines without depending on the scan range or the file's mtime.
export async function charges(
  items: ChargeItem[],
  prices: CostPricer,
  signal: AbortSignal,
  ledger?: Ledger,
  scope?: string,
  now = Date.now(),
  revision?: string,
) {
  const result: CostQuote[] = [];
  const occurrences = new Map<string, number>();
  for (let start = 0; start < items.length; start += 1024) {
    signal.throwIfAborted();
    const part = items.slice(start, start + 1024);
    const keys =
      ledger && scope
        ? part.map(({ prov, r, path }) => {
            const id = createHash('sha256')
              .update(JSON.stringify([prov, r.k || path, r.t, r.m, r.v, r.i, r.c, r.w, r.h, r.o, r.x, r.p, r.recorded]))
              .digest('hex');
            if (r.k) return id;
            const n = occurrences.get(id) ?? 0;
            occurrences.set(id, n + 1);
            return id + ':' + n;
          })
        : [];
    const batch = ledger && scope ? { scope, keys, now } : undefined;
    const existing = batch ? await ledger!(batch, signal) : [];
    signal.throwIfAborted();
    const save: NonNullable<ChargeBatch['save']> = [];
    const quotes = part.map(({ prov, r }, i) => {
      if (existing[i]) return existing[i]!;
      const quote = prices.quote(prov, {
        model: r.m,
        vendor: r.v,
        input: r.i,
        cached: r.c,
        cacheWrite: r.w,
        cacheWrite1h: r.h,
        output: r.o,
        promptTokens: r.x,
        recordedCost: r.p,
        hasRecordedCost: r.recorded,
      });
      if (batch && quote.priced)
        save.push({ key: keys[i]!, quote, version: quote.basis === 'user' ? (revision ?? prices.version) : prices.version });
      return quote;
    });
    if (batch && save.length) {
      signal.throwIfAborted();
      const committed = await ledger!({ ...batch, save }, signal);
      for (const [i, q] of quotes.entries()) result.push(committed[i] ?? (q.priced ? { ...q, priced: false, cost: 0 } : q));
    } else result.push(...quotes);
  }
  return result;
}
