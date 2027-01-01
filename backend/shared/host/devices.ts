import type { Method } from '../../../packages/services/src/rpc.ts';
import type { PendingPairRequest } from '../../../packages/hub-contract/src/pairing.ts';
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

export type PairingSchemaState = {
  devicesReadOnly: boolean;
  accessReadOnly: boolean;
};

export type RegisterResult = {
  device: PairedDevice;
  consumedPending: boolean;
};

export type ApprovePendingResult = {
  device: PairedDevice;
  requestId: string;
  approvedAt: number;
};

export type DeviceCommand =
  | { op: 'prepare' }
  | { op: 'list' }
  | ({ op: 'register'; now: number; consumePendingForPubkey?: boolean } & Pick<PairedDevice, 'name' | 'user' | 'deviceClass' | 'pubkey'>)
  | { op: 'revoke'; id: string }
  | { op: 'setPush'; id: string; pushPubkey?: string; routingId?: string | null; enabled: boolean }
  | { op: 'touch'; id: string; now: number }
  | { op: 'listPending'; now: number }
  | { op: 'submitPending'; pubkey: string; deviceName: string; deviceClass: string; remote?: string; now: number }
  | { op: 'rejectPending'; id: string; pubkey: string }
  | { op: 'approvePending'; id: string; user: string; now: number };

export type DeviceResult = {
  prepare: PairingSchemaState;
  list: DeviceRow[];
  register: RegisterResult;
  revoke: { removed: boolean };
  setPush: null;
  touch: null;
  listPending: PendingPairRequest[];
  submitPending: PendingPairRequest;
  rejectPending: null;
  approvePending: ApprovePendingResult;
};

export type DeviceService = { devices: Method<DeviceCommand, DeviceResult[keyof DeviceResult]> };
