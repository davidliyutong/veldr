// The AI provider registry as a feature (docs/features/44-ai-providers.md):
// always on (no switch), the one place every feature reaches models
// through. hosts/common/compose.ts builds it first and hands its registry
// to the features that use or serve entries (chat, ai).
import { besideSettings } from '#kernel/config/paths.ts';
import { defineModule } from '#kernel/config/settings/index.ts';
import { defineFeature, type FeatureDef } from '#kernel/feature.ts';
import { hubDBBeside } from '#shared/store/index.ts';
import { MemoryModelCache, WorkerModelCache, type ModelCache } from './modelcache.ts';
import { PURPOSES_SECTION } from './purpose.ts';
import { Registry } from './registry.ts';
import { routes } from './routes.ts';
import type { FetchLike, PurposeDecl } from './types.ts';

export interface ProvidersOptions {
  /** Every feature's purposes (their settings are in the features' modules). */
  purposes: readonly PurposeDecl[];
  /** Tests: fetch for the API entries. */
  fetch?: FetchLike;
  /** Tests: the model cache (memory). */
  cache?: ModelCache;
  /** How often the files are checked for hand edits. */
  pollMs?: number;
}

export interface ProvidersFeature extends FeatureDef {
  /** The registry, once setup ran (compose passes it to chat and ai). */
  readonly registry: () => Registry;
}

/** Waits ms milliseconds or resolves early when signal aborts, always removing
 * its abort listener when the timer finishes normally so long-running poll
 * loops never accumulate listeners on signal. */
export function waitPollTick(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function providersFeature(o: ProvidersOptions): ProvidersFeature {
  let registry: Registry | undefined;
  const settings = defineModule({ sections: [PURPOSES_SECTION], settings: {} });
  return {
    ...defineFeature({
      id: 'providers',
      toggle: false,
      settings,
      setup(ctx) {
        const file = ctx.settings.path;
        const cache = o.cache ?? (file ? new WorkerModelCache(hubDBBeside(file, 'settings'), ctx.logger) : new MemoryModelCache());
        registry = new Registry({
          providersFile: file ? besideSettings(file, 'ai-providers') : '',
          credentialsFile: file ? besideSettings(file, 'ai-credentials') : '',
          cache,
          fetch: o.fetch,
          logger: ctx.logger,
          purposes: o.purposes,
        });
        registry.attach(ctx.settings);
        routes(ctx, registry);
        const reg = registry;
        ctx.service('files', async (signal) => {
          const every = o.pollMs ?? 2000;
          while (!signal.aborted) {
            await waitPollTick(every, signal);
            if (!signal.aborted) reg.reload();
          }
          await reg.close();
        });
      },
    }),
    registry: () => {
      if (!registry) throw new Error('providers: the registry is used before the hub set it up');
      return registry;
    },
  };
}
