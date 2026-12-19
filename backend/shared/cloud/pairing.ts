import { SLUG } from '../lib/brand';
const PAIR_POP_DOMAIN = `${SLUG}-pair-pop-v1`;
export function buildPairingPopMessage(input: {
  readonly sessionId: string;
  readonly hubId: string;
  readonly hubPubkey: string;
  readonly devicePubkey: string;
  readonly challenge: string;
}): string {
  return [PAIR_POP_DOMAIN, input.sessionId, input.hubId, input.hubPubkey, input.devicePubkey, input.challenge].join('\n');
}
