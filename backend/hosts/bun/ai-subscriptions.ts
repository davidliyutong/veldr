// Hub-host one-shot subscription runner for macOS and Linux (Bun-only host
// capability injected into compose.ts just like bunPty; undefined on Windows).
// Directly reuses chat-host's Environment (login shell PATH discovery),
// AgentProcesses (process-group lifecycle + graceful stop), SdkStore/installedSdk,
// and per-adapter one-shot entrypoints — completely bypassing chat-<host>.db,
// normal Chat sessions, project cwd/env, and Vault injection.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DATA_DIR_NAME, SLUG, dataDir } from '#shared/lib/brand.ts';
import type { Logger } from '#shared/lib/log.ts';
import { runDir, userHomeDir } from '#shared/host/hostdirs.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { chatSpec } from '#shared/agents/kinds.ts';
import { Fail } from '#kernel/fail.ts';
import {
  SUBSCRIPTION_KINDS,
  type SubscriptionKind,
  type SubscriptionRunner,
  type SubscriptionStatus,
} from '#features/ai/providers/subscription.ts';
import type { GenerateRequest, GenerateResult } from '#features/ai/providers/types.ts';
import type { ModelInfo } from '#features/providers/types.ts';
import { AgentProcesses } from '#features/chat/machine/agentproc.ts';
import { Environment, lookPath, type Env } from '#features/chat/machine/host/env.ts';
import { installedSdk, type SdkSource } from '#features/chat/machine/claude/load.ts';
import { listClaudeModels, runClaudeOneshot } from '#features/chat/machine/claude/oneshot.ts';
import { listCodexModels, runCodexOneshot } from '#features/chat/machine/codex/oneshot.ts';
import { runAcpOneshot } from '#features/chat/machine/acp/oneshot.ts';
import { SdkStore } from '#features/chat/machine/sdkstore.ts';
import { CLAUDE_SDK, MAX_SDK_TARBALL, NPM_REGISTRY, integrityRefusal, tarballURL } from '#features/chat/claudesdk.ts';
import { readRegular } from '#features/chat/sdkprovision.ts';

/** Hard isolation acceptance gate per subscription kind.
 * A kind may ONLY be marked verified: true once automated verification against
 * its supported CLI version proves ALL 6 invariants under existing login:
 *   1. Tools disabled / refused
 *   2. MCP servers disabled (ignores user & project MCP configs)
 *   3. Hooks disabled (ignores user & project hooks)
 *   4. Project config / instructions ignored
 *   5. Zero local conversation content persisted on normal, cancelled, or crashed exit
 *   6. No Vault or project environment injection */
export const DEFAULT_SUBSCRIPTION_GATE: Readonly<Record<SubscriptionKind, { verified: boolean; minVersion?: string }>> = {
  // All isolation flags used by runClaudeOneshot (persistSession: false,
  // tools: [], settingSources: [], strictMcpConfig: true, disableAllHooks,
  // permissionMode: 'dontAsk') are supported since Claude Code 2.1.0;
  // verbatimPrompts is gracefully ignored on pre-2.1.248 CLIs.
  claude: { verified: true, minVersion: '2.1.0' },
  codex: { verified: true, minVersion: '0.172.0' },
  agy: { verified: false },
  kimi: { verified: false },
  grok: { verified: false },
};

const VERSION_CACHE_MS = 5 * 60_000;
const VERSION_PROBE_TIMEOUT_MS = 8_000;
const STALE_SCRATCH_MS = 60 * 60_000;
const MAX_VERSION_OUTPUT = 4096;

export interface BunSubscriptionOptions {
  nodeInstance: string;
  logger: Logger;
  /** Override base data directory (tests). */
  baseDir?: string;
  /** Override ephemeral scratch root directory (tests). */
  scratchRoot?: string;
  /** Override login-shell environment discovery (tests). */
  environ?: (signal: AbortSignal) => Promise<Env>;
  /** Override Claude SDK source (tests). */
  claudeSdk?: SdkSource;
  /** Operator seed directories for offline/air-gapped Claude Agent SDK tarball provisioning. */
  seedDirs?: readonly string[];
  /** Disable outbound network fetches for Claude Agent SDK provisioning (--offline). */
  offline?: boolean;
  /** Custom npm registry URL (--npm-registry). */
  registry?: string;
  /** Override acceptance gate (tests / verification harness). */
  gate?: Readonly<Record<SubscriptionKind, { verified: boolean; minVersion?: string }>>;
  /** Override CLI binary resolution (tests). */
  resolveBin?: (cmd: string, env: Env) => Promise<string | undefined>;
  /** Override CLI version discovery (tests). */
  probeVersion?: (kind: SubscriptionKind, bin: string, env: Env, signal: AbortSignal) => Promise<string | undefined>;
  /** Override independent `--version` probe timeout in ms (tests). */
  versionProbeTimeoutMs?: number;
  /** Override graceful close wait in ms before SIGTERM escalation (tests). */
  closeGraceMs?: number;
}

/** Structured short technical detail for `version_unsupported` failures (no prose). */
export function versionDetail(detected: string | undefined, required: string): string {
  return `detected=${detected ?? 'unknown'} required>=${required}`;
}

/** Extracts the first semver triplet (X.Y.Z) from CLI --version output. */
export function parseCliVersion(raw: string): string | undefined {
  const m = /\b(\d+\.\d+\.\d+)\b/.exec(raw);
  return m?.[1];
}

/** Compares two X.Y.Z version strings (-1, 0, 1). */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => Number(n));
  const pb = b.split('.').map((n) => Number(n));
  for (let i = 0; i < 3; i++) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da < db ? -1 : 1;
  }
  return 0;
}

function sha512Base64(b: Uint8Array): string {
  return createHash('sha512').update(b).digest('base64');
}

function sweepStaleScratch(root: string, now = Date.now()): void {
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

export function createBunSubscriptionRunner(o: BunSubscriptionOptions): SubscriptionRunner | undefined {
  if (process.platform === 'win32') return undefined;

  const home = userHomeDir();
  const baseDir = o.baseDir ?? join(home, dataDir(o.nodeInstance) || DATA_DIR_NAME);
  const scratchRoot = o.scratchRoot ?? join(runDir(baseDir), 'ai-oneshot');
  sweepStaleScratch(scratchRoot);

  const procs = new AgentProcesses();
  const hostEnv: Env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const envCache = new Environment({ logger: o.logger, procs, hostEnv, home, lookup: o.environ });
  const sdk = o.claudeSdk ?? installedSdk(baseDir);
  const sdkStore = new SdkStore({ base: baseDir, pin: CLAUDE_SDK, logger: o.logger });
  const gate = o.gate ?? DEFAULT_SUBSCRIPTION_GATE;
  const resolveBin = o.resolveBin ?? (async (cmd: string, env: Env) => (await lookPath(cmd, env)) ?? undefined);
  const seedDirs = (o.seedDirs ?? []).filter((d) => Boolean(d && d.trim()));
  const offline = Boolean(o.offline);
  const registry = o.registry || NPM_REGISTRY;
  const closeGraceMs = o.closeGraceMs ?? 7500;
  const versionProbeTimeoutMs = o.versionProbeTimeoutMs ?? VERSION_PROBE_TIMEOUT_MS;
  const client = { name: SLUG, version: VERSION };

  // Positive-only cache: never store undefined so transient probe timeouts,
  // aborts, or non-zero exits cannot poison subsequent checks.
  const versionCache = new Map<string, { version: string; at: number }>();
  const activeRuns = new Set<Promise<unknown>>();

  async function detectVersion(kind: SubscriptionKind, bin: string, env: Env, signal: AbortSignal): Promise<string | undefined> {
    if (o.probeVersion) return o.probeVersion(kind, bin, env, signal);
    const cached = versionCache.get(bin);
    if (cached && Date.now() - cached.at < VERSION_CACHE_MS) return cached.version;
    if (signal.aborted) return undefined;
    const probeEnv: Env = {
      ...env,
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
    let p;
    try {
      p = await procs.spawn([bin, '--version'], { cwd: scratchRoot, env: probeEnv });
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
    const version = parseCliVersion(stdout) ?? parseCliVersion(p.stderr());
    if (version) versionCache.set(bin, { version, at: Date.now() });
    return version;
  }

  function hasSeededClaudeSdk(): boolean {
    return seedDirs.some((dir) => existsSync(join(dir, CLAUDE_SDK.file)));
  }

  async function ensureClaudeSdk(userEnv: Env, signal: AbortSignal): Promise<void> {
    if (o.claudeSdk) return;
    if (await sdkStore.installed()) return;

    // 1. Check operator --seed-dir tarballs first (verified against pinned SHA-512 & entrySha256).
    for (const dir of seedDirs) {
      signal.throwIfAborted();
      const tarballPath = join(dir, CLAUDE_SDK.file);
      let buf: Buffer | null = null;
      try {
        buf = await readRegular(tarballPath, MAX_SDK_TARBALL);
      } catch {
        continue;
      }
      if (!buf) continue;
      if (integrityRefusal(CLAUDE_SDK, sha512Base64(buf))) continue;
      await sdkStore.receive(
        (async function* () {
          yield buf;
        })(),
      );
      if (await sdkStore.installed()) return;
    }

    if (offline) {
      throw new Fail('sdk_missing', 503, 'Claude Agent SDK is not installed and hub is offline');
    }

    // 2. Fetch pinned tarball locally into <base>/claude-agent-sdk/<version>/ (SHA-512 + entrySha256 checked).
    try {
      const url = tarballURL(CLAUDE_SDK, registry);
      await sdkStore.fetch(url, { env: userEnv, signal });
    } catch (e) {
      throw new Fail('sdk_missing', 503, 'claude SDK provisioning failed', { detail: (e as Error).message });
    }
    if (!(await sdkStore.installed())) {
      throw new Fail('sdk_missing', 503, 'Claude Agent SDK could not be verified after installation');
    }
  }

  async function resolveArgv(
    kind: SubscriptionKind,
    env: Env,
  ): Promise<{ argv: string[]; spec: NonNullable<ReturnType<typeof chatSpec>> }> {
    const spec = chatSpec(kind);
    if (!spec || spec.argv.length === 0) throw new Fail('provider_unavailable', 503, `unknown subscription kind: ${kind}`);
    const bin = await resolveBin(spec.argv[0]!, env);
    if (!bin) throw new Fail('provider_unavailable', 503, `${kind} CLI not found in PATH`);
    return { argv: [bin, ...spec.argv.slice(1)], spec };
  }

  function meetsVersionGate(g: { verified: boolean; minVersion?: string }, version: string | undefined): boolean {
    if (!g.verified) return false;
    if (!g.minVersion) return true;
    return Boolean(version && compareVersions(version, g.minVersion) >= 0);
  }

  /** The user's environment and kind's command line, once kind passed the
   * isolation acceptance and its CLI is recent enough. */
  async function prepare(kind: SubscriptionKind, signal: AbortSignal) {
    const g = gate[kind];
    if (!g.verified) {
      throw new Fail('isolation_unverified', 503, `${kind} subscription has not passed isolation verification`);
    }
    const userEnv = await envCache.get(signal);
    const { argv, spec } = await resolveArgv(kind, userEnv);
    if (g.minVersion) {
      const version = await detectVersion(kind, argv[0]!, userEnv, signal);
      if (!meetsVersionGate(g, version)) {
        throw new Fail('version_unsupported', 503, `${kind} CLI version ${version ?? 'unknown'} is older than ${g.minVersion}`, {
          detail: versionDetail(version, g.minVersion),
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
    verified: (kind: string) => (SUBSCRIPTION_KINDS as readonly string[]).includes(kind) && gate[kind as SubscriptionKind].verified,
    async probe(signal: AbortSignal): Promise<SubscriptionStatus[]> {
      let userEnv: Env = {};
      try {
        userEnv = await envCache.get(signal);
      } catch {
        userEnv = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
      }
      const sdkInstalled = o.claudeSdk ? true : await sdkStore.installed().catch(() => false);
      const sdkCanProvision = sdkInstalled || !offline || hasSeededClaudeSdk();

      return Promise.all(
        SUBSCRIPTION_KINDS.map(async (kind): Promise<SubscriptionStatus> => {
          const g = gate[kind];
          if (!g.verified) {
            return {
              kind,
              supportedPlatform: true,
              verified: false,
              available: false,
              reason: 'isolation_unverified',
            };
          }
          const spec = chatSpec(kind);
          const bin = spec?.argv[0] ? await resolveBin(spec.argv[0], userEnv).catch(() => undefined) : undefined;
          if (!bin) {
            return {
              kind,
              supportedPlatform: true,
              verified: true,
              available: false,
              reason: 'cli_missing',
            };
          }
          const version = await detectVersion(kind, bin, userEnv, signal).catch(() => undefined);
          if (!meetsVersionGate(g, version)) {
            return {
              kind,
              supportedPlatform: true,
              verified: false,
              available: false,
              reason: 'version_unsupported',
              ...(version ? { version } : {}),
              ...(g.minVersion ? { minVersion: g.minVersion, detail: versionDetail(version, g.minVersion) } : {}),
            };
          }
          if (kind === 'claude' && !sdkCanProvision) {
            return {
              kind,
              supportedPlatform: true,
              verified: true,
              available: false,
              reason: 'sdk_missing',
              ...(version ? { version } : {}),
            };
          }
          return {
            kind,
            supportedPlatform: true,
            verified: true,
            available: true,
            ...(version ? { version } : {}),
          };
        }),
      );
    },

    async listModels(kind: string, signal: AbortSignal): Promise<ModelInfo[]> {
      if (!(SUBSCRIPTION_KINDS as readonly string[]).includes(kind)) {
        throw new Fail('provider_unavailable', 503, `unknown subscription kind: ${kind}`);
      }
      const k = kind as SubscriptionKind;
      return tracked(
        (async (): Promise<ModelInfo[]> => {
          const { userEnv, argv, spec } = await prepare(k, signal);
          if (k === 'claude') {
            await ensureClaudeSdk(userEnv, signal);
            return listClaudeModels({ argv, spec, userEnv, procs, sdk, scratchRoot, signal });
          }
          if (k === 'codex') return listCodexModels({ argv, spec, userEnv, procs, client, scratchRoot, logger: o.logger, signal });
          throw new Fail('isolation_unverified', 503, `${k} cannot list its models in isolation`);
        })(),
      );
    },

    async run(req: GenerateRequest & { kind: SubscriptionKind }): Promise<GenerateResult> {
      return tracked(
        (async (): Promise<GenerateResult> => {
          const { userEnv, argv, spec } = await prepare(req.kind, req.signal);

          if (req.kind === 'claude') {
            await ensureClaudeSdk(userEnv, req.signal);
            return runClaudeOneshot({
              argv,
              spec,
              userEnv,
              procs,
              sdk,
              system: req.system,
              user: req.user,
              model: req.model || undefined,
              jsonSchema: req.jsonSchema?.schema,
              scratchRoot,
              signal: req.signal,
            });
          }

          if (req.kind === 'codex') {
            return runCodexOneshot({
              argv,
              spec,
              userEnv,
              procs,
              client,
              system: req.system,
              user: req.user,
              model: req.model || undefined,
              jsonSchema: req.jsonSchema?.schema,
              scratchRoot,
              logger: o.logger,
              signal: req.signal,
            });
          }

          return runAcpOneshot({
            kind: req.kind,
            argv,
            spec,
            userEnv,
            procs,
            client,
            system: req.system,
            user: req.user,
            model: req.model || undefined,
            scratchRoot,
            logger: o.logger,
            signal: req.signal,
          });
        })(),
      );
    },

    async close(): Promise<void> {
      // Allow in-flight oneshot finally blocks to finish their graceful
      // stdin-EOF -> grace -> SIGTERM -> SIGKILL teardown before escalating.
      if (activeRuns.size > 0) {
        await Promise.race([
          Promise.allSettled([...activeRuns]),
          new Promise<void>((r) => {
            const t = setTimeout(r, closeGraceMs);
            t.unref?.();
          }),
        ]);
      }
      if (procs.size > 0) {
        procs.signal('SIGTERM');
        const deadline = Date.now() + 2000;
        while (procs.size > 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (procs.size > 0) procs.signal('SIGKILL');
      }
      sweepStaleScratch(scratchRoot);
    },
  };
}
