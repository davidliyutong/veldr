// Statistics of inline completion and dictation (GET /api/p/ai/stats):
// daily counters by provider and model (store.ts ai_stats_daily) summed
// over a range, with latency in eight buckets of doubling width (under
// 100 ms, under 200 ms, … 6.4 s and more) from which the percentiles are
// estimated. What the client saw of a completion (shown, accepted) is
// matched to the provider and model that wrote it by its id, remembered
// for a while (CompletionLog).
import type { CounterRow } from './store.ts';

/** The upper bounds of the latency buckets, in ms (the last is open). */
export const LATENCY_BOUNDS = [100, 200, 400, 800, 1600, 3200, 6400] as const;
export const LATENCY_BUCKETS = LATENCY_BOUNDS.length + 1;

export function latencyBucket(ms: number): number {
  const i = LATENCY_BOUNDS.findIndex((b) => ms < b);
  return i < 0 ? LATENCY_BOUNDS.length : i;
}

/** The ms below which a fraction q of the requests answered: the bucket's
 * upper bound (the last bucket's lower bound). */
export function percentile(buckets: readonly number[], q: number): number | undefined {
  const total = buckets.reduce((a, b) => a + b, 0);
  if (total <= 0) return undefined;
  const want = q * total;
  let seen = 0;
  for (let i = 0; i < buckets.length; i++) {
    seen += buckets[i] ?? 0;
    if (seen >= want) return LATENCY_BOUNDS[i] ?? LATENCY_BOUNDS[LATENCY_BOUNDS.length - 1]!;
  }
  return LATENCY_BOUNDS[LATENCY_BOUNDS.length - 1];
}

type Counters = Record<string, number>;

function group(rows: readonly CounterRow[], kind: string): Map<string, { provider: string; model: string; c: Counters }> {
  const out = new Map<string, { provider: string; model: string; c: Counters }>();
  for (const r of rows) {
    if (r.kind !== kind) continue;
    const k = `${r.provider}\0${r.model}`;
    const g = out.get(k) ?? { provider: r.provider, model: r.model, c: {} };
    g.c[r.name] = (g.c[r.name] ?? 0) + r.value;
    out.set(k, g);
  }
  return out;
}

const n = (c: Counters, k: string) => c[k] ?? 0;
const latency = (c: Counters) => Array.from({ length: LATENCY_BUCKETS }, (_, i) => n(c, `lat_${i}`));

function sum(list: Counters[]): Counters {
  const out: Counters = {};
  for (const c of list) for (const [k, v] of Object.entries(c)) out[k] = (out[k] ?? 0) + v;
  return out;
}

export interface CompleteTotals {
  requests: number;
  ok: number;
  empty: number;
  cancel: number;
  error: number;
  timeout: number;
  shown: number;
  accepted: number;
  partial: number;
  rejected: number;
  ignored: number;
  acceptedChars: number;
  outputChars: number;
  inputTokens: number;
  outputTokens: number;
  promptBytes: number;
  latency: number[];
  p50Ms?: number;
  p90Ms?: number;
  avgMs?: number;
}

function completeTotals(c: Counters): CompleteTotals {
  const ok = n(c, 'ok');
  const lat = latency(c);
  return {
    requests: ok + n(c, 'cancel') + n(c, 'error'),
    ok,
    empty: n(c, 'empty'),
    cancel: n(c, 'cancel'),
    error: n(c, 'error'),
    timeout: n(c, 'timeout'),
    shown: n(c, 'shown'),
    accepted: n(c, 'accepted'),
    partial: n(c, 'partial'),
    rejected: n(c, 'rejected'),
    ignored: n(c, 'ignored'),
    acceptedChars: n(c, 'accepted_chars'),
    outputChars: n(c, 'output_chars'),
    inputTokens: n(c, 'input_tokens'),
    outputTokens: n(c, 'output_tokens'),
    promptBytes: n(c, 'prompt_bytes'),
    latency: lat,
    ...(ok ? { p50Ms: percentile(lat, 0.5), p90Ms: percentile(lat, 0.9), avgMs: Math.round(n(c, 'duration_ms') / ok) } : {}),
  };
}

export function completeStats(rows: readonly CounterRow[]) {
  const groups = [...group(rows, 'complete').values()];
  return {
    totals: completeTotals(sum(groups.map((g) => g.c))),
    byModel: groups.map((g) => ({ provider: g.provider, model: g.model, ...completeTotals(g.c) })),
  };
}

export function speechStats(rows: readonly CounterRow[]) {
  const c = sum([...group(rows, 'speech').values()].map((g) => g.c));
  const lat = latency(c);
  const timed = lat.reduce((a, b) => a + b, 0);
  return {
    sessions: n(c, 'sessions'),
    ok: n(c, 'ok'),
    error: n(c, 'error'),
    cancel: n(c, 'cancel'),
    audioMs: n(c, 'audio_ms'),
    chars: n(c, 'chars'),
    inserts: n(c, 'inserts'),
    insertedChars: n(c, 'inserted_chars'),
    undos: n(c, 'undos'),
    polished: n(c, 'polished'),
    bySurface: Object.fromEntries(
      (['chat', 'terminal', 'editor'] as const).map((s) => [s, { inserts: n(c, `inserts_${s}`), undos: n(c, `undos_${s}`) }]),
    ),
    latency: lat,
    ...(timed ? { p50Ms: percentile(lat, 0.5), p90Ms: percentile(lat, 0.9), avgMs: Math.round(n(c, 'final_ms') / timed) } : {}),
  };
}

/** The completions answered lately, by id, so that the events the client
 * sends of them count for the provider and model that wrote them. Bounded:
 * the oldest go first, and an id is forgotten after ttlMs. Each id counts
 * one of each event once. */
export class CompletionLog {
  readonly #items = new Map<string, { provider: string; model: string; at: number; seen: Set<string> }>();
  readonly #max: number;
  readonly #ttlMs: number;

  constructor(max = 2000, ttlMs = 10 * 60_000) {
    this.#max = max;
    this.#ttlMs = ttlMs;
  }

  add(id: string, who: { provider: string; model: string }, now: number): void {
    this.#items.set(id, { ...who, at: now, seen: new Set() });
    while (this.#items.size > this.#max) this.#items.delete(this.#items.keys().next().value!);
  }

  /** The provider and model of id, when it is known and event was not counted yet. */
  take(id: string, event: string, now: number): { provider: string; model: string } | undefined {
    const it = this.#items.get(id);
    if (!it) return undefined;
    if (now - it.at > this.#ttlMs) {
      this.#items.delete(id);
      return undefined;
    }
    if (it.seen.has(event)) return undefined;
    it.seen.add(event);
    return { provider: it.provider, model: it.model };
  }
}
