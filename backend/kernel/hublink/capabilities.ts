import { FORWARD_CAPABILITY, PAIRING_REQUEST_CAPABILITY, validCapabilities } from '#shared/proto/hublink/hello.ts';
import { PAIRING_CODE_CAPABILITY } from '#shared/proto/pairing/request.ts';
import type { Declarations } from '../plugins/declarations.ts';

export const coreCapabilities = [PAIRING_REQUEST_CAPABILITY, PAIRING_CODE_CAPABILITY] as const;

export function pluginCapabilities({ capabilities = [], forward }: Pick<Declarations, 'capabilities' | 'forward'>) {
  return forward ? [...capabilities, FORWARD_CAPABILITY] : capabilities;
}

// Hello snapshots the catalog when the session opens. A
// capability can be used by several protocols (e.g. save preconditions).
export function collectCapabilities(groups: readonly (readonly string[])[]) {
  const caps = [...new Set(groups.flat())].sort();
  if (!validCapabilities(caps)) throw Error('invalid hublink capabilities');
  return Object.freeze(caps);
}
