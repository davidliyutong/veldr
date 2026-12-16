import { taskTrace } from '#shared/proto/taskResources.ts';
import type { FeatureContext } from '../feature.ts';
import type { Ctx } from '../http/env.ts';
import { forbidden } from '../fail.ts';

// A response belongs to the machine and plugin instance that started it.
export async function machineReply<T>(
  ctx: FeatureContext,
  c: Ctx,
  run: (signal: AbortSignal, trace?: string) => Promise<T>,
  present?: (result: T) => unknown,
) {
  const machine = c.var.machine;
  const disabled = new AbortController();
  const off = ctx.onEnabledChange((enabled) => {
    if (!enabled) disabled.abort();
  });
  const current = () => !disabled.signal.aborted && ctx.enabled() && ctx.machines.get(machine.id) === machine;
  try {
    if (!current()) throw forbidden();
    const trace = present ? taskTrace(c.req.raw.headers.get('X-Task-Trace')) : undefined;
    const result = await run(AbortSignal.any([c.req.raw.signal, disabled.signal]), trace);
    if (!current()) throw forbidden();
    c.header('Cache-Control', 'no-store');
    return c.json(present ? present(result) : result);
  } catch (error) {
    // The transport may reject on abort instead of returning a late reply.
    if (!current()) throw forbidden();
    throw error;
  } finally {
    off();
  }
}
