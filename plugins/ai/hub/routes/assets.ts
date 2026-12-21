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
import { Fail } from '../../../../backend/plugin-api/errors.ts';
import { jsonBody } from '../../../../backend/plugin-api/http.ts';
import { cacheFilesQuerySchema, clearCacheSchema } from '../../protocol.ts';
import { noStoreJson, type AiRouteContext } from './context.ts';

export function registerAssetRoutes(rctx: AiRouteContext): void {
  const { ctx, deps } = rctx;

  ctx.http.api.get('/cache', async (c) => {
    const machine = c.req.query('machine');
    const repo = c.req.query('repo');
    const paths = c.req.queries('path') ?? [];
    if (machine === undefined && repo === undefined && paths.length === 0) {
      return noStoreJson(c, await deps.store.cacheSummary(deps.now()));
    }
    // A repository's cached explanations per file (only the given paths).
    const q = cacheFilesQuerySchema.safeParse({ machine, repo, paths });
    if (!q.success) throw new Fail('bad_request', 400, 'machine and repo are required; path is repeated at most 64 times');
    const [summary, listing] = await Promise.all([
      deps.store.cacheSummary(deps.now()),
      deps.store.cacheFiles(q.data.machine, q.data.repo, q.data.paths, deps.now()),
    ]);
    return noStoreJson(c, { ...summary, files: listing.files, filesTruncated: listing.truncated });
  });

  ctx.http.api.delete(
    '/cache',
    jsonBody(clearCacheSchema, {
      capture: () => {
        const write = ctx.machines.captureWrites();
        return (req, next) => (req.machine ? write([req.machine], next) : next());
      },
    }),
    async (c) => {
      const req = c.req.valid('json');
      if (req.scope === 'machine' && !req.machine) throw new Fail('bad_request', 400, 'machine is required');
      if (req.scope === 'repo' && (!req.machine || !req.repo)) throw new Fail('bad_request', 400, 'machine and repo are required');
      if (req.scope === 'file' && (!req.machine || !req.repo || !req.path)) {
        throw new Fail('bad_request', 400, 'machine, repo and path are required');
      }
      if (req.scope === 'hunk' && (!req.machine || !req.repo || !req.path || !req.hunkDigest)) {
        throw new Fail('bad_request', 400, 'machine, repo, path and hunkDigest are required');
      }
      deps.onCacheCleared?.(req);
      const removed = await deps.store.clearCache(req);
      ctx.broadcast({ type: 'cache_changed', scope: req.scope });
      c.var.audit.scope = req.scope;
      c.var.audit.removed = removed;
      return noStoreJson(c, { ok: true, removed });
    },
  );

  ctx.http.api.get('/models', (c) => {
    return noStoreJson(c, { models: deps.models.list() });
  });

  ctx.http.api.post('/models/:id/install', (c) => {
    const id = c.req.param('id') ?? '';
    const view = deps.models.startInstall(id);
    c.var.audit.model = id;
    return noStoreJson(c, view, 202);
  });

  ctx.http.api.delete('/models/:id/install', (c) => {
    const id = c.req.param('id') ?? '';
    const cancelled = deps.models.cancelInstall(id);
    c.var.audit.model = id;
    return noStoreJson(c, { ok: true, cancelled });
  });

  ctx.http.api.delete('/models/:id', async (c) => {
    const id = c.req.param('id') ?? '';
    const removed = await deps.models.remove(id);
    c.var.audit.model = id;
    c.var.audit.removed = removed;
    return noStoreJson(c, { ok: true, removed });
  });

  ctx.http.api.post('/runtime/install', (c) => {
    const status = deps.runtime.startInstall();
    c.var.audit.version = status.version;
    return noStoreJson(c, status, 202);
  });

  ctx.http.api.delete('/runtime/install', (c) => {
    const res = deps.runtime.cancelInstall();
    c.var.audit.cancelled = res.cancelled;
    return noStoreJson(c, { ok: true, cancelled: res.cancelled });
  });

  ctx.http.api.delete('/runtime', async (c) => {
    const res = await deps.runtime.remove();
    c.var.audit.removed = res.removed;
    return noStoreJson(c, { ok: true, removed: res.removed });
  });
}
