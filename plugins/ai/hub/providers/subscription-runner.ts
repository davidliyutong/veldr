// Node-clean AI subscription policy engine: 3-tier isolation gate, unknown-kind
// refusal, quiet `--version` probe with positive-only 5-minute cache, macOS
// Lazy Keychain invariant (never spawning `opt_in` CLIs during probe()),
// stale scratch cleanup, model listing, one-shot dispatch, and graceful close.
// Host-specific execution (login shell env, process groups, SDK provisioning,
// adapter runners) is injected through SubscriptionExecutionRuntime.
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SLUG } from '../../../../backend/shared/lib/brand.ts';
import { VERSION } from '../../../../backend/shared/proto/agentproto/index.ts';
import { Adapter, chatSpec, oneShots } from '../../../../backend/shared/agents/kinds.ts';
import type { SubscriptionGatePin } from '../../../../backend/shared/artifacts/manifest.ts';
import { Fail } from '../../../../backend/kernel/fail.ts';
import type { ModelInfo } from '../../../providers/shared/types.ts';
import {
  DEFAULT_SUBSCRIPTION_ISOLATION,
  SUBSCRIPTION_KINDS,
  type ClaudeSdkPin,
  type SubscriptionExecutionRuntime,
  type SubscriptionIsolation,
  type SubscriptionKind,
  type SubscriptionProcess,
  type SubscriptionRunner,
  type SubscriptionStatus,
} from '../../shared/providers/subscription.ts';
import type { GenerateRequest, GenerateResult } from '../../shared/providers/types.ts';

export interface SubscriptionGateEntry {
  verified: boolean;
  isolation: SubscriptionIsolation;
  minVersion?: string;
}

export type SubscriptionGateOverride = Readonly<
  Record<SubscriptionKind, { verified: boolean; isolation?: SubscriptionIsolation; minVersion?: string }>
>;

/** Three-tier isolation acceptance gate per subscription kind, as each
 * kind's chat spec declares its oneShot (shared/agents/kinds.ts):
 *  - `strict` (`claude`, `codex`, `pi`): native CLI/SDK flags prove all 6 invariants
 *    (tools, MCP, hooks, project config, zero disk persistence, no Vault/project env),
 *    from the kind's minVersion on.
 *  - `ephemeral_home` (`kimi`, `grok`): Ephemeral-Home Credential Sandbox (0700
 *    temp home, verified regular-file 0600 credential copy, empty MCP/hooks
 *    configs) plus ACP capability/permission/RPC refusal.
 *  - `opt_in` (`agy`): uses macOS Keychain / shared home; NEVER spawned during
 *    probe() or startup, enabled only when `ai.allowOptInSubscriptions` is true. */
export const DEFAULT_SUBSCRIPTION_GATE: Readonly<Record<SubscriptionKind, SubscriptionGateEntry>> = Object.freeze(
  Object.fromEntries(
    oneShots().map(([kind, o]): [string, SubscriptionGateEntry] => [
      kind,
      { verified: o.isolation !== 'opt_in', isolation: o.isolation, ...(o.minVersion ? { minVersion: o.minVersion } : {}) },
    ]),
  ),
);

const VERSION_CACHE_MS = 5 * 60_000;
const VERSION_PROBE_TIMEOUT_MS = 8_000;
const STALE_SCRATCH_MS = 60 * 60_000;
const MAX_VERSION_OUTPUT = 4096;

export interface SubscriptionRunnerOptions {
  scratchRoot: string;
  runtime: SubscriptionExecutionRuntime;
  /** Override acceptance gate (tests / verification harness). */
  gate?: SubscriptionGateOverride;
  /** Allow opt-in shared-auth subscriptions such as `agy` (also bound dynamically via setAllowOptIn). */
  allowOptIn?: boolean | (() => boolean);
  /** Override CLI binary resolution (tests). */
  resolveBin?: (cmd: string, env: Record<string, string>) => Promise<string | undefined>;
  /** Override CLI version discovery (tests). */
  probeVersion?: (kind: SubscriptionKind, bin: string, env: Record<string, string>, signal: AbortSignal) => Promise<string | undefined>;
  /** Override independent `--version` probe timeout in ms (tests). */
  versionProbeTimeoutMs?: number;
  /** Override graceful close wait in ms before SIGTERM escalation (tests). */
  closeGraceMs?: number;
  /** Clock override for positive version cache TTL and stale scratch sweep (tests). */
  now?: () => number;
}

/** Structured short technical detail for `version_unsupported` failures (no prose). */
export function versionDetail(detected: string | undefined, required: string): string {
  return `detected=${detected ?? 'unknown'} required>=${required}`;
}

const SEMVER_PARTS_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly string[];
}

function parseSemver(raw: string): ParsedSemver | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 256) return null;
  const m = SEMVER_PARTS_RE.exec(raw);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch, prerelease: m[4] ? m[4].split('.') : [] };
}

/** Extracts the first semver version (X.Y.Z with optional prerelease/build) from CLI --version output. */
export function parseCliVersion(raw: string): string | undefined {
  const m = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)\b/.exec(raw);
  return m?.[1];
}

/** Compares two SemVer 2.0.0 version strings (-1, 0, 1). Build metadata is
 * ignored for precedence; malformed inputs fail closed by returning -1. */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return -1;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;
  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ia = aPre[i]!;
    const ib = bPre[i]!;
    if (ia === ib) continue;
    const aNum = /^\d+$/.test(ia);
    const bNum = /^\d+$/.test(ib);
    if (aNum && bNum) {
      const na = BigInt(ia);
      const nb = BigInt(ib);
      if (na !== nb) return na < nb ? -1 : 1;
      continue;
    }
    if (aNum !== bNum) return aNum ? -1 : 1;
    return ia < ib ? -1 : 1;
  }
  if (aPre.length !== bPre.length) return aPre.length < bPre.length ? -1 : 1;
  return 0;
}

/** Ensures root exists with 0700 permissions and removes `ai-*` scratch
 * directories older than STALE_SCRATCH_MS. */
export function sweepStaleScratch(root: string, now = Date.now()): void {
  try {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(root, 0o700);
    for (const name of readdirSync(root)) {
      if (!name.startsWith('ai-')) continue;
      const full = join(root, name);
      try {
        const st = lstatSync(full);
        if (st.isDirectory() && now - st.mtimeMs >= STALE_SCRATCH_MS) {
          rmSync(full, { recursive: true, force: true });
        }
      } catch {
        // ignore race
      }
    }
  } catch {
    // non-fatal
  }
}

export function createSubscriptionRunner(o: SubscriptionRunnerOptions): SubscriptionRunner {
  const now = o.now ?? Date.now;
  sweepStaleScratch(o.scratchRoot, now());

  let gateFn: () => Readonly<Record<string, { verified?: boolean; isolation?: SubscriptionIsolation; minVersion?: string }>> = () =>
    o.gate ?? DEFAULT_SUBSCRIPTION_GATE;
  const resolveBin = o.resolveBin ?? ((cmd: string, env: Record<string, string>) => o.runtime.resolveBin(cmd, env));
  const closeGraceMs = o.closeGraceMs ?? 7500;
  const versionProbeTimeoutMs = o.versionProbeTimeoutMs ?? VERSION_PROBE_TIMEOUT_MS;
  const client = { name: SLUG, version: VERSION };

  let allowOptInFn: () => boolean = typeof o.allowOptIn === 'function' ? o.allowOptIn : () => Boolean(o.allowOptIn);

  // Positive-only cache: never store undefined so transient probe timeouts,
  // aborts, or non-zero exits cannot poison subsequent checks.
  const versionCache = new Map<string, { version: string; at: number }>();
  const activeRuns = new Set<Promise<unknown>>();

  function gateState(
    kind: SubscriptionKind,
  ):
    | { allowed: true; isolation: SubscriptionIsolation; minVersion?: string }
    | { allowed: false; isolation: SubscriptionIsolation; reason: 'opt_in_required' | 'isolation_unverified' } {
    // A kind the gate does not name is not verified.
    const raw = gateFn()[kind] ?? { verified: false };
    const isolation: SubscriptionIsolation = raw.isolation ?? DEFAULT_SUBSCRIPTION_ISOLATION[kind] ?? 'opt_in';
    const floor = DEFAULT_SUBSCRIPTION_GATE[kind]?.minVersion;
    const minVersion = floor && (!raw.minVersion || compareVersions(floor, raw.minVersion) > 0) ? floor : raw.minVersion;
    if (raw.verified) {
      return { allowed: true, isolation, ...(minVersion ? { minVersion } : {}) };
    }
    if (isolation === 'opt_in') {
      if (allowOptInFn()) {
        return { allowed: true, isolation, ...(minVersion ? { minVersion } : {}) };
      }
      return { allowed: false, isolation, reason: 'opt_in_required' };
    }
    return { allowed: false, isolation, reason: 'isolation_unverified' };
  }

  async function detectVersion(
    kind: SubscriptionKind,
    bin: string,
    env: Record<string, string>,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (o.probeVersion) return o.probeVersion(kind, bin, env, signal);
    const key = kind + '\0' + bin;
    const cached = versionCache.get(key);
    if (cached && now() - cached.at < VERSION_CACHE_MS) return cached.version;
    if (signal.aborted) return undefined;
    const pi = chatSpec(kind)?.adapter === Adapter.Pi;
    const probeEnv: Record<string, string> = pi
      ? {
          HOME: o.scratchRoot,
          PATH: env.PATH ?? '/usr/bin:/bin',
          PI_CODING_AGENT_DIR: join(o.scratchRoot, 'pi-version'),
          PI_OFFLINE: '1',
          PI_SKIP_VERSION_CHECK: '1',
          CI: 'true',
        }
      : {
          ...env,
          DISABLE_AUTOUPDATER: '1',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
        };
    let p: SubscriptionProcess;
    try {
      p = await o.runtime.spawn([bin, '--version'], { cwd: o.scratchRoot, env: probeEnv });
    } catch {
      return undefined;
    }
    p.closeInput();
    const chunks: Buffer[] = [];
    let total = 0;
    const reader = p.stdout.getReader();
    const read = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        const take = Math.min(value.byteLength, MAX_VERSION_OUTPUT - total);
        if (take > 0) {
          chunks.push(Buffer.from(value.subarray(0, take)));
          total += take;
        }
        if (total >= MAX_VERSION_OUTPUT) break;
      }
    })().catch(() => {});
    let timedOut = false;
    let aborted = false;
    let exitTimer: ReturnType<typeof setTimeout> | undefined;
    let readTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      p.signal('SIGKILL');
    }, versionProbeTimeoutMs);
    timer.unref?.();
    const onAbort = () => {
      aborted = true;
      p.signal('SIGKILL');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    try {
      await Promise.race([
        p.exited,
        new Promise<void>((r) => {
          exitTimer = setTimeout(r, versionProbeTimeoutMs + 200);
          exitTimer.unref?.();
        }),
      ]);
      await Promise.race([
        read,
        new Promise<void>((r) => {
          readTimer = setTimeout(r, 200);
          readTimer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
      clearTimeout(exitTimer);
      clearTimeout(readTimer);
      signal.removeEventListener('abort', onAbort);
      void reader.cancel().catch(() => {});
      await p.stop({ grace: 0, term: 500, drain: 200 }).catch(() => {});
    }
    if (aborted || signal.aborted || timedOut || !p.gone || p.status() !== 'exit status 0') {
      return undefined;
    }
    const stdout = Buffer.concat(chunks).toString('utf8');
    const version = pi
      ? /^1\.\d+\.\d+$/.test(stdout.trim())
        ? stdout.trim()
        : undefined
      : (parseCliVersion(stdout) ?? parseCliVersion(p.stderr()));
    if (version) versionCache.set(key, { version, at: now() });
    return version;
  }

  async function resolveArgv(
    kind: SubscriptionKind,
    env: Record<string, string>,
  ): Promise<{ argv: string[]; spec: NonNullable<ReturnType<typeof chatSpec>> }> {
    const spec = chatSpec(kind);
    if (!spec || spec.argv.length === 0) throw new Fail('provider_unavailable', 503, `unknown subscription kind: ${kind}`);
    const bin = await resolveBin(spec.argv[0]!, env);
    if (!bin) throw new Fail('provider_unavailable', 503, `${kind} CLI not found in PATH`);
    return { argv: [bin, ...spec.argv.slice(1)], spec };
  }

  function meetsMinVersion(minVersion: string | undefined, version: string | undefined): boolean {
    if (!minVersion) return true;
    return Boolean(version && compareVersions(version, minVersion) >= 0);
  }

  /** The user's environment and kind's command line, once kind is allowed by
   * the isolation/opt-in gate and its CLI is recent enough. */
  async function prepare(kind: SubscriptionKind, signal: AbortSignal) {
    if (!SUBSCRIPTION_KINDS.includes(kind)) {
      throw new Fail('provider_unavailable', 503, `unknown subscription kind: ${kind}`);
    }
    const st = gateState(kind);
    if (!st.allowed) {
      if (st.reason === 'opt_in_required') {
        throw new Fail('opt_in_required', 503, `${kind} subscription requires enabling ai.allowOptInSubscriptions`);
      }
      throw new Fail('isolation_unverified', 503, `${kind} subscription has not passed isolation verification`);
    }
    const userEnv = await o.runtime.getUserEnv(signal);
    const { argv, spec } = await resolveArgv(kind, userEnv);
    if (st.minVersion) {
      const version = await detectVersion(kind, argv[0]!, userEnv, signal);
      if (!meetsMinVersion(st.minVersion, version)) {
        throw new Fail('version_unsupported', 503, `${kind} CLI version ${version ?? 'unknown'} is older than ${st.minVersion}`, {
          detail: versionDetail(version, st.minVersion),
        });
      }
    }
    return { userEnv, argv, spec };
  }

  /** Runs task, waited for by close. */
  async function tracked<T>(task: Promise<T>): Promise<T> {
    activeRuns.add(task);
    try {
      return await task;
    } finally {
      activeRuns.delete(task);
    }
  }

  return {
    verified: (kind: string) => SUBSCRIPTION_KINDS.includes(kind) && gateState(kind).allowed,
    isolation: (kind: string) => (SUBSCRIPTION_KINDS.includes(kind) ? gateState(kind).isolation : undefined),
    gateReason: (kind: string) => {
      if (!SUBSCRIPTION_KINDS.includes(kind)) return 'isolation_unverified';
      const st = gateState(kind);
      return st.allowed ? undefined : st.reason;
    },
    setAllowOptIn(fn: () => boolean) {
      allowOptInFn = fn;
    },
    setGate(fn: () => Readonly<Record<string, SubscriptionGatePin>>) {
      gateFn = fn;
    },
    setClaudeSdkPin(resolve: () => ClaudeSdkPin, extraSeedDirs?: () => readonly string[]) {
      o.runtime.setClaudeSdkPin?.(resolve, extraSeedDirs);
    },
    async evictWarm(kind?: SubscriptionKind): Promise<void> {
      await o.runtime.acp.evictWarm(kind);
    },
    async probe(signal: AbortSignal): Promise<SubscriptionStatus[]> {
      let userEnv: Record<string, string> = {};
      try {
        userEnv = await o.runtime.getUserEnv(signal);
      } catch {
        userEnv = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
      }
      const sdkCanProvision = await o.runtime.claudeSdkCanProvision().catch(() => false);

      return Promise.all(
        SUBSCRIPTION_KINDS.map(async (kind): Promise<SubscriptionStatus> => {
          const st = gateState(kind);
          if (!st.allowed) {
            return {
              kind,
              supportedPlatform: true,
              isolation: st.isolation,
              verified: false,
              available: false,
              reason: st.reason,
            };
          }
          const spec = chatSpec(kind);
          const bin = spec?.argv[0] ? await resolveBin(spec.argv[0], userEnv).catch(() => undefined) : undefined;
          if (!bin) {
            return {
              kind,
              supportedPlatform: true,
              isolation: st.isolation,
              verified: true,
              available: false,
              reason: 'cli_missing',
            };
          }
          // macOS Lazy Keychain invariant: opt_in / Keychain-bound CLIs (like agy)
          // MUST NEVER be spawned during probe() or startup — not even for --version.
          let version: string | undefined;
          if (st.isolation !== 'opt_in' && st.minVersion) {
            version = await detectVersion(kind, bin, userEnv, signal).catch(() => undefined);
            if (!meetsMinVersion(st.minVersion, version)) {
              return {
                kind,
                supportedPlatform: true,
                isolation: st.isolation,
                verified: false,
                available: false,
                reason: 'version_unsupported',
                ...(version ? { version } : {}),
                minVersion: st.minVersion,
                detail: versionDetail(version, st.minVersion),
              };
            }
          }
          if (spec?.adapter === Adapter.Claude && !sdkCanProvision) {
            return {
              kind,
              supportedPlatform: true,
              isolation: st.isolation,
              verified: true,
              available: false,
              reason: 'sdk_missing',
              ...(version ? { version } : {}),
            };
          }
          return {
            kind,
            supportedPlatform: true,
            isolation: st.isolation,
            verified: true,
            available: true,
            ...(version ? { version } : {}),
          };
        }),
      );
    },

    async listModels(kind: string, signal: AbortSignal): Promise<ModelInfo[]> {
      if (!SUBSCRIPTION_KINDS.includes(kind)) {
        throw new Fail('provider_unavailable', 503, `unknown subscription kind: ${kind}`);
      }
      const k = kind as SubscriptionKind;
      return tracked(
        (async (): Promise<ModelInfo[]> => {
          const { userEnv, argv, spec } = await prepare(k, signal);
          if (spec.adapter === Adapter.Claude) {
            return o.runtime.claude.listModels({ argv, spec, userEnv, scratchRoot: o.scratchRoot, signal });
          }
          if (spec.adapter === Adapter.Codex) {
            return o.runtime.codex.listModels({ argv, spec, userEnv, client, scratchRoot: o.scratchRoot, signal });
          }
          if (spec.adapter === Adapter.Pi) return o.runtime.pi.listModels({ argv, spec, userEnv, scratchRoot: o.scratchRoot, signal });
          if (spec.adapter !== Adapter.ACP) {
            const unsupported: never = spec.adapter;
            throw new Error('Unsupported subscription adapter ' + String(unsupported));
          }
          return o.runtime.acp.listModels({ kind: k, argv, spec, userEnv, client, scratchRoot: o.scratchRoot, signal });
        })(),
      );
    },

    async run(req: GenerateRequest & { kind: SubscriptionKind }): Promise<GenerateResult> {
      return tracked(
        (async (): Promise<GenerateResult> => {
          const { userEnv, argv, spec } = await prepare(req.kind, req.signal);

          if (spec.adapter === Adapter.Claude) {
            return o.runtime.claude.run({
              argv,
              spec,
              userEnv,
              system: req.system,
              user: req.user,
              model: req.model || undefined,
              jsonSchema: req.jsonSchema?.schema,
              scratchRoot: o.scratchRoot,
              signal: req.signal,
            });
          }

          if (spec.adapter === Adapter.Codex) {
            return o.runtime.codex.run({
              argv,
              spec,
              userEnv,
              client,
              system: req.system,
              user: req.user,
              model: req.model || undefined,
              jsonSchema: req.jsonSchema?.schema,
              scratchRoot: o.scratchRoot,
              signal: req.signal,
            });
          }

          if (spec.adapter === Adapter.Pi)
            return o.runtime.pi.run({
              argv,
              spec,
              userEnv,
              system: req.system,
              user: req.user,
              model: req.model,
              maxOutputTokens: req.maxOutputTokens,
              jsonSchema: req.jsonSchema?.schema,
              scratchRoot: o.scratchRoot,
              signal: req.signal,
            });
          if (spec.adapter !== Adapter.ACP) {
            const unsupported: never = spec.adapter;
            throw new Error('Unsupported subscription adapter ' + String(unsupported));
          }
          return o.runtime.acp.run({
            kind: req.kind,
            argv,
            spec,
            userEnv,
            client,
            system: req.system,
            user: req.user,
            model: req.model || undefined,
            maxOutputTokens: req.maxOutputTokens,
            jsonSchema: req.jsonSchema?.schema,
            scratchRoot: o.scratchRoot,
            signal: req.signal,
          });
        })(),
      );
    },

    async close(): Promise<void> {
      // Tear down idle warm ACP processes immediately and prevent new parking.
      await o.runtime.acp.closeWarm();
      // Allow in-flight oneshot finally blocks to finish their graceful
      // stdin-EOF -> grace -> SIGTERM -> SIGKILL teardown before escalating.
      if (activeRuns.size > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.allSettled([...activeRuns]),
            new Promise<void>((r) => {
              timer = setTimeout(r, closeGraceMs);
              timer.unref?.();
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      await o.runtime.acp.closeWarm();
      await o.runtime.drainProcesses(2000);
      sweepStaleScratch(o.scratchRoot, now());
    },
  };
}
