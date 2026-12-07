// The registry's routes below /api/p/providers (docs/reference.md):
//
//   GET    /                 the entries (keys only as set / a hint to
//                            admins), the purposes, what can be added
//   POST   /                 adds an entry                         admin
//   PATCH  /:pid             changes one: its switch and shown models
//                            (operate); its name and endpoint (admin)
//   DELETE /:pid             removes one, its key and cached models,
//                            and resets the purposes that used it   admin
//   PUT    /:pid/key         sets its key                          admin
//   DELETE /:pid/key         removes its key                       admin
//   GET    /:pid/models      its models as last read (?machine= for agents)
//   POST   /:pid/models      reads them again               operate
//   POST   /:pid/test        asks the endpoint for its models  admin
//
// Every change is broadcast as {t: "changed", rev}; pages read the list
// again. Audit records name the entry, its type and its endpoint's host,
// never a key.
import { z } from 'zod';
import { atLeast } from '#kernel/access/index.ts';
import { Fail, forbidden } from '#kernel/fail.ts';
import type { FeatureContext } from '#kernel/feature.ts';
import { jsonBody } from '#kernel/http/app.ts';
import type { Ctx } from '#kernel/http/env.ts';
import { Registry } from './registry.ts';
import { AGENT_KINDS, FIM_STYLES, isApiEntry, MODEL_ID_RE, PROVIDER_TYPES } from './types.ts';
import { hostOf } from './url.ts';

const models = z.array(z.string().regex(MODEL_ID_RE)).max(512);
const createSchema = z.object({
  type: z.enum(PROVIDER_TYPES),
  name: z.string().max(64).optional(),
  baseUrl: z.string().max(512).optional(),
  fim: z.enum(FIM_STYLES).optional(),
  kind: z.enum(AGENT_KINDS).optional(),
  apiKey: z.string().max(4096).optional(),
});
const patchSchema = z.object({
  name: z.string().max(64).optional(),
  enabled: z.boolean().optional(),
  baseUrl: z.string().max(512).optional(),
  fim: z.enum(FIM_STYLES).nullable().optional(),
  visibleModels: models.optional(),
  manualModels: models.optional(),
});
const keySchema = z.object({ apiKey: z.string().min(1).max(4096) });
const refreshSchema = z.object({ machine: z.string().max(256).optional() });

export function routes(ctx: FeatureContext, reg: Registry): void {
  const api = ctx.api;
  const isAdmin = (c: Ctx) => atLeast(c.var.level, 'admin');
  const changed = (providerId?: string) => ctx.broadcast({ t: 'changed', rev: reg.rev, ...(providerId ? { providerId } : {}) });
  reg.onChange(changed);

  const entryOf = (c: Ctx) => {
    reg.reload();
    const id = c.req.param('pid') ?? '';
    const e = reg.get(id);
    if (!e) throw new Fail('not_found', 404, `no provider ${id}`);
    return e;
  };
  const auditEntry = (c: Ctx, e: ReturnType<typeof entryOf>) => {
    c.var.audit.provider = e.id;
    c.var.audit.type = e.type;
    if (isApiEntry(e)) c.var.audit.host = hostOf(e.baseUrl);
  };

  api.get('/', (c) => {
    reg.reload();
    const admin = isAdmin(c);
    return c.json({
      rev: reg.rev,
      providers: reg.entries().map((e) => reg.view(e, admin)),
      purposes: reg.purposeViews(),
      addable: reg.addable(),
      ...(admin && reg.file.problems.length ? { problems: reg.file.problems } : {}),
    });
  });

  api.post('/', ctx.admin('create'), jsonBody(createSchema, { limit: 16 << 10 }), (c) => {
    reg.reload();
    const e = reg.create(c.req.valid('json'));
    auditEntry(c, e);
    return c.json(reg.view(e, true));
  });

  api.patch('/:pid', ctx.mutating('update'), jsonBody(patchSchema, { limit: 64 << 10 }), (c) => {
    const e = entryOf(c);
    const p = c.req.valid('json');
    if (Registry.adminPatch(p) && !isAdmin(c)) throw forbidden();
    auditEntry(c, e);
    const next = reg.update(e.id, p);
    return c.json(reg.view(next, isAdmin(c)));
  });

  api.delete('/:pid', ctx.admin('delete'), (c) => {
    const e = entryOf(c);
    auditEntry(c, e);
    reg.remove(e.id);
    return c.json({ ok: true });
  });

  api.put('/:pid/key', ctx.admin('key_set'), jsonBody(keySchema, { limit: 8 << 10 }), (c) => {
    const e = entryOf(c);
    auditEntry(c, e);
    reg.setKey(e.id, c.req.valid('json').apiKey);
    return c.json(reg.view(reg.get(e.id)!, true));
  });

  api.delete('/:pid/key', ctx.admin('key_delete'), (c) => {
    const e = entryOf(c);
    auditEntry(c, e);
    reg.deleteKey(e.id);
    return c.json(reg.view(reg.get(e.id)!, true));
  });

  api.get('/:pid/models', async (c) => {
    const e = entryOf(c);
    const machine = c.req.query('machine') || undefined;
    return c.json(await reg.models(e, { machine, signal: c.req.raw.signal }));
  });

  api.post('/:pid/models', ctx.mutating('models_refresh'), jsonBody(refreshSchema, { limit: 1 << 10 }), async (c) => {
    const e = entryOf(c);
    auditEntry(c, e);
    const list = await reg.models(e, { machine: c.req.valid('json').machine, refresh: true, signal: c.req.raw.signal });
    reg.notifyChanged(e.id);
    return c.json(list);
  });

  api.post('/:pid/test', ctx.admin('test'), async (c) => {
    const e = entryOf(c);
    auditEntry(c, e);
    if (!isApiEntry(e)) throw new Fail('bad_request', 400, 'only API providers can be tested');
    return c.json(await reg.test(e.id, c.req.raw.signal));
  });
}
