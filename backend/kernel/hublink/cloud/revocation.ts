// Bidirectional device revocation synchronization between local PairedDevices
// and Cloud, without echoing Cloud-initiated revocations.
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
  readonly saveDeviceMap: (map: Readonly<Record<string, string>>) => void;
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
      if (id !== cloudDeviceId) continue;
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

  handleLocalDeviceRevoked(dev: PairedDevice, signal: AbortSignal): void {
    if (this.cloudRevocations.has(dev.id)) return;
    const creds = this.d.getCreds();
    if (!creds || !this.d.getCloudUrl()) return;
    void this.notifyCloudDeviceRevoked(creds, dev.pubkey, signal).catch(() => {});
  }

  private async notifyCloudDeviceRevoked(creds: CloudCredentials, pubkey: string, signal: AbortSignal): Promise<void> {
    const cachedCloudId = creds.cloudDevices?.[pubkey];
    const base = normalizeCloudUrl(creds.url);
    let targetId = cachedCloudId;
    if (!targetId) {
      // Best-effort lookup by X25519 pubkey so devices paired before restart also propagate revocations.
      const listed = await this.d.http.cloudJson<{ devices?: unknown }>(base, '/v1/devices', {
        method: 'GET',
        signal,
        token: creds.token,
      });
      if (Array.isArray(listed.devices)) {
        for (const item of listed.devices) {
          if (!isRecord(item) || typeof item.id !== 'string' || typeof item.pubkey !== 'string') continue;
          if (normalizeX25519Pubkey(item.pubkey) === pubkey) {
            targetId = item.id;
            break;
          }
        }
      }
    }
    if (!targetId || signal.aborted || this.d.devices.findByPubkey(pubkey)) return;
    this.d.closeRtcPeersForCloudDevice(targetId, 'device_revoked');
    await this.d.http.cloudJson(base, `/v1/devices/${encodeURIComponent(targetId)}/revoke`, {
      method: 'POST',
      signal,
      token: creds.token,
    });
    // A late response must not remove a replacement pairing.
    if (signal.aborted || !cachedCloudId || this.d.devices.findByPubkey(pubkey)) return;
    const map = this.d.getCreds()?.cloudDevices;
    if (map?.[pubkey] !== cachedCloudId) return;
    const { [pubkey]: _drop, ...next } = map;
    this.d.saveDeviceMap(next);
  }
}
