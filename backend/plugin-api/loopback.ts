import type { ActivationId } from '../../packages/hub-contract/src/plugins.ts';
import { network, type BoundLoopback } from '../shared/host/network.ts';
export { inUse, other } from '../shared/host/loopback.ts';

export type { BoundLoopback };
export function localForwarder(binding: ActivationId) {
  const owner = network;
  return owner && ((port: number, limit: number) => owner.bindLoopback(binding, port, limit));
}
