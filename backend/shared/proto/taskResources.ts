import minima from '../../../spec/task-resources.json' with { type: 'json' };
import { z } from '../vendor/zod.ts';

// Sampled when an action returns. Requests and outstanding cleanup belong
// to one session, while admission is shared by all sessions on the node.
const field = (minimum: number) => z.int().min(minimum);
function fields<T extends Record<string, number>>(minima: T) {
  return Object.fromEntries(Object.entries(minima).map(([name, min]) => [name, field(min)])) as Record<keyof T, ReturnType<typeof field>>;
}

// One fresh random request key and optionally the preceding cancellation
// this caller is asking about. These values never authorize an operation.
export function taskTrace(value: unknown): string | undefined {
  return typeof value === 'string' && (value.length === 32 || value.length === 65) && /^[a-f0-9]{32}(?::[a-f0-9]{32})?$/.test(value)
    ? value
    : undefined;
}

const cancellation = z.object({
  ...fields(minima.cancellation),
  released: z.boolean(),
  matched: z.literal(true).optional().catch(undefined),
});
export type TaskResources = typeof minima.counters & { lastCancellation?: z.output<typeof cancellation> };
export const taskResources = z
  .object({ ...fields(minima.counters), lastCancellation: cancellation.optional().catch(undefined) })
  .refine((s) => s.running + s.draining <= s.capacity && (s.running + s.draining > 0 || s.oldestMs === 0))
  .transform(({ lastCancellation, ...counters }): TaskResources => {
    if (!lastCancellation || !counters.cancelled || (!lastCancellation.released && !counters.draining)) return counters;
    return { ...counters, lastCancellation };
  });
