import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { read, write, remove } from '../../../backend/shared/host/userfile';
import { x25519PublicFromPrivate } from '../../../backend/shared/proto/hublink/index';
import { CloudApiError } from '../../../backend/shared/cloud/lease';
import type { CloudSession } from '../../../backend/shared/cloud/http';
import { cloudUrlRefusal, normalizeCloudUrl, type CloudEndpointCandidate } from '@workspace/hub-contract/remote';
import type { RemoteHubManagerOptions } from './types';

export function cloudRouteId(session: CloudSession, hubId: string) {
  return (
    'rtc-' +
    createHash('sha256')
      .update(JSON.stringify([session.url, session.user.id, hubId]))
      .digest('hex')
      .slice(0, 40)
  );
}

export interface CloudKey {
  route: string;
  deviceId: string;
  pairingId: string;
  hubKey: string;
  secret: string;
  endpoints: readonly CloudEndpointCandidate[];
}

export class CloudStore {
  private readonly o: RemoteHubManagerOptions;
  private prepared?: Promise<boolean>;

  constructor(opts: RemoteHubManagerOptions) {
    this.o = opts;
  }

  async prepare() {
    this.prepared ??= this.o.prepareKeychain ? this.o.prepareKeychain().then((p) => p.use) : Promise.resolve(true);
    if (!(await this.prepared)) throw new CloudApiError(503, 'keychain_unavailable');
    this.requireEncryption();
  }

  private requireEncryption() {
    const safe = this.o.safeStorage;
    if (!safe.isEncryptionAvailable() || (process.platform === 'linux' && safe.getSelectedStorageBackend?.() === 'basic_text'))
      throw new CloudApiError(503, 'keychain_unavailable');
  }

  private file(id: string) {
    if (id !== 'account' && !/^rtc-[0-9a-f]{40}$/.test(id)) throw new CloudApiError(409, 'pairing_changed');
    return join(this.o.userDataDir, 'cloud-' + id + '.bin');
  }

  private async load<T>(id: string) {
    try {
      const { data } = read(this.file(id), { private: true, maxBytes: 256 << 10 });
      if (!data) return;
      await this.prepare();
      return JSON.parse(this.o.safeStorage.decryptString(data)) as T;
    } catch {
      throw new CloudApiError(503, 'keychain_unavailable');
    }
  }

  async account() {
    const value = await this.load<CloudSession>('account');
    if (
      value &&
      (!value.url ||
        cloudUrlRefusal(value.url) ||
        value.url !== normalizeCloudUrl(value.url) ||
        !value.token ||
        !value.user?.id ||
        !value.user.username)
    )
      throw new CloudApiError(409, 'cloud_auth_expired');
    return value;
  }

  async device(id: string, hubKey: string) {
    const value = await this.load<CloudKey>(id);
    if (
      !value ||
      value.route !== id ||
      value.hubKey !== hubKey ||
      !value.deviceId ||
      !value.pairingId ||
      !Array.isArray(value.endpoints) ||
      !/^[0-9a-f]{64}$/.test(value.secret)
    )
      throw new CloudApiError(409, 'pairing_changed');
    const privateKey = new Uint8Array(Buffer.from(value.secret, 'hex'));
    return {
      deviceId: value.deviceId,
      pairingId: value.pairingId,
      endpoints: value.endpoints,
      keyPair: { privateKey, publicKey: x25519PublicFromPrivate(privateKey) },
    };
  }

  save(id: string, secret: CloudSession | CloudKey) {
    this.requireEncryption();
    const encrypted = this.o.safeStorage.encryptString(JSON.stringify(secret));
    if (!encrypted.length || encrypted.length > 256 << 10) throw new CloudApiError(409, 'cloud_credentials_save');
    write(this.file(id), encrypted, { private: true, preserveDirectoryMode: true });
  }

  remove(id: string) {
    remove(this.file(id), { private: true });
  }
}
