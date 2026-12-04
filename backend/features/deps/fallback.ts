// Deterministic offline / network-failure fallback resolver for managed
// dependencies (primarily when `claude-agent-sdk` is unavailable offline or
// fails to provision due to network failure).
//
// Returns structured machine-readable codes ONLY — never user-facing prose.

export type FallbackProviderKind = 'subscription' | 'api' | 'local';

export interface FallbackProviderCandidate {
  /** Canonical provider identifier (e.g. `sub_codex`, `sub_kimi`, `sub_grok`, `sub_agy`, `local`, or API entry id). */
  readonly id: string;
  readonly kind: FallbackProviderKind;
  readonly available: boolean;
  readonly verified: boolean;
  readonly isolation?: 'strict' | 'ephemeral_home' | 'opt_in';
  readonly model?: string;
  readonly unavailableReason?: string;
}

export interface ResolveFallbackInput {
  /** Machine-readable failure code that triggered fallback (e.g. `sdk_unavailable`, `sdk_missing`, `offline`). */
  readonly reason: string;
  /** Optional user-preferred fallback provider id (from `deps.fallbackProvider`). */
  readonly preferred?: string;
  /** Candidate providers to evaluate. */
  readonly availableProviders: readonly FallbackProviderCandidate[];
  /** Whether automatic fallback is allowed (`deps.fallbackToAcp`). */
  readonly allowFallback: boolean;
  /** Provider IDs to exclude from selection (typically the failed primary provider). */
  readonly exclude?: readonly string[];
}

export type FallbackOutcomeCode = 'preferred_selected' | 'priority_selected' | 'fallback_disabled' | 'no_candidate';

export interface FallbackResolution {
  readonly fallbackAvailable: boolean;
  readonly autoFallbackEnabled: boolean;
  readonly recommended: FallbackProviderCandidate | null;
  readonly candidates: readonly FallbackProviderCandidate[];
  readonly reason: string;
  readonly outcome: FallbackOutcomeCode;
}

/** Deterministic fallback priority ranking (lower number = higher priority):
 *  1. `sub_codex` (strict isolation, native CLI)
 *  2. `sub_kimi` (ephemeral_home ACP)
 *  3. `sub_grok` (ephemeral_home ACP)
 *  4. Configured API providers (deterministic alphabetical tie-break)
 *  5. `local` (local llama engine with installed text model)
 *  6. Opted-in `sub_agy` (only when `available && verified`, never auto-probed) */
function priorityOf(c: FallbackProviderCandidate): number {
  if (c.id === 'sub_codex') return 10;
  if (c.id === 'sub_kimi') return 20;
  if (c.id === 'sub_grok') return 30;
  if (c.kind === 'api') return 40;
  if (c.id === 'local' || c.kind === 'local') return 50;
  if (c.id === 'sub_agy') return 60;
  return 70;
}

const KNOWN_SUB_KINDS = new Set(['claude', 'codex', 'kimi', 'grok', 'agy']);

/** Normalizes bare agent kinds (`kimi` -> `sub_kimi`) so user settings and
 * exclude lists match regardless of prefix style. */
export function normalizeProviderId(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (!s) return '';
  if (KNOWN_SUB_KINDS.has(s)) return `sub_${s}`;
  return s;
}

/** Deterministically resolves the best available verified fallback provider.
 * Always computes `recommended` and `candidates` (even when `allowFallback` is
 * false) so callers and the UI can offer one-click fallback while respecting
 * auto-fallback policy (`outcome: 'fallback_disabled'`). */
export function resolveFallback(input: ResolveFallbackInput): FallbackResolution {
  const excluded = new Set((input.exclude ?? []).map(normalizeProviderId).filter(Boolean));
  const preferred = normalizeProviderId(input.preferred ?? '');

  const eligible = input.availableProviders
    .filter((c) => c.available && c.verified && !excluded.has(normalizeProviderId(c.id)))
    .slice()
    .sort((a, b) => priorityOf(a) - priorityOf(b) || a.id.localeCompare(b.id));

  let recommended: FallbackProviderCandidate | null = null;
  let preferredMatched = false;

  if (preferred) {
    const match = eligible.find((c) => normalizeProviderId(c.id) === preferred);
    if (match) {
      recommended = match;
      preferredMatched = true;
    }
  }
  if (!recommended && eligible.length > 0) {
    recommended = eligible[0]!;
  }

  const fallbackAvailable = recommended !== null;
  let outcome: FallbackOutcomeCode;
  if (!recommended) {
    outcome = 'no_candidate';
  } else if (!input.allowFallback) {
    outcome = 'fallback_disabled';
  } else if (preferredMatched) {
    outcome = 'preferred_selected';
  } else {
    outcome = 'priority_selected';
  }

  return {
    fallbackAvailable,
    autoFallbackEnabled: input.allowFallback,
    recommended,
    candidates: eligible,
    reason: input.reason,
    outcome,
  };
}

/** Compact machine-readable detail string for Fail.detail (codes only, never prose). */
export function formatFallbackDetail(res: FallbackResolution): string {
  return `reason=${res.reason} fallback=${res.recommended?.id ?? 'none'} outcome=${res.outcome}`;
}
