import type { Method } from '../../../packages/services/src/rpc.ts';
import type { PairedDevice } from '../../../packages/hub-contract/src/remote.ts';

export type DeviceRow = {
  id: string;
  pubkey: string;
  name: string;
  user: string;
  device_class: string;
  created_at: number;
  last_seen: number;
  push_pubkey?: string | null;
  routing_id?: string | null;
  push_enabled?: number;
};
export type DeviceCommand =
  | { op: 'list' }
  | ({ op: 'register'; now: number; pendingId?: string } & Pick<PairedDevice, 'name' | 'user' | 'deviceClass' | 'pubkey'>)
  | { op: 'revoke'; id: string }
  | { op: 'setPush'; id: string; pushPubkey?: string; routingId?: string | null; enabled: boolean }
  | { op: 'touch'; id: string; now: number };
export type DeviceResult = { list: DeviceRow[]; register: PairedDevice; revoke: { removed: boolean }; setPush: null; touch: null };
export type DeviceService = { devices: Method<DeviceCommand, DeviceResult[keyof DeviceResult]> };
