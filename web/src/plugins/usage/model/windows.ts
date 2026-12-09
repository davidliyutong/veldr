// Window predicates, staleness, machine probe diagnostics, and Antigravity pool classification.
import type { MachineProbeDiagnostic, StaleReason, UsageAccount, UsageSnapshot, UsageWindow } from './types';

/** A window whose reset has passed since it was read: its use is of the
 * period before, until the next poll reads the new one. */
export function pastReset(w: UsageWindow, now = Date.now() / 1000): boolean {
  return !!w.resetsAt && w.resetsAt <= now;
}

/** Why an account's cached data is stale at now (Unix seconds), or undefined
 * when fresh. Checks server-provided staleReason first, then client-side
 * past-reset detection (for windows whose reset passed after fetchedAt). */
export function accountStaleReason(
  a: Pick<UsageAccount, 'status' | 'stale' | 'staleReason' | 'windows' | 'fetchedAt'>,
  now = Date.now() / 1000,
): StaleReason | undefined {
  if (a.staleReason) return a.staleReason;
  if ((a.windows ?? []).some((w) => pastReset(w, now) && (!a.fetchedAt || a.fetchedAt < w.resetsAt!))) return 'past_reset';
  if (a.stale) return 'outdated';
  return undefined;
}

/** Whether an account's numbers are stale (explicitly stale status, server
 * stale flag, or past reset without a fresh read). */
export function isAccountStale(
  a: Pick<UsageAccount, 'status' | 'stale' | 'staleReason' | 'windows' | 'fetchedAt'>,
  now = Date.now() / 1000,
): boolean {
  return a.status === 'stale' || accountStaleReason(a, now) !== undefined;
}

/** Concise per-machine probe diagnostics for `provider` from snapshot.machines,
 * skipping disabled machines and deduplicating entries already shown inside an
 * account card's issues list. */
export function providerMachineDiagnostics(
  snapshot: UsageSnapshot | undefined,
  provider: string,
  accounts: readonly UsageAccount[] = [],
  isDisabled: (m: string) => boolean = () => false,
): MachineProbeDiagnostic[] {
  if (!snapshot?.machines) return [];
  const cardIssues = new Set<string>();
  for (const a of accounts) {
    if (a.provider !== provider) continue;
    for (const i of a.issues ?? []) {
      cardIssues.add(`${i.machine}\0${i.status}\0${i.code ?? ''}`);
    }
  }
  const out: MachineProbeDiagnostic[] = [];
  for (const [m, mv] of Object.entries(snapshot.machines).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (mv.status === 'disabled' || isDisabled(m)) continue;
    let diag: MachineProbeDiagnostic | undefined;
    if (mv.status === 'ok') {
      const probe = mv.providers?.[provider];
      if (probe && probe.status !== 'ok' && probe.status !== 'skipped') {
        diag = { machine: m, status: probe.status, code: probe.code };
      }
    } else if (mv.status === 'error' || mv.status === 'offline') {
      const code = mv.code ?? (mv.status === 'offline' ? 'offline' : undefined);
      diag = { machine: m, status: mv.status, code };
    }
    if (!diag) continue;
    if (cardIssues.has(`${diag.machine}\0${diag.status}\0${diag.code ?? ''}`)) continue;
    out.push(diag);
  }
  return out;
}

export const GEMINI_LABEL = /\bgemini\b/i;
export const ANTIGRAVITY_THIRD_PARTY_LABEL = /\b(claude|gpt|openai|anthropic|sonnet|opus|haiku)\b/i;

export type AntigravityPool = 'gemini' | 'third_party';

export function antigravityPoolOf(label?: string): AntigravityPool | undefined {
  if (!label) return undefined;
  if (ANTIGRAVITY_THIRD_PARTY_LABEL.test(label)) return 'third_party';
  if (GEMINI_LABEL.test(label)) return 'gemini';
  return undefined;
}

/** Whether w is an unentitled 100% Antigravity third-party (Claude/GPT) wall
 * on an account that also exposes Gemini windows. */
export function isUnentitledAntigravityWindow(provider: string, hasGemini: boolean, w: UsageWindow): boolean {
  return provider === 'antigravity' && hasGemini && ANTIGRAVITY_THIRD_PARTY_LABEL.test(w.label ?? '') && w.usedPct >= 100;
}

/** Synthetic extra-usage monthly window emitted beside Claude's extra_usage
 * USD credits; excluded from subscription windows to avoid double-counting. */
export const isExtraCreditWindow = (w: UsageWindow) => w.kind === 'monthly' && (w.label ?? '').trim().toLowerCase() === 'extra';

/** Filters an account's windows to its active/primary quota pool for single-account
 * headline and non-log summaries. Antigravity exposes separate third-party quotas
 * (Claude/GPT) that often sit at 100% when unentitled alongside Gemini quotas;
 * unentitled 100% third-party walls are excluded when Gemini windows exist, while
 * genuinely partially-used (0 < pct < 100) third-party sub-quotas stay visible. */
export function primaryWindowsOf(a: Pick<UsageAccount, 'provider' | 'windows'>): UsageWindow[] {
  const ws = a.windows ?? [];
  if (a.provider !== 'antigravity' || ws.length === 0) return ws;
  const gemini = ws.filter((w) => GEMINI_LABEL.test(w.label ?? ''));
  if (gemini.length > 0) {
    const partialThirdParty = ws.filter((w) => ANTIGRAVITY_THIRD_PARTY_LABEL.test(w.label ?? '') && w.usedPct > 0 && w.usedPct < 100);
    return partialThirdParty.length > 0 ? [...gemini, ...partialThirdParty] : gemini;
  }
  const nonThirdParty = ws.filter((w) => !ANTIGRAVITY_THIRD_PARTY_LABEL.test(w.label ?? ''));
  return nonThirdParty.length > 0 ? nonThirdParty : ws;
}

/** The window an account is closest to running out of, of its primary quota
 * pool still in the period it was read in. */
export function tightestWindow(a: UsageAccount, now = Date.now() / 1000): UsageWindow | undefined {
  let best: UsageWindow | undefined;
  for (const w of primaryWindowsOf(a)) {
    if (!pastReset(w, now) && Number.isFinite(w.usedPct) && (!best || w.usedPct > best.usedPct)) best = w;
  }
  return best;
}

/** Whether w is a 5-hour / session rate-limit window. */
export function is5hWindow(w: UsageWindow): boolean {
  return w.kind === 'session' || w.windowSec === 18000;
}

/** Whether w is a 7-day / weekly rate-limit window. */
export function is7dWindow(w: UsageWindow): boolean {
  return w.kind === 'weekly' || w.windowSec === 604800;
}

export type CycleKey = '5h' | '7d' | '30d';

/** Matches a subscription window to a standard comparable cycle key (excluding
 * per-model windows and synthetic Extra credit windows). */
export function cycleKeyOf(w: UsageWindow): CycleKey | undefined {
  if (w.kind === 'model' || isExtraCreditWindow(w)) return undefined;
  if (is5hWindow(w)) return '5h';
  if (is7dWindow(w)) return '7d';
  if (w.kind === 'monthly') return '30d';
  return undefined;
}

/** Representative unlabelled cycle window metadata for UI labels (5 hours,
 * Weekly, Monthly). */
export function cycleSampleWindow(ck: CycleKey, sample: UsageWindow): UsageWindow {
  if (ck === '5h') return { kind: 'session', usedPct: 0, windowSec: sample.windowSec || 18000 };
  if (ck === '7d') return { kind: 'weekly', usedPct: 0, windowSec: sample.windowSec || 604800 };
  return { kind: 'monthly', usedPct: 0, windowSec: sample.windowSec || 30 * 86400 };
}

/** Normalized sub-quota pool key within a cycle: separates Antigravity's
 * Gemini pool from its Claude/GPT pool, and distinct labelled sub-quotas for
 * other providers while merging standard unlabelled windows under ''. */
export function subQuotaPoolOf(provider: string, w: UsageWindow): string {
  if (provider === 'antigravity') return antigravityPoolOf(w.label) ?? 'gemini';
  return (w.label ?? '').trim().toLowerCase();
}

/** A name reduced to its letters and digits, lower case, to compare a
 * model's name with a window's label ("Opus", "GPT-5.3-Codex-Spark"). */
const bare = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/** Whether a window counts the requests of model: every window but those of
 * models (kind model), which count only the model their label names; none
 * of those when the model is not known. */
export function windowApplies(w: UsageWindow, model?: string): boolean {
  if (w.kind !== 'model') return true;
  return !!model && !!w.label && bare(model).includes(bare(w.label));
}

/** Whether an Antigravity window specifically applies to `model`: handles both
 * per-model labels (including parenthetical variants like "Gemini 3 Pro (High)")
 * and agy CLI group labels ("Gemini Models" vs "Claude and GPT"). */
export function antigravityWindowMatches(w: UsageWindow, model: string): boolean {
  if (w.kind === 'model') {
    if (!w.label) return false;
    if (bare(model).includes(bare(w.label))) return true;
    const stripped = w.label.replace(/\s*\([^)]*\)/g, '').trim();
    return !!stripped && bare(model).includes(bare(stripped));
  }
  if (!w.label) return true;
  if (ANTIGRAVITY_THIRD_PARTY_LABEL.test(model)) return ANTIGRAVITY_THIRD_PARTY_LABEL.test(w.label);
  if (GEMINI_LABEL.test(model)) return GEMINI_LABEL.test(w.label);
  return !ANTIGRAVITY_THIRD_PARTY_LABEL.test(w.label);
}
