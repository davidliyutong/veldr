// @state hub-identity | Hub state directory | missing or invalid identity file | create only when absent, fail on invalid data | never regenerate an unreadable identity automatically | Hub static key pair
import { randomBytes } from 'node:crypto';
import { readPrivateJson, write } from '#shared/host/userfile.ts';
import { z } from 'zod';
export { normalizeX25519Pubkey } from '../../../packages/hub-contract/src/pairing.ts';
import { generateX25519KeyPair, x25519PublicFromPrivate, type X25519KeyPair } from '#shared/proto/hublink/crypto.ts';

const HEX_64_RE = /^[0-9a-fA-F]{64}$/;
const HUB_ID_RE = /^[a-z0-9][a-z0-9-]{7,62}$/;
export interface HubIdentity {
  /** Stable random identifier safe for DNS labels (`https://<hubId>.hub.<slug>.localhost`) and partitions. */
  readonly hubId: string;
  /** Backend's X25519 static keypair used for Noise_IK_25519_ChaChaPoly_BLAKE2s. */
  readonly staticKeyPair: X25519KeyPair;
  /** 64-character lowercase hex encoding of `staticKeyPair.publicKey`. */
  readonly publicKeyHex: string;
  /** Epoch milliseconds when this identity was generated. */
  readonly createdAt: number;
}

const persistedIdentity = z.object({
  version: z.literal(1),
  hubId: z.string().regex(HUB_ID_RE),
  privateKey: z.string().regex(HEX_64_RE),
  publicKey: z.string().regex(HEX_64_RE),
  createdAt: z.number().catch(() => Date.now()),
});
type PersistedIdentity = z.output<typeof persistedIdentity>;

/** Creates an ephemeral in-memory HubIdentity (for hubs without persistent state). */
export function ephemeralHubIdentity(now: number = Date.now()): HubIdentity {
  const hubId = randomBytes(16).toString('hex');
  const staticKeyPair = generateX25519KeyPair();
  return {
    hubId,
    staticKeyPair,
    publicKeyHex: Buffer.from(staticKeyPair.publicKey).toString('hex'),
    createdAt: now,
  };
}

function parsePersisted(raw: unknown, path: string): HubIdentity {
  const result = persistedIdentity.safeParse(raw);
  if (!result.success) throw new Error(`${path}: invalid ${String(result.error.issues[0]?.path[0] ?? 'identity')}`);
  const d = result.data;
  const privateKey = new Uint8Array(Buffer.from(d.privateKey, 'hex'));
  const derivedPub = x25519PublicFromPrivate(privateKey);
  const derivedHex = Buffer.from(derivedPub).toString('hex');
  if (derivedHex !== d.publicKey.toLowerCase()) {
    throw new Error(`${path}: publicKey does not match privateKey`);
  }
  return {
    hubId: d.hubId,
    staticKeyPair: { privateKey, publicKey: derivedPub },
    publicKeyHex: derivedHex,
    createdAt: d.createdAt,
  };
}

/** Loads the persisted HubIdentity from `filePath`, or generates and persists a
 * new one atomically with mode 0600 when missing. Refuses symlinks. */
export function loadOrCreateHubIdentity(filePath: string, now: () => number = () => Date.now()): HubIdentity {
  if (!filePath) return ephemeralHubIdentity(now());
  const raw = readPrivateJson(filePath);
  if (raw !== undefined) return parsePersisted(raw, filePath);
  const id = ephemeralHubIdentity(now());
  const persisted: PersistedIdentity = {
    version: 1,
    hubId: id.hubId,
    privateKey: Buffer.from(id.staticKeyPair.privateKey).toString('hex'),
    publicKey: id.publicKeyHex,
    createdAt: id.createdAt,
  };
  try {
    write(filePath, JSON.stringify(persisted, null, 2) + '\n', { mode: 'create', private: true });
    return id;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    // A simultaneous first start must adopt the winner's identity.
    return parsePersisted(readPrivateJson(filePath), filePath);
  }
}
