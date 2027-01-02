import type { PairedDevice } from '../../../packages/hub-contract/src/remote.ts';
export type { PairedDevice } from '../../../packages/hub-contract/src/remote.ts';
import { randomBytes } from 'node:crypto';
import type { ApprovePendingResult, DeviceRow, RegisterResult } from '#shared/host/devices.ts';
import { MAX_PAIRED_DEVICES, PairingTables } from './database.ts';
import { isDeviceClass, OWNER_USER, type DeviceClass } from '../access/types.ts';
import { sanitizeDeviceName } from '../access/pairingInput.ts';
import { Fail } from '../fail.ts';
import { normalizeX25519Pubkey } from './identity.ts';

export { MAX_PAIRED_DEVICES } from './database.ts';

/** A paired phone's lock-screen notification target. */
export interface DevicePush {
  /** Canonical base64url 32-byte X25519 key its notifications are encrypted to. */
  readonly pushPubkey: string;
  /** The Cloud's opaque routing id of its Web Push subscription; null until the phone reports one. */
  readonly routingId: string | null;
  /** False once the Cloud reported the subscription gone, until the phone reports one again. */
  readonly enabled: boolean;
}

export interface RegisterDeviceInput {
  pubkey: string | Uint8Array;
  name: string;
  user?: string;
  deviceClass?: DeviceClass;
}

function mapDevice(r: DeviceRow): PairedDevice | null {
  const pubkey = normalizeX25519Pubkey(String(r.pubkey));
  if (!pubkey) return null;
  const dc = isDeviceClass(r.device_class) ? r.device_class : 'desktop';
  return {
    id: String(r.id),
    pubkey,
    name: String(r.name),
    user: String(r.user),
    deviceClass: dc,
    createdAt: Number(r.created_at),
    lastSeen: Number(r.last_seen),
  };
}

/** Validates and normalizes input fields for pairing a device. */
export function validateRegisterInput(input: RegisterDeviceInput): {
  pubkey: string;
  name: string;
  user: string;
  deviceClass: DeviceClass;
} {
  const pubkey = normalizeX25519Pubkey(input.pubkey);
  if (!pubkey) throw new Fail('invalid', 400, 'invalid X25519 device public key (expected 32 bytes as hex or base64)');
  const name = sanitizeDeviceName(input.name);
  if (!name) throw new Fail('invalid', 400, 'invalid device name');
  const user = (input.user ?? OWNER_USER).trim();
  if (!user || user.length > 128 || user === '*' || /[\s\u0000-\u001f\u007f]/.test(user)) throw new Fail('invalid', 400, 'invalid user id');
  const deviceClass = input.deviceClass ?? 'desktop';
  if (!isDeviceClass(deviceClass)) throw new Fail('invalid', 400, 'invalid device class');
  return { pubkey, name, user, deviceClass };
}

type PairingIdentity = Pick<PairedDevice, 'id' | 'user' | 'createdAt'>;

/** Re-pairing can refresh metadata but must keep the original owner's data attached until revocation. */
export function registeredDevice(
  registration: ReturnType<typeof validateRegisterInput>,
  existing: PairingIdentity | undefined,
  now: number,
  count: () => number,
): PairedDevice {
  if (existing) {
    const { id, user, createdAt } = existing;
    return { ...registration, id, user, createdAt, lastSeen: now };
  }
  if (count() >= MAX_PAIRED_DEVICES) throw new Fail('limit_exceeded', 400, `at most ${MAX_PAIRED_DEVICES} paired devices allowed`);
  return { ...registration, id: randomBytes(8).toString('hex'), createdAt: now, lastSeen: now };
}

export class PairedDevicesStore extends PairingTables {
  constructor(path: string) {
    super(path, 'devices');
  }

  /** Device records and their optional push targets come from one SQLite statement. */
  load() {
    const rows = this.command({ op: 'list' });
    const devices: PairedDevice[] = [];
    const push = new Map<string, DevicePush>();
    for (const row of rows) {
      const device = mapDevice(row);
      if (!device) continue;
      devices.push(device);
      if (row.push_pubkey != null)
        push.set(device.id, {
          pushPubkey: String(row.push_pubkey),
          routingId: row.routing_id == null ? null : String(row.routing_id),
          enabled: Number(row.push_enabled) === 1,
        });
    }
    return { devices, push };
  }

  upsert(input: RegisterDeviceInput, now: number, consumePendingForPubkey = false): RegisterResult {
    return this.command({
      op: 'register',
      ...validateRegisterInput(input),
      now,
      ...(consumePendingForPubkey ? { consumePendingForPubkey: true } : {}),
    });
  }

  approvePending(id: string, user: string, now: number): ApprovePendingResult {
    return this.command({ op: 'approvePending', id, user, now });
  }

  deleteById(id: string) {
    return this.command({ op: 'revoke', id }).removed;
  }

  setPush(id: string, push: DevicePush | null) {
    this.command({ op: 'setPush', id, pushPubkey: push?.pushPubkey, routingId: push?.routingId, enabled: push?.enabled ?? false });
  }

  touchLastSeen(id: string, now = Date.now()) {
    this.command({ op: 'touch', id, now });
  }
}
