// Ordered candidate endpoint manager per Hub (PLAN.md §8.1).
//
// Policy:
//   - Saved direct endpoints (`wss` LAN / VPN / public, `ssh`) are always tried
//     BEFORE cloud signaling (`rtc`) fallback.
//   - Bounded fallback attempts per connection round (`maxFallbackAttempts`).
//   - Bounded cloud signaling fallback attempts per rolling window (`maxCloudFallbacks`).
//   - Per-candidate exponential backoff cooldown so dead endpoints are skipped
//     until their cooldown expires, and reset immediately on success.

import type { Transport } from './transport.ts';
import type { WssClientTlsConfig } from './wss.ts';

export type DirectEndpointScope = 'lan' | 'vpn' | 'public';

export type CandidateEndpoint =
  | {
      readonly id: string;
      readonly kind: 'wss';
      readonly url: string;
      readonly tls: WssClientTlsConfig;
      readonly scope?: DirectEndpointScope;
      readonly priority?: number;
    }
  | {
      readonly id: string;
      readonly kind: 'ssh';
      readonly target: string;
      readonly instance?: string;
      readonly priority?: number;
    }
  | {
      readonly id: string;
      readonly kind: 'rtc';
      readonly hubId: string;
      readonly signalingUrl?: string;
      readonly priority?: number;
    };

export interface CandidateManagerOptions {
  /** Maximum number of candidates dialed in a single `connect()` call (default 5). */
  readonly maxFallbackAttempts?: number;
  /** Maximum cloud signaling (`rtc`) dial attempts allowed per rolling window (default 3). */
  readonly maxCloudFallbacks?: number;
  /** Rolling window duration in ms for `maxCloudFallbacks` (default 60_000). */
  readonly cloudFallbackWindowMs?: number;
  /** Initial failure cooldown in ms for a candidate (default 5_000). */
  readonly initialCooldownMs?: number;
  /** Maximum exponential backoff cooldown in ms (default 60_000). */
  readonly maxCooldownMs?: number;
  /** Cooldown growth factor on consecutive failures (default 2). */
  readonly cooldownMultiplier?: number;
  /** Per-attempt dial timeout in ms (default 8_000; 0 disables). */
  readonly attemptTimeoutMs?: number;
  /** Injectable wall clock for deterministic testing (default Date.now). */
  readonly now?: () => number;
}

export interface CandidateAttemptRecord {
  readonly candidateId: string;
  readonly kind: CandidateEndpoint['kind'];
  readonly outcome: 'connected' | 'failed' | 'skipped';
  readonly reason?: string;
  readonly cooldownUntil?: number;
}

export interface CandidateConnectResult {
  readonly transport: Transport;
  readonly candidate: CandidateEndpoint;
  readonly attempts: readonly CandidateAttemptRecord[];
}

export interface CandidateHealth {
  readonly id: string;
  readonly kind: CandidateEndpoint['kind'];
  readonly consecutiveFailures: number;
  readonly cooldownUntil: number;
  readonly lastError?: string;
  readonly lastSuccessAt?: number;
}

export class CandidateExhaustedError extends Error {
  readonly code = 'candidates_exhausted' as const;
  readonly attempts: readonly CandidateAttemptRecord[];
  readonly nextRetryAtMs: number | undefined;

  constructor(message: string, attempts: readonly CandidateAttemptRecord[], nextRetryAtMs?: number) {
    super(message);
    this.name = 'CandidateExhaustedError';
    this.attempts = attempts;
    this.nextRetryAtMs = nextRetryAtMs;
  }
}

export type CandidateDialer = (candidate: CandidateEndpoint, signal: AbortSignal) => Promise<Transport>;

interface MutableHealth {
  consecutiveFailures: number;
  cooldownUntil: number;
  lastError?: string;
  lastSuccessAt?: number;
}

const DEFAULT_MAX_FALLBACK_ATTEMPTS = 5;
const DEFAULT_MAX_CLOUD_FALLBACKS = 3;
const DEFAULT_CLOUD_FALLBACK_WINDOW_MS = 60_000;
const DEFAULT_INITIAL_COOLDOWN_MS = 5_000;
const DEFAULT_MAX_COOLDOWN_MS = 60_000;
const DEFAULT_COOLDOWN_MULTIPLIER = 2;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 8_000;

function isCloudCandidate(c: CandidateEndpoint): boolean {
  return c.kind === 'rtc';
}

function scopeRank(c: CandidateEndpoint): number {
  if (c.kind === 'wss') {
    switch (c.scope) {
      case 'lan':
        return 0;
      case 'vpn':
        return 1;
      case 'public':
        return 2;
      default:
        return 3;
    }
  }
  if (c.kind === 'ssh') return 4;
  return 10;
}

/** Manages an ordered per-Hub candidate endpoint list with bounded fallback and cooldown. */
export class CandidateManager {
  private readonly maxFallbackAttempts: number;
  private readonly maxCloudFallbacks: number;
  private readonly cloudFallbackWindowMs: number;
  private readonly initialCooldownMs: number;
  private readonly maxCooldownMs: number;
  private readonly cooldownMultiplier: number;
  private readonly attemptTimeoutMs: number;
  private readonly now: () => number;

  private candidates: CandidateEndpoint[] = [];
  private readonly health = new Map<string, MutableHealth>();
  private readonly cloudAttemptTimestamps: number[] = [];

  constructor(initialCandidates: readonly CandidateEndpoint[] = [], opts: CandidateManagerOptions = {}) {
    this.maxFallbackAttempts = Math.max(1, opts.maxFallbackAttempts ?? DEFAULT_MAX_FALLBACK_ATTEMPTS);
    this.maxCloudFallbacks = Math.max(0, opts.maxCloudFallbacks ?? DEFAULT_MAX_CLOUD_FALLBACKS);
    this.cloudFallbackWindowMs = Math.max(1, opts.cloudFallbackWindowMs ?? DEFAULT_CLOUD_FALLBACK_WINDOW_MS);
    this.initialCooldownMs = Math.max(0, opts.initialCooldownMs ?? DEFAULT_INITIAL_COOLDOWN_MS);
    this.maxCooldownMs = Math.max(this.initialCooldownMs, opts.maxCooldownMs ?? DEFAULT_MAX_COOLDOWN_MS);
    this.cooldownMultiplier = Math.max(1, opts.cooldownMultiplier ?? DEFAULT_COOLDOWN_MULTIPLIER);
    this.attemptTimeoutMs = Math.max(0, opts.attemptTimeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS);
    this.now = opts.now ?? Date.now;
    this.setCandidates(initialCandidates);
  }

  /** Replaces the saved candidate list for this Hub while preserving health state for unchanged IDs. */
  setCandidates(candidates: readonly CandidateEndpoint[]): void {
    const seen = new Set<string>();
    const deduped: CandidateEndpoint[] = [];
    for (const c of candidates) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      deduped.push(c);
    }
    this.candidates = deduped;
    for (const id of [...this.health.keys()]) {
      if (!seen.has(id)) this.health.delete(id);
    }
  }

  /** Returns candidates ordered with direct endpoints (`wss` LAN/VPN/public, `ssh`)
   * strictly ahead of cloud signaling (`rtc`) fallback. */
  orderedCandidates(): readonly CandidateEndpoint[] {
    return this.candidates
      .map((candidate, index) => ({ candidate, index }))
      .sort((a, b) => {
        // 1. Direct endpoints ALWAYS precede cloud signaling (`rtc`).
        const cloudDiff = Number(isCloudCandidate(a.candidate)) - Number(isCloudCandidate(b.candidate));
        if (cloudDiff !== 0) return cloudDiff;

        // 2. Explicit priority ascending (lower wins) within each tier.
        const prioA = a.candidate.priority ?? Number.MAX_SAFE_INTEGER;
        const prioB = b.candidate.priority ?? Number.MAX_SAFE_INTEGER;
        if (prioA !== prioB) return prioA - prioB;

        // 3. Direct endpoint scope preference: LAN -> VPN -> public -> unspecified -> SSH.
        const scopeDiff = scopeRank(a.candidate) - scopeRank(b.candidate);
        if (scopeDiff !== 0) return scopeDiff;

        // 4. Preserve configured insertion order.
        return a.index - b.index;
      })
      .map((entry) => entry.candidate);
  }

  /** Returns a snapshot of failure/cooldown state for a candidate. */
  getHealth(candidateId: string): CandidateHealth | undefined {
    const cand = this.candidates.find((c) => c.id === candidateId);
    if (!cand) return undefined;
    const h = this.health.get(candidateId);
    return {
      id: cand.id,
      kind: cand.kind,
      consecutiveFailures: h?.consecutiveFailures ?? 0,
      cooldownUntil: h?.cooldownUntil ?? 0,
      lastError: h?.lastError,
      lastSuccessAt: h?.lastSuccessAt,
    };
  }

  /** Records a successful connection, clearing failure count and cooldown. */
  recordSuccess(candidateId: string): void {
    const h = this.ensureHealth(candidateId);
    h.consecutiveFailures = 0;
    h.cooldownUntil = 0;
    h.lastError = undefined;
    h.lastSuccessAt = this.now();
  }

  /** Records a failed attempt, applying bounded exponential backoff cooldown. */
  recordFailure(candidateId: string, reason: string): number {
    const t = this.now();
    const h = this.ensureHealth(candidateId);
    h.consecutiveFailures += 1;
    h.lastError = reason;
    const backoff = Math.min(
      this.maxCooldownMs,
      Math.round(this.initialCooldownMs * Math.pow(this.cooldownMultiplier, h.consecutiveFailures - 1)),
    );
    h.cooldownUntil = t + backoff;
    return h.cooldownUntil;
  }

  /** Clears all failure/cooldown state and cloud fallback window history. */
  reset(): void {
    this.health.clear();
    this.cloudAttemptTimestamps.length = 0;
  }

  /** Attempts candidates in priority order (direct first, cloud `rtc` fallback last),
   * honoring cooldowns, `maxFallbackAttempts`, and `maxCloudFallbacks`. */
  async connect(
    dialer: CandidateDialer,
    opts: { readonly signal?: AbortSignal; readonly attemptTimeoutMs?: number } = {},
  ): Promise<CandidateConnectResult> {
    const ordered = this.orderedCandidates();
    const attempts: CandidateAttemptRecord[] = [];
    const perAttemptTimeout = opts.attemptTimeoutMs ?? this.attemptTimeoutMs;
    let dialedCount = 0;
    let earliestRetry: number | undefined;

    const noteRetry = (ts: number) => {
      if (earliestRetry === undefined || ts < earliestRetry) {
        earliestRetry = ts;
      }
    };

    for (const candidate of ordered) {
      if (opts.signal?.aborted) {
        attempts.push({
          candidateId: candidate.id,
          kind: candidate.kind,
          outcome: 'skipped',
          reason: 'aborted',
        });
        break;
      }

      const nowMs = this.now();
      const h = this.health.get(candidate.id);
      if (h && h.cooldownUntil > nowMs) {
        noteRetry(h.cooldownUntil);
        attempts.push({
          candidateId: candidate.id,
          kind: candidate.kind,
          outcome: 'skipped',
          reason: 'cooldown',
          cooldownUntil: h.cooldownUntil,
        });
        continue;
      }

      if (dialedCount >= this.maxFallbackAttempts) {
        attempts.push({
          candidateId: candidate.id,
          kind: candidate.kind,
          outcome: 'skipped',
          reason: 'max_fallback_attempts',
        });
        continue;
      }

      if (isCloudCandidate(candidate)) {
        this.pruneCloudWindow(nowMs);
        if (this.cloudAttemptTimestamps.length >= this.maxCloudFallbacks) {
          const oldest = this.cloudAttemptTimestamps[0];
          const retryAt = oldest !== undefined ? oldest + this.cloudFallbackWindowMs : undefined;
          if (retryAt !== undefined) noteRetry(retryAt);
          attempts.push({
            candidateId: candidate.id,
            kind: candidate.kind,
            outcome: 'skipped',
            reason: 'cloud_fallback_limit',
            cooldownUntil: retryAt,
          });
          continue;
        }
        this.cloudAttemptTimestamps.push(nowMs);
      }

      dialedCount++;
      try {
        const transport = await this.dialWithTimeout(dialer, candidate, perAttemptTimeout, opts.signal);
        this.recordSuccess(candidate.id);
        attempts.push({
          candidateId: candidate.id,
          kind: candidate.kind,
          outcome: 'connected',
        });
        return { transport, candidate, attempts };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const cooldownUntil = this.recordFailure(candidate.id, reason);
        noteRetry(cooldownUntil);
        attempts.push({
          candidateId: candidate.id,
          kind: candidate.kind,
          outcome: 'failed',
          reason,
          cooldownUntil,
        });
      }
    }

    throw new CandidateExhaustedError(
      `all candidate endpoints failed or unavailable (${attempts.length} evaluated, ${dialedCount} dialed)`,
      attempts,
      earliestRetry,
    );
  }

  private pruneCloudWindow(nowMs: number): void {
    const cutoff = nowMs - this.cloudFallbackWindowMs;
    while (this.cloudAttemptTimestamps.length > 0 && this.cloudAttemptTimestamps[0]! <= cutoff) {
      this.cloudAttemptTimestamps.shift();
    }
  }

  private ensureHealth(candidateId: string): MutableHealth {
    let h = this.health.get(candidateId);
    if (!h) {
      h = { consecutiveFailures: 0, cooldownUntil: 0 };
      this.health.set(candidateId, h);
    }
    return h;
  }

  private dialWithTimeout(
    dialer: CandidateDialer,
    candidate: CandidateEndpoint,
    timeoutMs: number,
    outerSignal?: AbortSignal,
  ): Promise<Transport> {
    const controller = new AbortController();
    const onOuterAbort = () => controller.abort();
    outerSignal?.addEventListener('abort', onOuterAbort, { once: true });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const dialPromise = dialer(candidate, controller.signal);

    if (timeoutMs <= 0) {
      return dialPromise.finally(() => {
        outerSignal?.removeEventListener('abort', onOuterAbort);
      });
    }

    return new Promise<Transport>((resolve, reject) => {
      let settled = false;
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        controller.abort();
        outerSignal?.removeEventListener('abort', onOuterAbort);
        reject(new Error(`attempt timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();

      dialPromise.then(
        (transport) => {
          if (settled) {
            transport.close('attempt_timed_out');
            return;
          }
          settled = true;
          if (timer) clearTimeout(timer);
          outerSignal?.removeEventListener('abort', onOuterAbort);
          resolve(transport);
        },
        (err) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          outerSignal?.removeEventListener('abort', onOuterAbort);
          reject(err);
        },
      );
    });
  }
}
