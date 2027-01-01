import type { Audit } from '../audit.ts';
import { PairedDevices } from '../devices/index.ts';
import { Fail } from '../fail.ts';
import { PairCodes, type ClaimPairCodeInput, type IssuePairCodeInput } from './paircodes.ts';
import { AccessStore, pendingRequest } from './store.ts';
import {
  isDeviceClass,
  OWNER_USER,
  type AccessChangeEvent,
  type PendingPairRequest,
  type SubmitPairRequestInput,
  type ApprovedPairDevice,
} from './types.ts';

export * from './types.ts';
export * from './pairingInput.ts';
export { PairCodeFail, PairCodes, type ClaimPairCodeInput, type IssuePairCodeInput, type PairCodeOutcome } from './paircodes.ts';

interface PairingOptions {
  now?: () => number;
  audit?: Audit;
}
export type AccessOptions = PairingOptions & ({ path: string; devices?: never } | { path?: never; devices?: PairedDevices });

/** Pairing requests and changes to the hub's published endpoints and paired devices. */
export class Access {
  private readonly requests: AccessStore | Map<string, PendingPairRequest>;
  private readonly now: () => number;
  readonly devices: PairedDevices;
  private readonly audit?: Audit;
  private _rev = 1;
  private readonly listeners = new Set<(ev: AccessChangeEvent) => void>();
  /** One-time pairing codes (in memory only). */
  readonly pairCodes: PairCodes;

  constructor(opts: AccessOptions = {}) {
    this.now = opts.now ?? Date.now;
    if (opts.path !== undefined) {
      this.requests = new AccessStore(opts.path);
      this.devices = PairedDevices.open(opts.path, { now: this.now });
    } else {
      this.requests = new Map();
      this.devices = opts.devices ?? new PairedDevices({ now: this.now });
    }
    this.audit = opts.audit;
    this.pairCodes = new PairCodes(this.now, () => this.notify('pair_code'));
  }

  static open(path: string, opts: PairingOptions = {}): Access {
    return new Access({ ...opts, path });
  }

  get rev(): number {
    return this._rev;
  }

  /** Whether the underlying database is read-only (migrated by a newer version). */
  get readOnly(): boolean {
    return this.devices.readOnly || (this.requests instanceof AccessStore && this.requests.readOnly);
  }

  /** Subscribes to pairing and publishing changes; returns an unsubscribe function. */
  onChange(fn: (ev: AccessChangeEvent) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  notify(kind: AccessChangeEvent['kind']): void {
    this._rev++;
    const ev: AccessChangeEvent = { rev: this._rev, kind };
    for (const fn of [...this.listeners]) fn(ev);
  }

  listPendingPairRequests(): PendingPairRequest[] {
    const now = this.now();
    if (this.requests instanceof AccessStore) return this.requests.listPendingPairRequests(now);
    for (const [id, req] of this.requests) if (req.expiresAt <= now) this.requests.delete(id);
    return [...this.requests.values()].sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id)).map((r) => ({ ...r }));
  }

  submitPairRequest(input: SubmitPairRequestInput): PendingPairRequest {
    const now = this.now();
    const saved =
      this.requests instanceof AccessStore
        ? this.requests.submitPairRequest(input, now)
        : pendingRequest(input, now, this.listPendingPairRequests());
    if (this.requests instanceof Map) this.requests.set(saved.id, { ...saved });
    this.notify('pair_request');
    return saved;
  }

  private consumed(id: string): void {
    if (this.requests instanceof Map) this.requests.delete(id);
    this.notify('pair_request');
  }

  /** Registration is synchronous. Pairing and the link handshake share this registry. */
  private register(id: string, input: SubmitPairRequestInput, via: ApprovedPairDevice['via']): ApprovedPairDevice {
    if (this.readOnly) throw new Fail('database_read_only', 409, 'pairing database is read-only');
    const { pubkey, deviceName, deviceClass } = input;
    const device = this.devices.register({ pubkey, name: deviceName, deviceClass, user: OWNER_USER });
    this.audit?.log({ user: device.user }, 'device.pair', {
      subject: device.user,
      device: device.id,
      device_class: device.deviceClass,
      ...(via === 'pair_code' ? { code_id: id, via } : { request_id: id, via: 'pair_approval' }),
    });
    return {
      requestId: id,
      deviceId: device.id,
      pubkey: device.pubkey,
      deviceName: device.name,
      deviceClass: device.deviceClass,
      userId: device.user,
      approvedAt: device.lastSeen,
      via,
    };
  }

  private pending(id: string): PendingPairRequest {
    const req = this.listPendingPairRequests().find((p) => p.id === id);
    if (!req) throw new Fail('not_found', 404, `pending pairing request ${id} not found or expired`);
    return req;
  }

  approvePairRequest(id: string): ApprovedPairDevice {
    if (this.requests instanceof AccessStore) {
      const { device, requestId, approvedAt } = this.devices.approvePending(id, OWNER_USER);
      this.audit?.log({ user: device.user }, 'device.pair', {
        subject: device.user,
        device: device.id,
        device_class: device.deviceClass,
        request_id: requestId,
        via: 'pair_approval',
      });
      this.consumed(requestId);
      this.pairCodes.releaseClaimsOf(device.pubkey);
      return {
        requestId,
        deviceId: device.id,
        pubkey: device.pubkey,
        deviceName: device.name,
        deviceClass: device.deviceClass,
        userId: device.user,
        approvedAt,
        via: 'pair_request',
      };
    }
    const req = this.pending(id);
    const approved = this.register(id, req, 'pair_request');
    this.consumed(id);
    this.pairCodes.releaseClaimsOf(req.pubkey);
    return approved;
  }

  rejectPairRequest(id: string): void {
    const req = this.pending(id);
    if (this.requests instanceof AccessStore) this.requests.reject(req);
    this.consumed(id);
  }

  issuePairCode(input: IssuePairCodeInput) {
    if (!isDeviceClass(input.deviceClass)) throw new Fail('invalid', 400, 'invalid device class');
    return this.pairCodes.issue(input);
  }

  claimPairCode(input: ClaimPairCodeInput) {
    return this.pairCodes.claim(input);
  }

  approvePairCode(id: string) {
    let consumedPending = false;
    let pendingIdToDelete: string | undefined;
    const result = this.pairCodes.approve(id, ({ claim, deviceClass }) => {
      if (this.requests instanceof AccessStore) {
        const { device, consumedPending: consumed } = this.devices.registerConsumingPending({
          pubkey: claim.pubkey,
          name: claim.deviceName,
          deviceClass,
          user: OWNER_USER,
        });
        consumedPending = consumed;
        this.audit?.log({ user: device.user }, 'device.pair', {
          subject: device.user,
          device: device.id,
          device_class: device.deviceClass,
          code_id: id,
          via: 'pair_code',
        });
        return {
          requestId: id,
          deviceId: device.id,
          pubkey: device.pubkey,
          deviceName: device.name,
          deviceClass: device.deviceClass,
          userId: device.user,
          approvedAt: device.lastSeen,
          via: 'pair_code',
        };
      }
      pendingIdToDelete = this.listPendingPairRequests().find((p) => p.pubkey === claim.pubkey)?.id;
      return this.register(id, { ...claim, deviceClass }, 'pair_code');
    });
    if (consumedPending) this.notify('pair_request');
    else if (pendingIdToDelete) this.consumed(pendingIdToDelete);
    return result;
  }

  cancelPairCode(id: string) {
    return this.pairCodes.cancel(id);
  }
}
