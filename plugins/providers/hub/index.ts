import { declarations } from './declarations.ts';
import { besideSettings } from '../../../backend/plugin-api/store.ts';
import { defineHubPlugin, type ServiceRef } from '../../../backend/plugin-api/plugin.ts';
import { watchFiles } from '../../../backend/plugin-api/userfile.ts';
import { hubDBBeside } from '../../../backend/plugin-api/store.ts';
import { MemoryModelCache, WorkerModelCache, type ModelCache } from './modelcache.ts';
import { Registry } from './registry.ts';
import { routes } from './routes.ts';
import type { FetchLike } from '../shared/types.ts';

export interface ProvidersOptions {
  /** Tests: fetch for the API entries. */
  fetch?: FetchLike;
  /** Tests: the model cache (memory). */
  cache?: ModelCache;
  /** Fallback poll interval (ms) when fs.watch is unavailable. */
  pollMs?: number;
}

import { manifest } from '../manifest.gen.ts';
import { registry, purposes, agentModels, localModels, type Extension } from './contract.ts';

// Discovery is asynchronous. Keep the contributing activation until its
// source actually returns, including a cache refresh cancelled by its caller.
function extension(ref: ServiceRef<Extension>): Extension {
  const current = ref.current()!;
  if (!current.models) return current;
  return {
    ...current,
    models: (entry, options) =>
      ref.call((ext, signal) =>
        ext.models!(entry, {
          ...options,
          signal: AbortSignal.any([signal, options.signal]),
          cache: {
            get: options.cache.get,
            refresh: (read) =>
              options.cache.refresh(async () => {
                const rows = await ref.call(() => read());
                if (!rows) throw Error('model source withdrawn');
                return rows;
              }),
          },
        }),
      ),
  };
}

export const providersPlugin = (o: ProvidersOptions = {}) =>
  defineHubPlugin(manifest, declarations, (ctx) => {
    const file = ctx.settings.path;
    const providersFile = file ? besideSettings(file, 'ai-providers') : '';
    const credentialsFile = file ? besideSettings(file, 'ai-credentials') : '';
    const cache =
      o.cache ??
      (file ? new WorkerModelCache(hubDBBeside(file, 'settings'), ctx.logger, ctx.host.stateWorkerPool) : new MemoryModelCache());
    const declared = ctx.catalog(purposes);
    const reg = new Registry({
      providersFile,
      credentialsFile,
      cache,
      fetch: o.fetch,
      logger: ctx.logger,
      purposes: declared.current(),
    });
    ctx.dispose(() => reg.close());
    reg.attach(ctx.settings);
    declared.subscribe(() => reg.replacePurposes(declared.current()));
    routes(ctx, reg);
    ctx.provide(registry, reg);
    for (const [type, point] of [
      ['agent', agentModels],
      ['local', localModels],
    ] as const) {
      const models = ctx.contributions(point);
      models.subscribe(() => reg.replaceExtensions(type, models.current().map(extension)));
    }
    const paths = [providersFile, credentialsFile].filter(Boolean);
    if (paths.length)
      ctx.start((signal) =>
        watchFiles(
          signal,
          paths,
          () => {
            reg.reload();
          },
          o.pollMs !== undefined ? { fallbackPollMs: o.pollMs } : undefined,
        ),
      );
  });
