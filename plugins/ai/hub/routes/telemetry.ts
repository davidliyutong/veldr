// Client telemetry events, completion/dictation statistics, long-term usage,
// and per-user dictation habits CRUD:
//   POST   /api/p/ai/events
//   GET    /api/p/ai/stats
//   GET    /api/p/ai/usage
//   GET    /api/p/ai/dictation/habits
//   POST   /api/p/ai/dictation/habits
//   DELETE /api/p/ai/dictation/habits
//   DELETE /api/p/ai/dictation/habits/:id
import { Fail } from '../../../../backend/kernel/fail.ts';
import { jsonBody } from '../../../../backend/kernel/http/app.ts';
import { eventsSchema, habitSchema, usageRangeSchema } from '../../protocol.ts';
import { completeStats, speechStats } from '../stats.ts';
import { HABITS_PER_USER, HABITS_TTL_DAYS, utcDay } from '../store.ts';
import { habitsUser, noStoreJson, type AiRouteContext } from './context.ts';

export function registerTelemetryRoutes(rctx: AiRouteContext): void {
  const { ctx, deps, completions } = rctx;

  // What the client saw of answers: counts only (never text).
  ctx.api.post('/events', jsonBody(eventsSchema, { limit: 16 << 10 }), async (c) => {
    const day = utcDay(deps.now());
    const deltas = new Map<string, { kind: 'complete' | 'speech'; provider: string; model: string; counters: Record<string, number> }>();
    const add = (kind: 'complete' | 'speech', provider: string, model: string, name: string, n = 1) => {
      const k = `${kind}\0${provider}\0${model}`;
      const d = deltas.get(k) ?? { kind, provider, model, counters: {} };
      d.counters[name] = (d.counters[name] ?? 0) + n;
      deltas.set(k, d);
    };
    for (const ev of c.req.valid('json').events) {
      if (ev.type.startsWith('complete.')) {
        const known = ev.id ? completions.take(ev.id, ev.type, deps.now()) : undefined;
        if (!known) continue;
        const name = ev.type.slice('complete.'.length);
        add('complete', known.provider, known.model, name);
        if (ev.type === 'complete.accepted' || ev.type === 'complete.partial') {
          add('complete', known.provider, known.model, 'accepted_chars', ev.chars ?? 0);
        }
      } else {
        const name = ev.type === 'dictation.insert' ? 'inserts' : ev.type === 'dictation.undo' ? 'undos' : 'polished';
        add('speech', 'local', 'sensevoice-int8', name);
        if (ev.surface) add('speech', 'local', 'sensevoice-int8', `${name}_${ev.surface}`);
        if (ev.type === 'dictation.insert') add('speech', 'local', 'sensevoice-int8', 'inserted_chars', ev.chars ?? 0);
      }
    }
    await Promise.all([...deltas.values()].map((d) => Promise.resolve(deps.store.addCounters({ day, ...d })).catch(() => {})));
    return c.json({ ok: true });
  });

  // The user's last dictations (what was heard, what they kept), which
  // polishing learns their habits from: one list per user of a paired
  // device, one for the desktop app's own windows.
  ctx.api.get('/dictation/habits', async (c) => {
    return noStoreJson(c, {
      habits: await deps.store.listHabits(habitsUser(c.var.who), deps.now()),
      limit: HABITS_PER_USER,
      days: HABITS_TTL_DAYS,
    });
  });

  ctx.api.post('/dictation/habits', jsonBody(habitSchema, { limit: 32 << 10 }), async (c) => {
    await deps.store.addHabit(habitsUser(c.var.who), c.req.valid('json'), deps.now());
    ctx.broadcast({ type: 'habits_changed' });
    return c.json({ ok: true });
  });

  ctx.api.delete('/dictation/habits', ctx.mutating('habits_clear'), async (c) => {
    const removed = await deps.store.clearHabits(habitsUser(c.var.who));
    c.var.audit.removed = removed;
    ctx.broadcast({ type: 'habits_changed' });
    return noStoreJson(c, { removed });
  });

  // One of them, by the id the list gave; another user's is not there.
  ctx.api.delete('/dictation/habits/:id', ctx.mutating('habits_delete'), async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1) throw new Fail('bad_request', 400, 'id: a dictation habit');
    const removed = await deps.store.deleteHabit(habitsUser(c.var.who), id);
    c.var.audit.removed = removed ? 1 : 0;
    if (removed) ctx.broadcast({ type: 'habits_changed' });
    return noStoreJson(c, { removed });
  });

  ctx.api.get('/stats', async (c) => {
    const parsed = usageRangeSchema.safeParse(c.req.query('range') ?? '30d');
    if (!parsed.success) throw new Fail('bad_request', 400, 'range must be one of 7d, 30d, 90d, 365d, all');
    const rows = await deps.store.queryCounters(parsed.data, deps.now());
    return noStoreJson(c, { range: parsed.data, complete: completeStats(rows), speech: speechStats(rows) });
  });

  ctx.api.get('/usage', async (c) => {
    const rawRange = c.req.query('range') ?? '30d';
    const parsed = usageRangeSchema.safeParse(rawRange);
    if (!parsed.success) throw new Fail('bad_request', 400, 'range must be one of 7d, 30d, 90d, 365d, all');
    const summary = await deps.store.queryUsage(parsed.data, deps.now());
    if (deps.pricing.active().key === 'hidden') {
      for (const row of [summary.totals, ...summary.byDay, ...summary.byModel, ...summary.byTask]) {
        row.costUsdMicros = 0;
        row.costs = [{ status: 'missing_price', requests: row.requests, version: '', costUsdMicros: 0 }];
      }
    }
    return noStoreJson(c, summary);
  });
}
