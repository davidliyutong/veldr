// Only this offline command performs a root signing operation. The public
// proposal can travel between custodians, each with their own SSH agent.
import { parseArgs } from 'node:util';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { assertFresh, keyId, rootMessage, rootSchema, verifyRoots } from '#shared/plugins/trust.ts';
import { agentSigner } from './plugin-signer.ts';

const usage = `bun backend/scripts/plugin-root.ts status
  public SSH_FINGERPRINT
  draft FILE --expires YYYY-MM-DD [--release PUBLIC_KEY] [--revoke-key SHA256] [--revoke-zip SHA256] [--revoke-version ID@VERSION]
    [--root PUBLIC_KEY ... --threshold N]
  sign FILE [--key SSH_FINGERPRINT]
  apply FILE
PUBLIC_KEY is base64 Ed25519 SPKI, SHA256 is lowercase hex. SSH fingerprints start with SHA256:.`;
const { positionals, values } = parseArgs({
  allowPositionals: true,
  strict: true,
  options: {
    expires: { type: 'string' },
    release: { type: 'string' },
    root: { type: 'string', multiple: true },
    threshold: { type: 'string' },
    key: { type: 'string' },
    'revoke-key': { type: 'string', multiple: true },
    'revoke-zip': { type: 'string', multiple: true },
    'revoke-version': { type: 'string', multiple: true },
    help: { type: 'boolean' },
  },
});
const [action, file] = positionals;
const path = join(REPO_ROOT, 'spec/plugin-roots.json');
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
const json = (data: unknown) => JSON.stringify(data, null, 2) + '\n';
const current = await verifyRoots(read(path));
const { root } = current;
if (values.help) console.log(usage);
else if (action === 'status') {
  console.log(
    json({
      version: root.version,
      expires: root.expires,
      threshold: root.threshold,
      roots: await Promise.all(root.keys.map(keyId)),
      release: current.signer,
      revokedKeys: root.revokedKeys,
      revokedDigests: root.revokedDigests,
      revokedVersions: root.revokedVersions ?? [],
    }),
  );
} else if (!file || positionals.length !== 2) throw Error(usage);
else if (action === 'public') {
  const pub = (await agentSigner(file)).publicKey.toString('base64');
  console.log(json({ publicKey: pub, keyId: await keyId(pub) }));
} else if (action === 'draft') {
  if (!values.expires) throw Error(usage);
  const signed = rootSchema.parse({
    ...root,
    version: root.version + 1,
    expires: values.expires + 'T00:00:00Z',
    keys: values.root ?? root.keys,
    threshold: values.threshold === undefined ? root.threshold : Number(values.threshold),
    release: values.release ?? root.release,
    revokedKeys: [...root.revokedKeys, ...(values['revoke-key'] ?? [])],
    revokedDigests: [...root.revokedDigests, ...(values['revoke-zip'] ?? [])],
    revokedVersions: [...(root.revokedVersions ?? []), ...(values['revoke-version'] ?? [])],
  });
  writeFileSync(file, json({ signed, signatures: [] }), { flag: 'wx' });
} else if (action === 'sign' || action === 'apply') {
  const envelope = read(file);
  const signed = rootSchema.parse(envelope.signed);
  if (signed.version !== root.version + 1 || Date.parse(signed.expires) <= Date.now())
    throw Error('expected the next, unexpired plugin root');
  if (action === 'sign') {
    const name = values.key ?? (root.keys.length === 1 ? root.keys[0] : undefined);
    if (!name) throw Error('specify the root key with --key');
    const signer = await agentSigner(name);
    const key = signer.publicKey.toString('base64');
    if (![...root.keys, ...signed.keys].includes(key)) throw Error('not a root key');
    if (envelope.signatures.some((s: { key: string }) => s.key === key)) throw Error('already signed by this key');
    console.log(json(signed));
    const signature = (await signer.sign(Buffer.from(rootMessage(signed)))).toString('base64');
    writeFileSync(file, json({ signed, signatures: [...envelope.signatures, { key, signature }] }));
  } else {
    const next = await verifyRoots([...current.chain, envelope], current);
    assertFresh(next);
    writeFileSync(path, json(next.chain));
    console.log('Verified and appended plugin root ' + signed.version);
  }
} else throw Error(usage);
