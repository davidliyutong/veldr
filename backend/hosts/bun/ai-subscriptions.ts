// Hub-host composition shim wiring features/ai's subscription policy engine
// with features/chat's machine-side oneshot runtime (macOS/Linux; undefined on Windows).
import { join } from 'node:path';
import { DATA_DIR_NAME, dataDir } from '#shared/lib/brand.ts';
import { runDir, userHomeDir } from '#shared/host/hostdirs.ts';
import type { SubscriptionRunner } from '../../../plugins/ai/shared/providers/subscription.ts';
import { createSubscriptionRunner, type SubscriptionRunnerOptions } from '../../../plugins/ai/hub/providers/subscription-runner.ts';
import { createChatOneshotRuntime, type ChatOneshotRuntimeOptions } from '../../../plugins/chat/machine/oneshot-runtime.ts';

export interface BunSubscriptionOptions
  extends Omit<SubscriptionRunnerOptions, 'scratchRoot' | 'runtime'>, Omit<ChatOneshotRuntimeOptions, 'baseDir' | 'home'> {
  nodeInstance: string;
  /** Override base data directory (tests). */
  baseDir?: string;
  /** Override ephemeral scratch root directory (tests). */
  scratchRoot?: string;
}

export function createBunSubscriptionRunner(o: BunSubscriptionOptions): SubscriptionRunner | undefined {
  if (process.platform === 'win32') return undefined;

  const home = userHomeDir();
  const baseDir = o.baseDir ?? join(home, dataDir(o.nodeInstance) || DATA_DIR_NAME);
  const scratchRoot = o.scratchRoot ?? join(runDir(baseDir), 'ai-oneshot');

  const runtime = createChatOneshotRuntime({
    baseDir,
    home,
    logger: o.logger,
    environ: o.environ,
    claudeSdk: o.claudeSdk,
    resolveClaudeSdk: o.resolveClaudeSdk,
    seedDirs: o.seedDirs,
    extraSeedDirs: o.extraSeedDirs,
    offline: o.offline,
    registry: o.registry,
    acpPoolIdleMs: o.acpPoolIdleMs,
  });

  return createSubscriptionRunner({
    scratchRoot,
    runtime,
    gate: o.gate,
    allowOptIn: o.allowOptIn,
    resolveBin: o.resolveBin,
    probeVersion: o.probeVersion,
    versionProbeTimeoutMs: o.versionProbeTimeoutMs,
    closeGraceMs: o.closeGraceMs,
    now: o.now,
  });
}
