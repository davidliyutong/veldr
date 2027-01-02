import { createHash, createPrivateKey, createPublicKey, verify } from 'node:crypto';
import { OpenSSHAgent, utils, type ParsedKey } from 'ssh2';

import { readRegular } from '#shared/host/regular.ts';
import { signerOf, type PluginSigner } from '#shared/plugins/signing.ts';

// Match the public key, never the agent's mutable display name. The agent
// only receives a domain-separated signing request, never a private key.
export async function agentSigner(publicKey: string): Promise<PluginSigner> {
  const socket = process.env.SSH_AUTH_SOCK;
  if (!socket) throw Error('Set SSH_AUTH_SOCK to the signing agent');
  const agent = new OpenSSHAgent(socket);
  const keys = await new Promise<ParsedKey[]>((resolve, reject) =>
    agent.getIdentities((err, keys) => (err ? reject(err) : resolve((keys ?? []).filter((k): k is ParsedKey => 'getPublicSSH' in k)))),
  );
  const key = keys.find(
    (key) =>
      key.type === 'ssh-ed25519' &&
      ('SHA256:' + createHash('sha256').update(key.getPublicSSH()).digest('base64').replace(/=+$/, '') === publicKey ||
        createPublicKey(key.getPublicPEM()).export({ type: 'spki', format: 'der' }).toString('base64') === publicKey),
  );
  if (!key) throw Error('The requested Ed25519 key is not in the agent');
  const pub = createPublicKey(key.getPublicPEM());
  return {
    publicKey: pub.export({ type: 'spki', format: 'der' }),
    sign(data: Buffer): Promise<Buffer> {
      return new Promise((resolve, reject) =>
        agent.sign(key, data, (err, sig) => {
          if (err) return reject(err);
          if (!sig || sig.length !== 64 || !verify(null, data, pub, sig)) return reject(Error('invalid agent signature'));
          resolve(sig);
        }),
      );
    },
  };
}

// The protected release environment may supply a PKCS#8 PEM or the
// unencrypted OpenSSH Ed25519 representation used by SSH key vaults.
export async function releaseSigner(path: string): Promise<PluginSigner> {
  const bytes = await readRegular(path, 8192, { noFollow: true, uid: process.getuid?.() });
  if (!bytes) throw Error('missing release key');
  try {
    if (!bytes.includes('BEGIN OPENSSH PRIVATE KEY')) return signerOf(createPrivateKey(bytes));
    const key = utils.parseKey(bytes);
    if (key instanceof Error || Array.isArray(key) || key.type !== 'ssh-ed25519' || !key.isPrivateKey())
      throw Error('expected one Ed25519 private key');
    return signerOf(createPrivateKey(key.getPrivatePEM()));
  } finally {
    bytes.fill(0);
  }
}
