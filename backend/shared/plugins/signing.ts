import { createHash, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';

export const signatureFile = 'signature.ed25519';
export const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

// Domain separation keeps a plugin signature distinct from other signed
// documents. The exact manifest bytes bind every declared executable digest.
export const pluginMessage = (raw: Buffer) => Buffer.concat([Buffer.from('plugin-zip-v1\0'), raw]);

export function publicBytes(privateKey: KeyObject) {
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') throw Error('expected an Ed25519 private key');
  return createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
}

export interface PluginSigner {
  publicKey: Buffer;
  sign(data: Buffer): Promise<Buffer>;
}
export function signerOf(key: KeyObject | PluginSigner): PluginSigner {
  if ('publicKey' in key) return key;
  return { publicKey: publicBytes(key), sign: async (data) => sign(null, data, key) };
}

export function signPlugin(raw: Buffer, privateKey: KeyObject) {
  return sign(null, pluginMessage(raw), privateKey);
}

export class InvalidPluginSignature extends Error {
  constructor() {
    super('invalid plugin signature');
  }
}

/** Return the fingerprint of the verified key. Only the installer can
 * decide whether the user trusts this key for this particular ID. */
export function verifyPlugin(raw: Buffer, encoded?: unknown, signature?: Buffer) {
  if (encoded === undefined && !signature) return;
  if (typeof encoded !== 'string' || !encoded || signature?.length !== 64) throw new InvalidPluginSignature();
  try {
    const bytes = Buffer.from(encoded, 'base64');
    const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
    if (
      key.asymmetricKeyType === 'ed25519' &&
      key.export({ format: 'der', type: 'spki' }).toString('base64') === encoded &&
      verify(null, pluginMessage(raw), key, signature)
    )
      return digest(bytes);
  } catch {
    // Invalid key material has a single public failure mode.
  }
  throw new InvalidPluginSignature();
}
