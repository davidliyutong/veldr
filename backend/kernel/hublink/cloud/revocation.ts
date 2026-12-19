// Bidirectional device revocation synchronization between local PairedDevices
// and Cloud, without echoing Cloud-initiated revocations.
import type { Logger } from '#shared/lib/log.ts';
import { Fail } from '../../fail.ts';
import type { Audit } from '../../audit.ts';
import type { PairedDevice, PairedDevices } from '../../devices/index.ts';
import { normalizeCloudUrl } from '../listen.ts';
import type { CloudHttpClient } from '#shared/cloud/http.ts';
import type { CloudBinding, CloudCredentials } from './types.ts';

export interface CloudRevocationDeps {
  readonly hubId: string;
  readonly devices: PairedDevices;
  readonly audit: Audit;
  readonly logger: Logger;
  readonly http: CloudHttpClient;
  readonly getCloudUrl: () => string;
  readonly getCreds: () => CloudCredentials | null;
  readonly saveDeviceMap: (map: Readonly<Record<string, CloudBinding>>) => void;
  readonly closeRtcPeersForCloudDevice: (cloudDeviceId: string, reason: string) => void;
  readonly onStateChange: () => void;
}

export class CloudRevocationSync {
  private readonly d: CloudRevocationDeps;
  private readonly cloudRevocations = new Set<string>();

  constructor(deps: CloudRevocationDeps) {
    this.d = deps;
  }

  revokeLocalDeviceForCloudDevice(cloudDeviceId: string): void {
    const map = this.d.getCreds()?.cloudDevices;
    if (!map) return;
    const next = { ...map };
    let changed = false;
    let revokedAny = false;
    for (const [pubkey, id] of Object.entries(map)) {
      if (id.id !== cloudDeviceId) continue;
      const localDev = this.d.devices.findByPubkey(pubkey);
      if (localDev) {
        // Do not echo the Cloud's revocation back to it.
        this.cloudRevocations.add(localDev.id);
        try {
          const { disconnected } = this.d.devices.revoke(localDev.id);
          revokedAny = true;
          this.d.audit.log(null, 'device.revoke', {
            subject: localDev.user,
            device: localDev.id,
            device_class: localDev.deviceClass,
            disconnected,
            cloud_device_id: cloudDeviceId,
            via: 'cloud_revocation',
          });
        } catch (e) {
          this.d.logger(`cloud device local revoke (${localDev.id}): ${(e as Error).message}`);
          continue;
        } finally {
          this.cloudRevocations.delete(localDev.id);
        }
      }
      delete next[pubkey];
      changed = true;
    }
    if (changed) this.d.saveDeviceMap(next);
    if (revokedAny) {
      this.d.onStateChange();
    }
  }

  async revokePairing(creds: CloudCredentials, binding: CloudBinding, signal: AbortSignal) {
    const path =
      '/v1/hubs/' +
      encodeURIComponent(this.d.hubId) +
      '/pairings/' +
      encodeURIComponent(binding.id) +
      '/' +
      encodeURIComponent(binding.pairingId);
    await this.d.http.cloudJson(normalizeCloudUrl(creds.url), path, { method: 'DELETE', token: creds.token, signal });
  }

  async revokeSelf(localId: string, cloudId: string, pairingId: string, signal: AbortSignal) {
    const creds = this.d.getCreds();
    const device = this.d.devices.get(localId);
    const binding = device && creds?.cloudDevices?.[device.pubkey];
    if (!device || !creds || !binding || binding.id !== cloudId || binding.pairingId !== pairingId) throw new Fail('conflict', 409);
    await this.revokePairing(creds, binding, signal);
    const map = this.d.getCreds()?.cloudDevices;
    if (signal.aborted || map?.[device.pubkey] !== binding || this.d.devices.get(localId)?.pubkey !== device.pubkey)
      throw new Fail('conflict', 409);
    this.cloudRevocations.add(localId);
    try {
      this.d.devices.revoke(localId);
      const { [device.pubkey]: _old, ...rest } = map;
      this.d.saveDeviceMap(rest);
      this.d.onStateChange();
    } finally {
      this.cloudRevocations.delete(localId);
    }
  }

  handleLocalDeviceRevoked(dev: PairedDevice, signal: AbortSignal): void {
    if (this.cloudRevocations.has(dev.id)) return;
    const creds = this.d.getCreds();
    if (!creds || !this.d.getCloudUrl()) return;
    void this.notifyCloudDeviceRevoked(creds, dev.pubkey, signal).catch(() => {});
  }

  private async notifyCloudDeviceRevoked(creds: CloudCredentials, pubkey: string, signal: AbortSignal): Promise<void> {
    const binding = creds.cloudDevices?.[pubkey];
    if (!binding || signal.aborted || this.d.devices.findByPubkey(pubkey)) return;
    this.d.closeRtcPeersForCloudDevice(binding.id, 'pairing_revoked');
    await this.revokePairing(creds, binding, signal);
    if (signal.aborted || this.d.devices.findByPubkey(pubkey)) return;
    const map = this.d.getCreds()?.cloudDevices;
    if (map?.[pubkey] !== binding) return;
    const { [pubkey]: _drop, ...next } = map;
    this.d.saveDeviceMap(next);
  }
}
