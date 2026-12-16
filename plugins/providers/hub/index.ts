// The AI provider registry as a feature (docs/features/44-ai-providers.md):
// always on (no switch), the one place every feature reaches models
// through. hosts/common/compose.ts builds it first and hands its registry
// to the features that use or serve entries (chat, ai).
import { besideSettings } from '../../../backend/kernel/config/paths.ts';
import { defineModule } from '../../../backend/kernel/config/settings/index.ts';
import { defineFeature, type FeatureDef } from '../../../backend/kernel/feature.ts';
import { ERROR_CODES } from '../protocol.ts';
import { watchFiles } from '../../../backend/shared/host/userfile.ts';
import { hubDBBeside } from '../../../backend/shared/store/index.ts';
import { MemoryModelCache, WorkerModelCache, type ModelCache } from './modelcache.ts';
import { PURPOSES_SECTION } from '../shared/purpose.ts';
import { Registry } from './registry.ts';
import { routes } from './routes.ts';
import type { FetchLike, PurposeDecl } from '../shared/types.ts';

export interface ProvidersOptions {
  /** Every feature's purposes (their settings are in the features' modules). */
  purposes: readonly PurposeDecl[];
  /** Tests: fetch for the API entries. */
  fetch?: FetchLike;
  /** Tests: the model cache (memory). */
  cache?: ModelCache;
  /** Fallback poll interval (ms) when fs.watch is unavailable. */
  pollMs?: number;
}

export interface ProvidersFeature extends FeatureDef {
  /** The registry, once setup ran (compose passes it to chat and ai). */
  readonly registry: () => Registry;
}

export function providersFeature(o: ProvidersOptions): ProvidersFeature {
  let registry: Registry | undefined;
  const settings = defineModule({ sections: [PURPOSES_SECTION], settings: {} });
  return {
    ...defineFeature({
      id: 'providers',
      operation: 'ai',
      toggle: false,
      settings,
      errorCodes: ERROR_CODES,
      setup(ctx) {
        const file = ctx.settings.path;
        const providersFile = file ? besideSettings(file, 'ai-providers') : '';
        const credentialsFile = file ? besideSettings(file, 'ai-credentials') : '';
        const cache = o.cache ?? (file ? new WorkerModelCache(hubDBBeside(file, 'settings'), ctx.logger) : new MemoryModelCache());
        registry = new Registry({
          providersFile,
          credentialsFile,
          cache,
          fetch: o.fetch,
          logger: ctx.logger,
          purposes: o.purposes,
        });
        registry.attach(ctx.settings);
        routes(ctx, registry);
        const reg = registry;
        ctx.service('files', async (signal) => {
          const paths = [providersFile, credentialsFile].filter(Boolean);
          try {
            await watchFiles(
              signal,
              paths,
              () => {
                reg.reload();
              },
              o.pollMs !== undefined ? { fallbackPollMs: o.pollMs } : undefined,
            );
          } finally {
            await reg.close();
          }
        });
      },
    }),
    registry: () => {
      if (!registry) throw new Error('providers: the registry is used before the hub set it up');
      return registry;
    },
  };
}
