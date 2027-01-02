import { prepareHolder } from '#machine/holder.ts';
import { join } from 'node:path';
import { DATA_DIR_NAME, dataDir } from '#shared/lib/brand.ts';
import { hostDir, runDir, userHomeDir } from '#shared/host/hostdirs.ts';
import { hasPreloadedNativeAddon, preloadNativeAddon } from '#shared/native/index.ts';
import { installedSdk } from '../machine/sdk.ts';
import { createChatOneshotRuntime, type ChatOneshotRuntimeOptions } from '../../../plugins/chat/machine/oneshot-runtime.ts';

export interface BunSubscriptionOptions extends Omit<ChatOneshotRuntimeOptions, 'baseDir' | 'home' | 'installedSdk'> {
  nodeInstance: string;
  /** Override base data directory (tests). */
  baseDir?: string;
  /** Override ephemeral scratch root directory (tests). */
  scratchRoot?: string;
}

export function oneShotHost(o: BunSubscriptionOptions) {
  if (process.platform === 'win32') return undefined;

  const home = userHomeDir();
  const baseDir = o.baseDir ?? join(home, dataDir(o.nodeInstance) || DATA_DIR_NAME);
  const scratchRoot = o.scratchRoot ?? join(runDir(baseDir), 'ai-oneshot');

  return {
    scratchRoot,
    async create() {
      // GroupLedger checks process identity before it can own a Pipe group.
      if (!hasPreloadedNativeAddon() && !(await preloadNativeAddon({ hostDir: hostDir(baseDir) })))
        throw new Error('process identity unavailable');
      return createChatOneshotRuntime({
        installedSdk,
        holder: async () => (await prepareHolder(hostDir(baseDir))).path,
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
    },
  };
}
