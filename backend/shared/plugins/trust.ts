// Shared by the Hub, the release tooling and the site Worker. Sign the
// fixed-order projection of a root, and the exact published index bytes.
import { z } from 'zod';
import { registrySchema, version } from './registry.ts';
import { pluginId } from './manifest.ts';

export const rootsLimit = 1 << 20;
export const registryLimit = 2 << 20;
export const registryLifetime = 90 * 86400;
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const unique = (values: string[]) => new Set(values).size === values.length;
const publicKey = z
  .string()
  .regex(/^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/)
  .refine((s) => btoa(atob(s)) === s);
const signedRoot = z
  .strictObject({
    type: z.literal('plugin-root'),
    version: z.int().positive(),
    expires: z.iso.datetime({ precision: 0 }),
    keys: z.array(publicKey).min(1).max(16).refine(unique),
    threshold: z.int().positive().max(16),
    release: publicKey,
    revokedKeys: z.array(hash).max(1024).refine(unique),
    revokedDigests: z.array(hash).max(4096).refine(unique),
    revokedVersions: z
      .array(
        z
          .string()
          .max(193)
          .refine((s) => {
            const [id, v, extra] = s.split('@');
            return extra === undefined && pluginId.safeParse(id).success && version.safeParse(v).success;
          }, 'expected ID@VERSION'),
      )
      .max(4096)
      .refine(unique)
      .optional(),
  })
  .refine((r) => r.threshold <= r.keys.length && !r.keys.includes(r.release), 'invalid root policy');
const envelope = z.strictObject({
  signed: signedRoot,
  signatures: z
    .array(z.strictObject({ key: publicKey, signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/) }))
    .min(1)
    .max(32),
});
export const rootSchema = signedRoot;
export type Root = z.output<typeof signedRoot>;
export type RootChain = z.output<typeof envelope>[];
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const encode = (s: string) => new TextEncoder().encode(s);
export const rootMessage = (value: unknown) => encode('plugin-root-v1\0' + JSON.stringify(signedRoot.parse(value)));
export function registryMessage(raw: Uint8Array) {
  const prefix = encode('plugin-registry-v2\0');
  const message = new Uint8Array(prefix.length + raw.length);
  message.set(prefix);
  message.set(raw, prefix.length);
  return message;
}
export async function sha256(data: Uint8Array) {
  const hash = await crypto.subtle.digest('SHA-256', new Uint8Array(data));
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
}
export const keyId = (key: string) => sha256(bytes(key));
async function verify(key: string, message: Uint8Array, signature: Uint8Array) {
  const publicKey = await crypto.subtle.importKey('spki', bytes(key), 'Ed25519', false, ['verify']);
  return crypto.subtle.verify('Ed25519', publicKey, new Uint8Array(signature), new Uint8Array(message));
}

export interface Trust {
  chain: RootChain;
  root: Root;
  signer: string;
  publishers: ReadonlySet<string>;
  revokedKeys: ReadonlySet<string>;
  revokedDigests: ReadonlySet<string>;
  revokedVersions: ReadonlySet<string>;
  rootKeys: ReadonlySet<string>;
}
export interface ReleaseIdentity {
  signer?: string | null;
  digest: string;
  id?: string;
  version?: string | null;
  manifest?: { id: string; version: string };
}
export function revoked(trust: Trust, p: ReleaseIdentity) {
  const { id, version } = p.manifest ?? p;
  return (
    (!!p.signer && (trust.revokedKeys.has(p.signer) || trust.rootKeys.has(p.signer))) ||
    trust.revokedDigests.has(p.digest) ||
    (!!id && !!version && trust.revokedVersions.has(id + '@' + version))
  );
}
export function assertFresh(trust: Trust, now = Date.now()) {
  if (Date.parse(trust.root.expires) <= now) throw Error('expired plugin root');
}

// The first root comes exclusively from the build. A network or stored
// chain must extend that exact history. Expired intermediates can still
// authenticate a successor, but cannot authorize new package downloads.
export async function verifyRoots(input: unknown, previous?: Trust): Promise<Trust> {
  const chain = z.array(envelope).min(1).max(256).parse(input);
  if (encode(JSON.stringify(chain)).length > rootsLimit) throw Error('plugin root history too large');
  if (previous && previous.chain.some(({ signed }, i) => JSON.stringify(chain[i]?.signed) !== JSON.stringify(signed)))
    throw Error('plugin root rollback or fork');
  const publishers = new Set<string>();
  const rootKeys = new Set<string>();
  const retired = new Set<string>();
  let last: Root | undefined;
  for (const { signed, signatures } of chain) {
    if (signed.version !== (last?.version ?? 0) + 1) throw Error('nonsequential plugin root');
    const allowed = new Set([...signed.keys, ...(last?.keys ?? [])]);
    const valid = new Set<string>();
    const message = rootMessage(signed);
    for (const { key, signature } of signatures) {
      if (!allowed.has(key) || valid.has(key) || !(await verify(key, message, bytes(signature))))
        throw Error('invalid plugin root signature');
      valid.add(key);
    }
    for (const role of last ? [last, signed] : [signed]) {
      if (role.keys.filter((key) => valid.has(key)).length < role.threshold) throw Error('plugin root threshold not met');
    }
    if (
      last &&
      (last.revokedKeys.some((k) => !signed.revokedKeys.includes(k)) ||
        last.revokedDigests.some((d) => !signed.revokedDigests.includes(d)) ||
        last.revokedVersions?.some((v) => !signed.revokedVersions?.includes(v)))
    )
      throw Error('cannot undo a plugin revocation');
    if (last && last.release !== signed.release) retired.add(last.release);
    for (const key of last?.keys ?? []) if (!signed.keys.includes(key)) retired.add(key);
    const ids = await Promise.all([...signed.keys, signed.release].map(keyId));
    const signer = ids.pop()!;
    if (
      ids.some((id) => publishers.has(id)) ||
      rootKeys.has(signer) ||
      [...signed.keys, signed.release].some((k) => retired.has(k)) ||
      [...ids, signer].some((id) => signed.revokedKeys.includes(id))
    )
      throw Error('retired, revoked or reused plugin key');
    for (const id of ids) rootKeys.add(id);
    publishers.add(signer);
    last = signed;
  }
  const root = last!;
  return {
    chain,
    root,
    signer: await keyId(root.release),
    publishers,
    revokedKeys: new Set(root.revokedKeys),
    rootKeys,
    revokedDigests: new Set(root.revokedDigests),
    revokedVersions: new Set(root.revokedVersions),
  };
}

export interface Checkpoint {
  rootVersion: number;
  version: number;
  digest: string;
}
// A single signed index is the snapshot of all targets. Its sequence
// belongs to a root epoch, so a compromised online key cannot freeze its
// successor by issuing an enormous version.
export async function authenticateRegistry(raw: Uint8Array, signature: Uint8Array, trust: Trust, prior?: Checkpoint, now = Date.now()) {
  if (raw.length > registryLimit || signature.length !== 64 || !(await verify(trust.root.release, registryMessage(raw), signature)))
    throw Error('invalid registry signature');
  const doc = registrySchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)));
  if (doc.rootVersion !== trust.root.version) throw Error('wrong registry root');
  if (doc.expires <= doc.issued || doc.expires - doc.issued > registryLifetime || doc.issued > Math.floor(now / 1000) + 300)
    throw Error('invalid registry lifetime');
  const digest = await sha256(raw);
  const { rootVersion, version } = doc;
  if (
    prior &&
    (prior.rootVersion > rootVersion ||
      (prior.rootVersion === rootVersion && (prior.version > version || (prior.version === version && prior.digest !== digest))))
  )
    throw Error('registry rollback or fork');
  const versions = new Set<string>();
  for (const entry of doc.plugins) {
    const label = entry.id + '@' + entry.version;
    if (entry.signer !== trust.signer || revoked(trust, entry) || versions.has(label)) throw Error('unauthorized registry target');
    versions.add(label);
  }
  return { doc, checkpoint: { rootVersion, version, digest }, expires: Math.min(doc.expires * 1000, Date.parse(trust.root.expires)) };
}
