import { taskTrace } from '#shared/proto/taskResources.ts';
import type { Ctx, MachineView } from '../http/env.ts';
import { forbidden } from '../fail.ts';

// A response belongs to the machine and plugin instance that started it.
export async function machineReply<T, M extends MachineView>(
  c: Ctx<M>,
  run: (signal: AbortSignal, trace?: string) => Promise<T>,
  present?: (result: T) => unknown,
) {
  const signal = c.req.raw.signal;
  const trace = present ? taskTrace(c.req.raw.headers.get('X-Task-Trace')) : undefined;
  try {
    const result = await run(signal, trace);
    if (signal.aborted) throw forbidden();
    c.header('Cache-Control', 'no-store');
    return c.json(present ? present(result) : result);
  } catch (error) {
    if (signal.aborted) throw forbidden();
    throw error;
  }
}
