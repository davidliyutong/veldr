// Machine-side execution facade for AI one-shot subscription runs. Encapsulates
// chat's internal process management, login-shell environment discovery, pinned
// Claude Agent SDK provisioning, and Claude/Codex/ACP one-shot entrypoints behind
// features/ai's SubscriptionExecutionRuntime port so neither features/ai nor
// hosts/bun imports chat's internal adapter modules.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { userHomeDir } from '#shared/host/hostdirs.ts';
import { lookPath } from '#shared/host/path.ts';
import { readRegular } from '#shared/host/regular.ts';
import type { Logger } from '#shared/lib/log.ts';
import { Fail } from '#kernel/fail.ts';
import type { SubscriptionExecutionRuntime } from '#features/ai/providers/subscription.ts';
import { CLAUDE_SDK, MAX_SDK_TARBALL, NPM_REGISTRY, integrityRefusal, tarballURL } from '../claudesdk.ts';
import { AcpWarmPool, listAcpModels, runAcpOneshot } from './acp/oneshot.ts';
import { AgentProcesses } from './agentproc.ts';
import { installedSdk, type SdkSource } from './claude/load.ts';
import { listClaudeModels, runClaudeOneshot } from './claude/oneshot.ts';
import { listCodexModels, runCodexOneshot } from './codex/oneshot.ts';
import { Environment, type Env } from './host/env.ts';
import { SdkStore } from './sdkstore.ts';

export type { Env, SdkSource };

const DEFAULT_ACP_WARM_IDLE_MS = 60_000;

export interface ChatOneshotRuntimeOptions {
  baseDir: string;
  logger: Logger;
  /** Override user home directory used for login-shell startup file stamps. */
  home?: string;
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
  /** Idle timeout in ms for the bounded per-kind warm ACP pool (default 60_000; <=0 disables pooling). */
  acpPoolIdleMs?: number;
}

function sha512Base64(b: Uint8Array): string {
  return createHash('sha512').update(b).digest('base64');
}

export function createChatOneshotRuntime(o: ChatOneshotRuntimeOptions): SubscriptionExecutionRuntime {
  const home = o.home ?? userHomeDir();
  const procs = new AgentProcesses();
  const hostEnv: Env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === 'string'));
  const envCache = new Environment({ logger: o.logger, procs, hostEnv, home, lookup: o.environ });
  const sdk = o.claudeSdk ?? installedSdk(o.baseDir);
  const sdkStore = new SdkStore({ base: o.baseDir, pin: CLAUDE_SDK, logger: o.logger });
  const acpPool = new AcpWarmPool({ idleTimeoutMs: o.acpPoolIdleMs ?? DEFAULT_ACP_WARM_IDLE_MS });
  const seedDirs = (o.seedDirs ?? []).filter((d) => Boolean(d && d.trim()));
  const offline = Boolean(o.offline);
  const registry = o.registry || NPM_REGISTRY;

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

  return {
    getUserEnv: (signal) => envCache.get(signal),

    async resolveBin(cmd: string, env: Record<string, string>): Promise<string | undefined> {
      return (await lookPath(cmd, env.PATH ?? '')) ?? undefined;
    },

    spawn: (argv, opts) => procs.spawn(argv, opts),

    async claudeSdkCanProvision(): Promise<boolean> {
      const sdkInstalled = o.claudeSdk ? true : await sdkStore.installed().catch(() => false);
      return sdkInstalled || !offline || hasSeededClaudeSdk();
    },

    claude: {
      async listModels(req) {
        await ensureClaudeSdk(req.userEnv, req.signal);
        return listClaudeModels({ ...req, procs, sdk });
      },
      async run(req) {
        await ensureClaudeSdk(req.userEnv, req.signal);
        return runClaudeOneshot({ ...req, procs, sdk });
      },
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
