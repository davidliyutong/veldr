// Review cache inspection/clearing, local model catalog management, and
// Hub-managed local AI runtime install/remove routes:
//   GET    /api/p/ai/cache
//   DELETE /api/p/ai/cache
//   GET    /api/p/ai/models
//   POST   /api/p/ai/models/:id/install
//   DELETE /api/p/ai/models/:id/install
//   DELETE /api/p/ai/models/:id
//   POST   /api/p/ai/runtime/install
//   DELETE /api/p/ai/runtime/install
//   DELETE /api/p/ai/runtime
import { Fail, forbidden } from '#kernel/fail.ts';
import { jsonBody } from '#kernel/http/app.ts';
import { cacheFilesQuerySchema, clearCacheSchema } from '../protocol.ts';
import type { CacheSummary } from '../store.ts';
import { noStoreJson, type AiRouteContext } from './context.ts';

export function registerAssetRoutes(rctx: AiRouteContext): void {
  const { ctx, deps } = rctx;

  ctx.api.get('/cache', async (c) => {
    const machine = c.req.query('machine');
    const repo = c.req.query('repo');
    const paths = c.req.queries('path') ?? [];
    const caller = ctx.caller(c);
    const visibleSummary = (s: CacheSummary): CacheSummary => {
      const scopes = s.scopes.filter((sc) => caller.machineLevel(sc.machine, 'git', 'git') !== undefined);
      let totalEntries = 0;
      let totalBytes = 0;
      for (const sc of scopes) {
        totalEntries += sc.entries;
        totalBytes += sc.bytes;
      }
      return { ...s, totalEntries, totalBytes, scopes };
    };
    if (machine === undefined && repo === undefined && paths.length === 0) {
      const summary = await deps.store.cacheSummary(deps.now());
      return noStoreJson(c, visibleSummary(summary));
    }
    // A repository's cached explanations per file (only the given paths).
    const q = cacheFilesQuerySchema.safeParse({ machine, repo, paths });
    if (!q.success) throw new Fail('bad_request', 400, 'machine and repo are required; path is repeated at most 64 times');
    // Explanations of a machine's files: only for whoever may read its repositories.
    if (!caller.machineLevel(q.data.machine, 'git', 'git')) throw forbidden();
    const [summary, listing] = await Promise.all([
      deps.store.cacheSummary(deps.now()),
      deps.store.cacheFiles(q.data.machine, q.data.repo, q.data.paths, deps.now()),
    ]);
    return noStoreJson(c, { ...visibleSummary(summary), files: listing.files, filesTruncated: listing.truncated });
  });

  ctx.api.delete('/cache', ctx.mutating('cache_clear'), jsonBody(clearCacheSchema), async (c) => {
    const req = c.req.valid('json');
    if (req.scope === 'machine' && !req.machine) throw new Fail('bad_request', 400, 'machine is required');
    if (req.scope === 'repo' && (!req.machine || !req.repo)) throw new Fail('bad_request', 400, 'machine and repo are required');
    if (req.scope === 'file' && (!req.machine || !req.repo || !req.path)) {
      throw new Fail('bad_request', 400, 'machine, repo and path are required');
    }
    if (req.scope === 'hunk' && (!req.machine || !req.repo || !req.path || !req.hunkDigest)) {
      throw new Fail('bad_request', 400, 'machine, repo, path and hunkDigest are required');
    }
    // Clearing a machine's review cache needs git access on that machine;
    // clearing every machine's cache needs hub-wide git access so a
    // machine-scoped caller cannot bypass per-machine checks via scope=all.
    const caller = ctx.caller(c);
    if (req.scope === 'all') {
      if (!caller.allMachinesLevel('git', 'git')) throw forbidden();
    } else if (!caller.machineLevel(req.machine!, 'git', 'git')) {
      throw forbidden();
    }
    deps.onCacheCleared?.(req);
    const removed = await deps.store.clearCache(req);
    ctx.broadcast({ type: 'cache_changed', scope: req.scope });
    c.var.audit.scope = req.scope;
    c.var.audit.removed = removed;
    return noStoreJson(c, { ok: true, removed });
  });

  ctx.api.get('/models', (c) => {
    return noStoreJson(c, { models: deps.models.list() });
  });

  ctx.api.post('/models/:id/install', ctx.mutating('model_install'), (c) => {
    const id = c.req.param('id') ?? '';
    const view = deps.models.startInstall(id);
    c.var.audit.model = id;
    return noStoreJson(c, view, 202);
  });

  ctx.api.delete('/models/:id/install', ctx.mutating('model_cancel'), (c) => {
    const id = c.req.param('id') ?? '';
    const cancelled = deps.models.cancelInstall(id);
    c.var.audit.model = id;
    return noStoreJson(c, { ok: true, cancelled });
  });

  ctx.api.delete('/models/:id', ctx.mutating('model_remove'), async (c) => {
    const id = c.req.param('id') ?? '';
    const removed = await deps.models.remove(id);
    c.var.audit.model = id;
    c.var.audit.removed = removed;
    return noStoreJson(c, { ok: true, removed });
  });

  ctx.api.post('/runtime/install', ctx.mutating('runtime_install'), (c) => {
    const status = deps.runtime.startInstall();
    c.var.audit.version = status.version;
    return noStoreJson(c, status, 202);
  });

  ctx.api.delete('/runtime/install', ctx.mutating('runtime_cancel'), (c) => {
    const res = deps.runtime.cancelInstall();
    c.var.audit.cancelled = res.cancelled;
    return noStoreJson(c, { ok: true, cancelled: res.cancelled });
  });

  ctx.api.delete('/runtime', ctx.mutating('runtime_remove'), async (c) => {
    const res = await deps.runtime.remove();
    c.var.audit.removed = res.removed;
    return noStoreJson(c, { ok: true, removed: res.removed });
  });
}
