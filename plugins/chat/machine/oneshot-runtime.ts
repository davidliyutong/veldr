// Machine-side execution facade for AI one-shot subscription runs. Encapsulates
// chat's internal process management, login-shell environment discovery, pinned
// Claude Agent SDK provisioning, and Claude/Codex/Pi/ACP one-shot entrypoints behind
// features/ai's SubscriptionExecutionRuntime port so neither features/ai nor
// hosts/bun imports chat's internal adapter modules.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { userHomeDir } from '../../../backend/shared/host/hostdirs.ts';
import { lookPath } from '../../../backend/shared/host/path.ts';
import { readRegular } from '../../../backend/shared/host/regular.ts';
import type { Logger } from '../../../backend/shared/lib/log.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import type { ClaudeSdkPin, SubscriptionExecutionRuntime } from '../../../backend/shared/contracts/oneshot.ts';
import { CLAUDE_SDK, MAX_SDK_TARBALL, NPM_REGISTRY, integrityRefusal, tarballURL, type NpmTarball } from '../shared/claudesdk.ts';
import { AcpWarmPool, listAcpModels, runAcpOneshot } from './acp/oneshot.ts';
import { AgentProcesses } from './agentproc.ts';
import type { SdkSource } from './claude/load.ts';
import { listClaudeModels, runClaudeOneshot } from './claude/oneshot.ts';
import { listPiModels, runPiOneshot } from './pi/oneshot.ts';
import { listCodexModels, runCodexOneshot } from './codex/oneshot.ts';
import { Environment, type Env } from './host/env.ts';
import { sdkPinKey, SdkStore } from './sdkstore.ts';

export type { Env, SdkSource };

const DEFAULT_ACP_WARM_IDLE_MS = 60_000;

export interface ChatOneshotRuntimeOptions {
  baseDir: string;
  installedSdk: (base: string, pin: NpmTarball) => SdkSource;
  logger: Logger;
  /** Override user home directory used for login-shell startup file stamps. */
  home?: string;
  /** Override login-shell environment discovery (tests). */
  environ?: (signal: AbortSignal) => Promise<Env>;
  /** Override Claude SDK source (tests). */
  claudeSdk?: SdkSource;
  /** Dynamic Claude Agent SDK pin resolver (e.g. depsFeature.effectiveClaudeSdk). */
  resolveClaudeSdk?: () => NpmTarball;
  /** Operator seed directories for offline/air-gapped Claude Agent SDK tarball provisioning. */
  seedDirs?: readonly string[];
  /** Additional dynamic seed directories (e.g. deps ArtifactStore claude-agent-sdk cache). */
  extraSeedDirs?: () => readonly string[];
  /** Disable outbound network fetches for Claude Agent SDK provisioning (--offline). */
  offline?: boolean;
  /** Custom npm registry URL (--npm-registry). */
  registry?: string;
  /** Idle timeout in ms for the bounded per-kind warm ACP pool (default 60_000; <=0 disables pooling). */
  acpPoolIdleMs?: number;
}

function sha512Base64(b: Uint8Array): string {
  return createHash('sha512').update(b).digest('base64');
}

function pinCacheKey(pin: NpmTarball): string {
  return sdkPinKey(pin);
}

export function createChatOneshotRuntime(o: ChatOneshotRuntimeOptions): SubscriptionExecutionRuntime {
  const home = o.home ?? userHomeDir();
  const procs = new AgentProcesses();
  const hostEnv: Env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const envCache = new Environment({ logger: o.logger, procs, hostEnv, home, lookup: o.environ });
  let resolvePin: () => NpmTarball = o.resolveClaudeSdk ?? (() => CLAUDE_SDK);
  let extraSeedDirsFn: (() => readonly string[]) | undefined = o.extraSeedDirs;
  const storesByPin = new Map<string, SdkStore>();
  const loadersByPin = new Map<string, SdkSource>();
  const acpPool = new AcpWarmPool({ idleTimeoutMs: o.acpPoolIdleMs ?? DEFAULT_ACP_WARM_IDLE_MS });
  const seedDirs = (o.seedDirs ?? []).filter((d) => Boolean(d && d.trim()));
  const offline = Boolean(o.offline);
  const registry = o.registry || NPM_REGISTRY;

  function currentPin(): NpmTarball {
    return resolvePin();
  }

  function allSeedDirs(): string[] {
    const extra = extraSeedDirsFn?.().filter((d) => Boolean(d && d.trim())) ?? [];
    return extra.length > 0 ? [...seedDirs, ...extra] : [...seedDirs];
  }

  function storeFor(pin: NpmTarball): SdkStore {
    const key = pinCacheKey(pin);
    let s = storesByPin.get(key);
    if (!s) {
      s = new SdkStore({ base: o.baseDir, pin, logger: o.logger });
      storesByPin.set(key, s);
    }
    return s;
  }

  function sdkSourceFor(pin: NpmTarball): SdkSource {
    if (o.claudeSdk) return o.claudeSdk;
    const key = pinCacheKey(pin);
    let src = loadersByPin.get(key);
    if (!src) {
      src = o.installedSdk(o.baseDir, pin);
      loadersByPin.set(key, src);
    }
    return src;
  }

  function hasSeededClaudeSdk(pin: NpmTarball): boolean {
    return allSeedDirs().some((dir) => existsSync(join(dir, pin.file)));
  }

  async function ensureClaudeSdk(pin: NpmTarball, userEnv: Env, signal: AbortSignal): Promise<void> {
    if (o.claudeSdk) return;
    const sdkStore = storeFor(pin);
    if (await sdkStore.installed()) return;

    // 1. Check operator --seed-dir and deps ArtifactStore tarballs first (verified against pinned SHA-512 & entrySha256).
    for (const dir of allSeedDirs()) {
      signal.throwIfAborted();
      const tarballPath = join(dir, pin.file);
      let buf: Buffer | null = null;
      try {
        buf = await readRegular(tarballPath, MAX_SDK_TARBALL);
      } catch {
        continue;
      }
      if (!buf) continue;
      if (integrityRefusal(pin, sha512Base64(buf))) continue;
      try {
        await sdkStore.receive(
          (async function* () {
            yield buf;
          })(),
        );
      } catch (e) {
        throw new Fail('sdk_missing', 503, 'claude SDK provisioning failed', { detail: (e as Error).message });
      }
      if (await sdkStore.installed()) return;
    }

    if (offline) {
      throw new Fail('sdk_missing', 503, 'Claude Agent SDK is not installed and hub is offline');
    }

    // 2. Fetch pinned tarball locally into <base>/claude-agent-sdk/<version>/ (SHA-512 + entrySha256 checked).
    try {
      const url = tarballURL(pin, registry);
      await sdkStore.fetch(url, { env: userEnv, signal });
    } catch (e) {
      throw new Fail('sdk_missing', 503, 'claude SDK provisioning failed', { detail: (e as Error).message });
    }
    if (!(await sdkStore.installed())) {
      throw new Fail('sdk_missing', 503, 'Claude Agent SDK could not be verified after installation');
    }
  }

  return {
    getUserEnv: (signal) => envCache.get(signal),

    async resolveBin(cmd: string, env: Record<string, string>): Promise<string | undefined> {
      return (await lookPath(cmd, env.PATH ?? '')) ?? undefined;
    },

    spawn: (argv, opts) => procs.spawn(argv, opts),

    setClaudeSdkPin(resolve: () => ClaudeSdkPin, extraSeedDirs?: () => readonly string[]) {
      resolvePin = resolve;
      extraSeedDirsFn = extraSeedDirs;
    },

    async claudeSdkCanProvision(): Promise<boolean> {
      const pin = currentPin();
      const sdkInstalled = o.claudeSdk
        ? true
        : await storeFor(pin)
            .installed()
            .catch(() => false);
      return sdkInstalled || !offline || hasSeededClaudeSdk(pin);
    },

    claude: {
      async listModels(req) {
        const pin = currentPin();
        await ensureClaudeSdk(pin, req.userEnv, req.signal);
        return listClaudeModels({ ...req, procs, sdk: sdkSourceFor(pin) });
      },
      async run(req) {
        const pin = currentPin();
        await ensureClaudeSdk(pin, req.userEnv, req.signal);
        return runClaudeOneshot({ ...req, procs, sdk: sdkSourceFor(pin) });
      },
    },

    pi: {
      listModels: (req) => listPiModels({ ...req, procs }),
      run: (req) => runPiOneshot({ ...req, procs }),
    },
    codex: {
      listModels: (req) => listCodexModels({ ...req, procs, logger: o.logger }),
      run: (req) => runCodexOneshot({ ...req, procs, logger: o.logger }),
    },

    acp: {
      listModels: (req) => listAcpModels({ ...req, procs, pool: acpPool, logger: o.logger }),
      run: (req) => runAcpOneshot({ ...req, procs, pool: acpPool, logger: o.logger }),
      evictWarm: (kind) => acpPool.evict(kind),
      closeWarm: () => acpPool.close(),
    },

    async drainProcesses(termWaitMs = 2000): Promise<void> {
      if (procs.size > 0) {
        procs.signal('SIGTERM');
        const deadline = Date.now() + termWaitMs;
        while (procs.size > 0 && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
        }
        if (procs.size > 0) procs.signal('SIGKILL');
      }
    },
  };
}
