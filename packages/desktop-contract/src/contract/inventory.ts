// Developer tooling only. Keep the JSON Schema exporter out of the sandbox.
import * as z from 'zod/mini';
import type { EndpointSpec } from './schema';

// The wire schema describes structural constraints. Authorization and
// cross-field checks stay on the consuming side.
function describe(schema: z.ZodMiniType) {
  if (schema.type === 'void') return { type: 'void' };
  const { $schema: _, ...shape } = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  return shape;
}

export function endpointInventory({ name, channel, kind, windows, modes, platforms, params, result }: EndpointSpec) {
  return {
    name,
    channel,
    kind,
    windows,
    modes,
    platforms: platforms ?? null,
    input: describe(params),
    output: result ? describe(result) : null,
  };
}
