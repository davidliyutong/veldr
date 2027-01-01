import semver from 'semver';
import roots from '../../spec/plugin-roots.json';
import { agentSigner, releaseSigner } from './plugin-signer.ts';
import {
  authenticateRegistry,
  assertFresh,
  verifyRoots,
  registryLimit,
  registryLifetime,
  registryMessage,
  revoked,
} from '../shared/plugins/trust.ts';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packageIds, distributedIds } from '../hosts/common/distributions.ts';
import { shippedArchive } from '../hosts/bun/distributions.ts';
import { checkModule } from '../hosts/bun/plugin-build.ts';
import { readPackage } from '../shared/plugins/archive.ts';
import { registrySchema, type Registry } from '../shared/plugins/registry.ts';
import { describePackage } from '../kernel/plugins/packages/management.ts';

const { PLUGIN_SIGNING_KEY, RELEASE_URL } = process.env;
const args = process.argv.slice(2);
const agent = args[0] === '--agent';
if (agent) args.shift();
if (args.length > 1 || !RELEASE_URL || (!agent && !PLUGIN_SIGNING_KEY))
  throw Error('expected release URL and a release signing key or --agent');
const [prior] = args;
// A release must extend the root history actually published to users.
// A compromised index cannot choose which key authenticates its history.
const previousRoots = prior
  ? await verifyRoots(JSON.parse(readFileSync(join(prior, 'roots.json'), 'utf8')), await verifyRoots(roots.slice(0, 1)))
  : undefined;
const trust = await verifyRoots(roots, previousRoots);
assertFresh(trust);
const key = agent ? await agentSigner(trust.root.release) : await releaseSigner(PLUGIN_SIGNING_KEY!);
if (key.publicKey.toString('base64') !== trust.root.release) throw Error('signing key is not the authorized plugin release key');
const out = 'dist/registry';
mkdirSync(out, { recursive: true });
const sums: string[] = [];
mkdirSync('dist/plugins', { recursive: true });
const issued = Math.floor(Date.now() / 1000);
const registry: Registry = {
  schemaVersion: 2,
  rootVersion: trust.root.version,
  version: issued,
  issued,
  expires: Math.min(issued + registryLifetime, Date.parse(trust.root.expires) / 1000),
  plugins: [],
};
let history: Registry['plugins'] = [];
// An expired index can supply immutable release history, never runtime authorization.
if (prior && previousRoots && !trust.revokedKeys.has(previousRoots.signer)) {
  const raw = readFileSync(join(prior, 'registry.json'));
  const sig = readFileSync(join(prior, 'registry.sig'));
  const previous = (await authenticateRegistry(raw, sig, previousRoots)).doc;
  if (previous.rootVersion === trust.root.version) registry.version = Math.max(issued, previous.version + 1);
  history = previous.plugins.filter((p) => packageIds.includes(p.id));
  registry.plugins = history.filter((p) => p.signer === trust.signer && !revoked(trust, p));
}
for (const id of packageIds) {
  const bytes = await shippedArchive(id, key, { nativeDir: 'dist/native', requireAllNative: true, requireNativeSums: true });
  const dist = await readPackage(bytes, checkModule);
  if (dist.manifest.id !== id) throw Error('wrong plugin: ' + id);
  const preview = describePackage(dist);
  if (distributedIds.includes(id)) {
    writeFileSync(join('dist/plugins', id + '.zip'), bytes);
    sums.push(preview.digest + '  ' + id + '.zip');
  }
  if (!preview.signer) throw Error('unsigned registry package: ' + id);
  const name = id + '-' + preview.version + '.zip';
  const old = history.find((p) => p.id === id && p.version === preview.version);
  if (old && old.digest !== preview.digest) throw Error('bump plugin version: ' + id);
  if (revoked(trust, preview)) throw Error('revoked plugin ZIP: ' + id);
  if (old) continue;
  if (history.some((p) => p.id === id && !semver.gt(preview.version, p.version))) throw Error('non-increasing version: ' + id);
  writeFileSync(join(out, name), bytes);
  registry.plugins.unshift({
    ...preview,
    signer: preview.signer,
    category: dist.manifest.category,
    description: dist.manifest.description,
    engines: dist.manifest.engines,
    size: bytes.length,
    url: RELEASE_URL + '/' + name,
  });
}
registry.plugins.sort((a, b) => a.id.localeCompare(b.id) || semver.rcompare(a.version, b.version));
const bytes = Buffer.from(JSON.stringify(registrySchema.parse(registry)));
if (bytes.length > registryLimit) throw Error('registry exceeds host limit');
const signature = await key.sign(Buffer.from(registryMessage(bytes)));
await authenticateRegistry(bytes, signature, trust);
writeFileSync(join(out, 'roots.json'), JSON.stringify(trust.chain));
writeFileSync(join(out, 'registry.json'), bytes);
writeFileSync(join(out, 'registry.sig'), signature);
writeFileSync('dist/plugins/SHA256SUMS', sums.join('\n') + '\n');
