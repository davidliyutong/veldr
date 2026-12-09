// Bidirectional device revocation synchronization between local PairedDevices
// and Cloud (suppressing local-rollback / cloud-initiated echo loops).
import type { Logger } from '#shared/lib/log.ts';
import type { Audit } from '../../audit.ts';
import { normalizeX25519Pubkey, type PairedDevice, type PairedDevices } from '../../devices/index.ts';
import { normalizeCloudUrl } from '../listen.ts';
import type { CloudHttpClient } from './http.ts';
import { isRecord, type CloudCredentials } from './types.ts';

export interface CloudRevocationDeps {
  readonly devices: PairedDevices;
  readonly audit: Audit;
  readonly logger: Logger;
  readonly http: CloudHttpClient;
  readonly getCloudUrl: () => string;
  readonly getCreds: () => CloudCredentials | null;
  readonly saveCredentials: (creds: CloudCredentials) => void;
  readonly closeRtcPeersForCloudDevice: (cloudDeviceId: string, reason: string) => void;
  readonly onStateChange: () => void;
}

export class CloudRevocationSync {
  private readonly d: CloudRevocationDeps;
  private readonly rollingBackDevices = new Set<string>();

  constructor(deps: CloudRevocationDeps) {
    this.d = deps;
  }

  /** Runs `fn` while suppressing outgoing Cloud revoke calls for `deviceId`. */
  withSuppressedRevoke<T>(deviceId: string, fn: () => T): T {
    this.rollingBackDevices.add(deviceId);
    try {
      return fn();
    } finally {
      this.rollingBackDevices.delete(deviceId);
    }
  }

  revokeLocalDeviceForCloudDevice(cloudDeviceId: string): void {
    const creds = this.d.getCreds();
    const map = creds?.cloudDevices;
    if (!map) return;
    const matchingPubkeys: string[] = [];
    for (const [pubkeyHex, mappedId] of Object.entries(map)) {
      if (mappedId === cloudDeviceId) matchingPubkeys.push(pubkeyHex);
    }
    if (matchingPubkeys.length === 0) return;

    let revokedAny = false;
    for (const pubkeyHex of matchingPubkeys) {
      const localDev = this.d.devices.findByPubkey(pubkeyHex);
      if (!localDev) continue;
      // Suppress handleLocalDeviceRevoked so we do not echo a redundant revoke HTTP call back to Cloud.
      this.withSuppressedRevoke(localDev.id, () => {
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
        }
      });
    }

    const latestCreds = this.d.getCreds();
    if (latestCreds?.cloudDevices) {
      const nextMap = { ...latestCreds.cloudDevices };
      let changed = false;
      for (const pubkeyHex of matchingPubkeys) {
        if (pubkeyHex in nextMap) {
          delete nextMap[pubkeyHex];
          changed = true;
        }
      }
      if (changed) {
        const { cloudDevices: _drop, ...baseCreds } = latestCreds;
        try {
          this.d.saveCredentials(Object.keys(nextMap).length > 0 ? { ...baseCreds, cloudDevices: nextMap } : baseCreds);
        } catch (e) {
          this.d.logger(`cloud credentials save: ${(e as Error).message}`);
        }
      }
    }

    if (revokedAny) {
      this.d.onStateChange();
    }
  }

  handleLocalDeviceRevoked(dev: PairedDevice): void {
    if (this.rollingBackDevices.has(dev.id)) return;
    const creds = this.d.getCreds();
    if (!creds || !this.d.getCloudUrl()) return;
    const cachedCloudId = creds.cloudDevices?.[dev.pubkey];
    if (cachedCloudId) {
      this.d.closeRtcPeersForCloudDevice(cachedCloudId, 'device_revoked');
    }
    void this.notifyCloudDeviceRevoked(creds, dev, cachedCloudId).catch(() => {});
  }

  private async notifyCloudDeviceRevoked(creds: CloudCredentials, dev: PairedDevice, cachedCloudId?: string): Promise<void> {
    const base = normalizeCloudUrl(creds.url);
    let targetId = cachedCloudId;
    if (!targetId) {
      // Best-effort lookup by X25519 pubkey so devices paired before restart also propagate revocations.
      const listed = await this.d.http.cloudJson<{ devices?: unknown }>(base, '/v1/devices', {
        method: 'GET',
        token: creds.token,
      });
      if (Array.isArray(listed.devices)) {
        for (const item of listed.devices) {
          if (!isRecord(item) || typeof item.id !== 'string' || typeof item.pubkey !== 'string') continue;
          if (normalizeX25519Pubkey(item.pubkey) === dev.pubkey) {
            targetId = item.id;
            break;
          }
        }
      }
    }
    if (!targetId) return;
    this.d.closeRtcPeersForCloudDevice(targetId, 'device_revoked');
    await this.d.http.cloudJson(base, `/v1/devices/${encodeURIComponent(targetId)}/revoke`, {
      method: 'POST',
      token: creds.token,
    });
    // Prune mapping from credentials once revoked.
    const current = this.d.getCreds();
    if (current?.cloudDevices && dev.pubkey in current.cloudDevices) {
      const nextMap = { ...current.cloudDevices };
      delete nextMap[dev.pubkey];
      try {
        this.d.saveCredentials({ ...current, cloudDevices: nextMap });
      } catch {
        // ignore metadata cleanup failure
      }
    }
  }
}
