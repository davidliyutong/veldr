// Compares the Model Pricing plugin's price table (plugins/pricing/data/pricing.json)
// with LiteLLM's public one, which follows the providers' price pages, for
// a release (RELEASING.md): the table's models whose prices differ there,
// and the models of the families the table prices that it does not know.
// Nothing is written: pricing.json is edited by hand from the providers'
// own pages, which stay the source.
//
//   bun plugins/pricing/scripts/pricecheck.ts              # fetches LiteLLM's table
//   bun plugins/pricing/scripts/pricecheck.ts --src FILE   # a copy of it
//
// The exit status is 1 when something differs or is missing. The table is
// someone else's: a model name with other characters than those of model
// names (letters, digits, . _ : / @ -) is left out and counted, so the
// output carries no control characters or text of its own.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { publicMetadata } from '../../../backend/shared/lib/http.ts';
import { responseText } from '../../../backend/shared/lib/response-body.ts';
import dataset from '../shared/index.dataset.json' with { type: 'json' };
import { priceIndex, releaseBase, PRICE_VERSION, bundledPricing as pricing, type PriceTier, type ModelPrice } from '../shared/index.ts';
import { finding, reviewQueue } from './price-review.ts';

export { PRICE_REVIEW_URL as LITELLM_URL } from '../../../backend/shared/lib/http.ts';

// Small comparison fixtures can leave out the evidence link.
export type PriceTable = Record<string, Record<string, Omit<ModelPrice, 'source'> & { source?: string }>>;

/** What this script reads of a model of LiteLLM's table (USD per token). */
export interface Entry {
  provider?: string;
  mode?: string;
  input?: number;
  output?: number;
  cached?: number;
  cacheWrite?: number;
  malformed?: boolean;
  inputLimit?: number;
  outputLimit?: number;
  invalidDigest?: string;
  /** The long-context prices, under keys such as
   * input_cost_per_token_above_200k_tokens. */
  long: Record<string, number>;
}

/** Per provider of the table, LiteLLM's provider and the model names the
 * CLIs the plugin reads use. */
const FAMILIES: Record<string, { litellm: string; names: RegExp }> = {
  grok: { litellm: 'xai', names: /^grok-[0-9]/ },
  claude: { litellm: 'anthropic', names: /^claude-/ },
  codex: { litellm: 'openai', names: /^gpt-[5-9]/ },
  antigravity: { litellm: 'gemini', names: /^gemini-(2\.5|[3-9])/ },
  kimi: { litellm: 'moonshot', names: /^kimi-/ },
};

/** LiteLLM's models of those families that are no CLI's. */
const NOT_CLI = /(audio|realtime|image|tts|transcribe|search|chat-latest|-instant|live|embed|robotics|computer|customtools|-exp)/;
const LONG_KEY =
  /^(input_cost_per_token|output_cost_per_token|cache_read_input_token_cost|cache_creation_input_token_cost)_above_(\d+)k_tokens$/;
/** What a model's key may be to be read at all. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,199}$/;

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

// Preserve one disposition for every input, including unsafe keys. Its
// position in the source is enough to investigate without printing it.
export function parse(text: string) {
  const raw = JSON.parse(text) as unknown;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('not a JSON object');
  const entries = new Map<string, Entry>();
  const omissions: { row: number; reason: 'name' | 'metadata' | 'shape' }[] = [];
  for (const [row, [k, v]] of Object.entries(raw).entries()) {
    if (k === 'sample_spec' || !SAFE_NAME.test(k) || !v || typeof v !== 'object' || Array.isArray(v)) {
      omissions.push({ row: row + 1, reason: k === 'sample_spec' ? 'metadata' : !SAFE_NAME.test(k) ? 'name' : 'shape' });
      continue;
    }
    const o = v as Record<string, unknown>;
    const long: Record<string, number> = {};
    const e: Entry = { long };
    for (const [field, value] of Object.entries(o)) {
      const tier = LONG_KEY.exec(field);
      if (tier) {
        const threshold = Number(tier[2]) * 1000;
        if (!Number.isSafeInteger(threshold) || threshold <= 0 || typeof value !== 'number' || !Number.isFinite(value)) e.malformed = true;
        else long[field] = value;
      }
    }
    for (const field of ['cache_read_input_token_cost', 'cache_creation_input_token_cost']) {
      if (o[field] !== undefined && num(o[field]) === undefined) e.malformed = true;
    }
    if (o.currency !== undefined && o.currency !== 'USD') e.malformed = true;
    const set = <K extends keyof Entry>(key: K, value: Entry[K] | undefined) => {
      if (value !== undefined) e[key] = value;
    };
    set('provider', str(o.litellm_provider));
    set('mode', str(o.mode));
    set('input', num(o.input_cost_per_token));
    set('output', num(o.output_cost_per_token));
    set('cached', num(o.cache_read_input_token_cost));
    set('cacheWrite', num(o.cache_creation_input_token_cost));
    for (const [field, key] of [
      ['max_input_tokens', 'inputLimit'],
      ['max_output_tokens', 'outputLimit'],
    ] as const) {
      const limit = o[field];
      if (limit == null) continue;
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) e.malformed = true;
      else e[key] = limit;
    }
    // A rejected invalid value must not suppress a different malformed value.
    if (!complete(e) || !e.mode)
      e.invalidDigest = createHash('sha256')
        .update(JSON.stringify(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))
        .digest('hex');
    entries.set(k, e);
  }
  return { entries, skipped: omissions.length, omissions };
}

/** A LiteLLM key without its provider prefix (xai/grok-4.7). */
const nameOf = (key: string) => key.slice(key.lastIndexOf('/') + 1);

/** USD per token as USD per million tokens. */
const perM = (p: number) => Math.round(p * 1e6 * 1e6) / 1e6;
const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;

function rateDifferences(tiers: PriceTier[], e: Entry) {
  const differences: string[] = [];
  const first = tiers[0]!;
  const check = (field: string, mine: number, value: number | undefined, when = '') => {
    if (value !== undefined && !near(mine, perM(value))) differences.push(field + ' ' + mine + ', LiteLLM ' + perM(value) + when);
  };
  check('input', first.input, e.input);
  check('output', first.output, e.output);
  check('cached', first.cached, e.cached);
  check('cache write', first.cacheWrite ?? first.input, e.cacheWrite);
  // A field name supplies a nominal breakpoint. Record the first token
  // actually billed at the next rate; it can be at or above that breakpoint.
  // Prefer an exact upper bound so two adjacent tiers cannot cover each other.
  const compared = new Map<number, number>();
  const seen = new Set<number>();
  for (const [key, value] of Object.entries(e.long)) {
    const [, field, k] = LONG_KEY.exec(key)!;
    const threshold = Number(k) * 1000;
    let index = tiers.findIndex((t) => t.inputMax === threshold);
    if (index < 0) index = tiers.findIndex((t) => t.inputMax === threshold - 1);
    const tier = index >= 0 ? tiers[index + 1] : undefined;
    if (!tier) {
      if (!seen.has(threshold)) differences.push('unexpected threshold ' + k + 'k');
    } else {
      compared.set(threshold, tiers[index]!.inputMax! + 1);
      const label =
        field === 'input_cost_per_token'
          ? 'input'
          : field === 'output_cost_per_token'
            ? 'output'
            : field === 'cache_read_input_token_cost'
              ? 'cached'
              : 'cache write';
      check('long ' + label, label === 'cache write' ? (tier.cacheWrite ?? tier.input) : tier[label], value, ' above ' + k + 'k');
    }
    seen.add(threshold);
  }
  const starts = new Set(compared.values());
  for (const tier of tiers)
    if (tier.inputMax != null && !starts.has(tier.inputMax + 1)) differences.push('missing threshold ' + tier.inputMax);
  const tierBoundaries = [...compared].sort(([a], [b]) => a - b).map(([candidate, firstInput]) => ({ candidate, firstInput }));
  return { differences: differences.sort(), tierBoundaries };
}

const eligible = (e: Entry, n: string) => (e.mode === 'chat' || e.mode === 'responses') && !NOT_CLI.test(n);
function complete(e: Entry) {
  return (
    !e.malformed &&
    e.input !== undefined &&
    e.output !== undefined &&
    [e.input, e.output, e.cached, e.cacheWrite, ...Object.values(e.long)].every(
      (v) => v === undefined || (v >= 0 && Number.isFinite(perM(v))),
    )
  );
}
type Classification =
  'exact' | 'alias' | 'dated' | 'prefix-conflict' | 'unclassified' | 'missing' | 'incomplete' | 'excluded' | 'other-provider';
interface Candidate {
  key: string;
  provider?: string;
  mode?: string;
  model: string;
  classification: Classification;
  matched?: string;
  fingerprint?: string;
  // Keep comparison evidence in original per-token units. Never relay
  // arbitrary strings or unrecognized fields from public metadata.
  ratesUsdPerToken?: Pick<Entry, 'input' | 'output' | 'cached' | 'cacheWrite' | 'long'>;
  tierBoundaries?: { candidate: number; firstInput: number }[];
  maxInputTokens?: number;
  maxOutputTokens?: number;
  contextComparison?: 'input' | 'input-plus-output' | 'different' | 'unknown';
}
const safeField = (s?: string) => (s && SAFE_NAME.test(s) ? s : undefined);

/** What differs: a line per finding, sorted. */
export function compare(ours: PriceTable, theirs: Map<string, Entry>) {
  const candidates: Candidate[] = [];
  const prefixConflicts: string[] = [];
  const unclassified: string[] = [];
  const incomplete: string[] = [];
  const excluded: string[] = [];
  const differ: string[] = [];
  const findings: ReturnType<typeof finding>[] = [];
  const indexes = new Map(Object.entries(ours).map(([provider, rows]) => [provider, priceIndex(rows)]));
  const checked = new Set<string>();
  let missing: string[] = [];
  const seen = new Set<string>();
  for (const [k, e] of theirs) {
    const n = nameOf(k);
    const row: Candidate = { key: k, provider: safeField(e.provider), mode: safeField(e.mode), model: n, classification: 'other-provider' };
    candidates.push(row);
    const family = Object.entries(FAMILIES).find(([, f]) => e.provider === f.litellm);
    if (!family) continue;
    const [prov, f] = family;
    const id = prov + '/' + n;
    // Unrelated additions and JSON key order do not reopen a reviewed row.
    row.fingerprint = createHash('sha256')
      .update(
        JSON.stringify([
          'pricing',
          prov,
          k,
          e.mode,
          e.input,
          e.output,
          e.cached,
          e.cacheWrite,
          e.malformed,
          e.inputLimit,
          e.outputLimit,
          e.invalidDigest,
          Object.entries(e.long).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        ]),
      )
      .digest('hex');
    if (!e.mode || !n || (eligible(e, n) && !complete(e))) {
      row.classification = 'incomplete';
      incomplete.push(id);
      findings.push(finding(id, 'incomplete', k, row.fingerprint, ours[prov]?.[n] ?? null, 'Missing or invalid candidate fields'));
      continue;
    }
    if (!eligible(e, n)) {
      row.classification = 'excluded';
      excluded.push(id);
      continue;
    }
    row.ratesUsdPerToken = { input: e.input, output: e.output, cached: e.cached, cacheWrite: e.cacheWrite, long: e.long };
    if (e.inputLimit !== undefined) row.maxInputTokens = e.inputLimit;
    if (e.outputLimit !== undefined) row.maxOutputTokens = e.outputLimit;
    const rows = ours[prov] ?? {};
    const index = indexes.get(prov);
    const match = index?.match(n);
    if (match) {
      const base = match.key;
      row.matched = base;
      row.classification = match.basis;
      if (match.basis !== 'alias') checked.add(prov + '/' + base);
      // A source's maximum input and a model's context window are not
      // interchangeable. Flag the mismatch for a human, never copy it.
      const entry = rows[base]!;
      if (e.inputLimit !== undefined && match.basis !== 'alias') {
        row.contextComparison =
          entry.contextWindow === undefined
            ? 'unknown'
            : entry.contextWindow === e.inputLimit
              ? 'input'
              : e.outputLimit !== undefined && entry.contextWindow === e.inputLimit + e.outputLimit
                ? 'input-plus-output'
                : 'different';
      }
      if (row.contextComparison && row.contextComparison !== 'input') {
        findings.push(
          finding(
            id,
            'context',
            k,
            row.fingerprint,
            entry,
            'Context window ' +
              (entry.contextWindow ?? 'unknown') +
              ', candidate maximum input ' +
              e.inputLimit +
              (e.outputLimit === undefined ? '' : ', maximum output ' + e.outputLimit) +
              (row.contextComparison === 'input-plus-output' ? ' (sum matches)' : ''),
          ),
        );
      }
      const { differences: diff, tierBoundaries } = rateDifferences(entry.tiers, e);
      if (tierBoundaries.length) row.tierBoundaries = tierBoundaries;
      if (diff.length) {
        const detail = prov + '/' + base + ' (LiteLLM ' + k + '): ' + diff.join('; ');
        differ.push(detail);
        findings.push(finding(id, 'rate', k, row.fingerprint, [base, entry], diff.join('; ')));
      }
      continue;
    }
    const conflicts = [...new Set(index?.prefixes(n))].sort().map((key) => [key, rows[key]]);
    row.classification = conflicts.length ? 'prefix-conflict' : !f.names.test(n) ? 'unclassified' : 'missing';
    findings.push(finding(id, row.classification, k, row.fingerprint, conflicts, row.classification));
    if (seen.has(id)) continue;
    seen.add(id);
    if (row.classification === 'prefix-conflict') prefixConflicts.push(id);
    else if (row.classification === 'unclassified') unclassified.push(id);
    else missing.push(id);
  }
  for (const [prov, models] of Object.entries(ours)) {
    if (!FAMILIES[prov]) continue;
    for (const [model, price] of Object.entries(models)) {
      const id = prov + '/' + model;
      if (checked.has(id)) continue;
      const detail = `${id}: not in LiteLLM's table (check ${price.source ?? ''})`;
      differ.push(detail);
      findings.push(finding(id, 'absent', null, null, price, detail));
    }
  }
  missing = missing.filter((m) => releaseBase(m) === m || !seen.has(releaseBase(m)));
  return {
    candidates,
    findings,
    differ: differ.sort(),
    missing: missing.sort(),
    prefixConflicts: prefixConflicts.sort(),
    unclassified: unclassified.sort(),
    incomplete: incomplete.sort(),
    excluded: excluded.sort(),
  };
}

// A provider disappearing or a majority of the baseline becoming
// unrecognizable needs a source investigation before a price review.
export function coverage(ours: PriceTable, candidates: Candidate[]) {
  const providers = Object.entries(ours).filter(([name, models]) => FAMILIES[name] && Object.keys(models).length);
  const counts = providers.map(([name, models]) => {
    const rows = candidates.filter((c) => c.provider === FAMILIES[name].litellm);
    return {
      name,
      expected: Object.keys(models).length,
      matched: new Set(rows.flatMap((row) => (row.matched ? [row.matched] : []))).size,
      unclassified: rows.filter((r) => r.classification === 'unclassified').length,
    };
  });
  const expected = counts.reduce((n, r) => n + r.expected, 0);
  const matched = counts.reduce((n, r) => n + r.matched, 0);
  const reason = !candidates.length
    ? 'empty-source'
    : counts.some((r) => r.matched === 0)
      ? 'provider-lost'
      : matched * 2 < expected
        ? 'coverage-lost'
        : undefined;
  return { reason, expected, matched, providers: counts };
}

if (import.meta.main) {
  const { values: o } = parseArgs({ options: { src: { type: 'string' }, json: { type: 'boolean' } } });
  let parsed: ReturnType<typeof parse>;
  let digest: string;
  let reason = 'unavailable';
  try {
    const bytes = o.src ? readFileSync(o.src) : (await publicMetadata({ purpose: 'price-review' }))[0]!;
    reason = 'invalid-source';
    const source = responseText(bytes);
    if (!source.trim()) reason = 'empty-source';
    digest = createHash('sha256').update(bytes).digest('hex');
    if (!o.json) console.log('candidate sha256', digest);
    parsed = parse(source);
    if (!o.json && parsed.skipped) console.log(`skipped: ${parsed.skipped} metadata and unsupported model keys`);
  } catch {
    if (o.json) console.log(JSON.stringify({ version: 1, baseline: PRICE_VERSION, status: 'collection-failed', reason }));
    console.error('pricecheck: ' + reason);
    process.exit(2);
  }
  const { entries, skipped, omissions } = parsed;
  const { findings, ...r } = compare(pricing.providers, entries);
  const checks = coverage(pricing.providers, r.candidates);
  if (checks.reason) {
    if (o.json)
      console.log(
        JSON.stringify({
          version: 1,
          baseline: PRICE_VERSION,
          candidate: digest,
          status: 'collection-failed',
          reason: checks.reason,
          coverage: checks,
          skipped,
          omissions,
          ...r,
        }),
      );
    console.error('pricecheck: ' + checks.reason);
    process.exit(2);
  }
  const review = { maintainer: dataset.maintainer, ...reviewQueue(findings, Date.now()) };
  // Manual comparisons retain their exit status even if all differences
  // have dispositions. Only the scheduled reminder uses the filtered queue.
  const pending = findings.length > 0;
  if (o.json) {
    console.log(
      JSON.stringify({
        version: 1,
        baseline: PRICE_VERSION,
        candidate: digest,
        skipped,
        omissions,
        coverage: checks,
        review,
        status: pending ? 'review-required' : 'matched',
        ...r,
      }),
    );
    process.exitCode = pending ? 1 : 0;
  } else {
    for (const l of r.differ) console.log(`differs: ${l}`);
    for (const l of r.missing) console.log(`missing: ${l}`);
    for (const group of ['prefixConflicts', 'unclassified', 'incomplete'] as const)
      for (const name of r[group]) console.log(group + ': ' + name);
    for (const row of findings) if (row.kind === 'context') console.log('context: ' + row.key + ' ' + row.detail);
    if (pending) {
      console.log(review.maintainer, review.pending.length, 'pending,', review.rejected.length, 'rejected until review');
      console.log("Check each against the provider's price page, then edit plugins/pricing/data/pricing.json.");
      process.exitCode = 1;
    } else console.log("pricing.json agrees with LiteLLM's table.");
  }
}
