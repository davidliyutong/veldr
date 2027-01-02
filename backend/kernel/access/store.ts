// @state hub-access | Hub | pending pairing requests | reopen the per-hub database | expire after 24 hours or remove on decision | Device pairing requests
// @state-input pairing-tables | Expire or consume pending requests only on a supported access schema
// All SQLite DDL and DML for pending pairing requests live in Rust device-registry.
import { randomBytes } from 'node:crypto';
import { PairingTables } from '../devices/database.ts';
import { normalizeX25519Pubkey } from '../devices/identity.ts';
import { Fail } from '../fail.ts';
import { sanitizeDeviceName, sanitizeRemote } from './pairingInput.ts';
import {
  isDeviceClass,
  MAX_PENDING_PAIR_REQUESTS,
  PAIR_REQUEST_TTL_MS,
  type PendingPairRequest,
  type SubmitPairRequestInput,
} from './types.ts';

/** Pure in-memory validation and slot computation for pathless unit-test Access instances. */
export function pendingRequest(input: SubmitPairRequestInput, now: number, current: readonly PendingPairRequest[]): PendingPairRequest {
  const pubkey = normalizeX25519Pubkey(input.pubkey);
  if (!pubkey) throw new Fail('invalid', 400, 'invalid device public key');
  const deviceName = sanitizeDeviceName(input.deviceName);
  if (!deviceName) throw new Fail('invalid', 400, 'invalid device name');
  if (!isDeviceClass(input.deviceClass)) throw new Fail('invalid', 400, 'invalid device class');
  const remote = sanitizeRemote(input.remote);
  const existing = current.find((r) => r.pubkey === pubkey);
  if (!existing && current.length >= MAX_PENDING_PAIR_REQUESTS) {
    throw new Fail('pair_requests_full', 429, `at most ${MAX_PENDING_PAIR_REQUESTS} pending pairing requests allowed`);
  }
  // Repeated claims must not extend the lifetime of an unauthenticated device's slot.
  return {
    id: existing?.id ?? randomBytes(8).toString('hex'),
    pubkey,
    deviceName,
    deviceClass: input.deviceClass,
    ...(remote ? { remote } : {}),
    createdAt: existing?.createdAt ?? now,
    expiresAt: existing?.expiresAt ?? now + PAIR_REQUEST_TTL_MS,
  };
}

export class AccessStore extends PairingTables {
  constructor(path: string) {
    super(path, 'access');
  }

  listPendingPairRequests(now: number): PendingPairRequest[] {
    return this.command({ op: 'listPending', now });
  }

  submitPairRequest(input: SubmitPairRequestInput, now: number): PendingPairRequest {
    const pubkey = normalizeX25519Pubkey(input.pubkey);
    if (!pubkey) throw new Fail('invalid', 400, 'invalid device public key');
    const deviceName = sanitizeDeviceName(input.deviceName);
    if (!deviceName) throw new Fail('invalid', 400, 'invalid device name');
    if (!isDeviceClass(input.deviceClass)) throw new Fail('invalid', 400, 'invalid device class');
    const remote = sanitizeRemote(input.remote);
    return this.command({
      op: 'submitPending',
      pubkey,
      deviceName,
      deviceClass: input.deviceClass,
      remote,
      now,
    });
  }

  reject(req: PendingPairRequest): void {
    this.command({ op: 'rejectPending', id: req.id, pubkey: req.pubkey });
  }
}
