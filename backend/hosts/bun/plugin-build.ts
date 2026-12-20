import { createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { publicBytes, signatureFile, signPlugin } from '#shared/plugins/signing.ts';
import { workbenchExports, workbenchLibraries } from './workbench-exports.ts';
import { workbenchBuild } from './workbench-build.ts';
import { realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { join, relative, isAbsolute } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { ZipFile } from 'yazl';
import { readRegular } from '#shared/host/regular.ts';
import { PackageFailure } from '#kernel/plugins/packages/management.ts';
import { MAX_MANIFEST, MAX_MODULE, digest, readPackage, type CheckModule } from '#shared/plugins/archive.ts';
import { sides, sourceManifest, modulePath, type PackageManifest } from '#shared/plugins/package.ts';

/** Parse without importing. The installer and each startup independently
 * check the packed modules, even when another build tool made the archive. */
export const checkModule: CheckModule = (side, source, manifest) => {
  const incompatible = (message: string) => new PackageFailure('incompatible', manifest.id + ': ' + message);
  if (side === 'ui') {
    for (const key of manifest.imports ?? []) if (!workbenchExports.has(key)) throw incompatible('unknown workbench export: ' + key);
    for (const key of manifest.libraries ?? []) if (!workbenchLibraries.has(key)) throw incompatible('unknown workbench library: ' + key);
  }
  const web = side === 'extension' || side === 'ui';
  function exportsFor() {
    if (!manifest.api) return [side === 'machine' || side === 'extension' ? 'actions' : 'activate'];
    if (side === 'extension') return ['connect'];
    if (side !== 'ui') return ['createPlugin'];
    if (manifest.panel) return ['panelIcon', 'loadPanel'];
    if (manifest.ui === 'lazy') return ['manifest', 'loadPlugin'];
    if (manifest.ui === 'resident' || manifest.ui === 'settings') return ['install'];
    return ['plugin'];
  }
  const module = new Bun.Transpiler({ loader: 'js', target: web ? 'browser' : 'bun' }).scan(source);
  for (const key of exportsFor()) {
    if (module.exports.includes(key)) continue;
    const message = side + ' must export ' + key;
    throw manifest.api ? incompatible(message) : Error(message);
  }
  for (const { path } of module.imports) {
    if (web || !(isBuiltin(path) || path === 'bun' || path.startsWith('bun:'))) throw Error('unbundled import in ' + side + ': ' + path);
  }
};

export function generateSigningKey(file: string) {
  const { privateKey } = generateKeyPairSync('ed25519');
  writeFileSync(file, privateKey.export({ format: 'pem', type: 'pkcs8' }), { flag: 'wx', mode: 0o600 });
  return { path: file, signer: digest(publicBytes(privateKey)) };
}

export async function openSigningKey(path: string) {
  const bytes = await readRegular(path, 8192, { noFollow: true, uid: process.getuid?.() });
  if (!bytes) throw Error('plugin signing key not found');
  try {
    const key = createPrivateKey(bytes);
    publicBytes(key);
    return key;
  } finally {
    bytes.fill(0);
  }
}

export async function packPlugin(directory: string, signingKey?: KeyObject) {
  const root = realpathSync(directory);
  const data = await readRegular(join(root, 'manifest.json'), MAX_MANIFEST, { noFollow: true });
  if (!data) throw Error('missing manifest.json');
  const source = sourceManifest.parse(JSON.parse(data.toString()));
  const imports = new Set<string>();
  // Preinstallation belongs to the application's catalog, never to the downloaded ZIP.
  const { defaultInstall: _, ...release } = source;
  const manifest: PackageManifest = { ...release, format: 1, entrypoints: {}, integrity: {} };
  const zip = new ZipFile();
  // Fixed DOS timestamps avoid build time and timezone differences.
  const options = { mtime: new Date(2000, 0, 1), mode: 0o100600, forceDosTimestamp: true };
  for (const side of sides) {
    const entry = source.entrypoints[side];
    if (!entry) continue;
    const path = realpathSync(join(root, entry));
    const local = relative(root, path);
    if (isAbsolute(local) || local.startsWith('..')) throw Error('entry outside plugin: ' + entry);
    const build = await Bun.build({
      root,
      entrypoints: [path],
      target: side === 'hub' || side === 'machine' ? 'bun' : 'browser',
      format: 'esm',
      minify: { whitespace: true },
      packages: 'bundle',
      throw: false,
      ...(source.api && {
        plugins: [workbenchBuild(side, path, imports, release)],
        define: { 'import.meta.hot': 'false', 'process.env.NODE_ENV': '"production"' },
      }),
    });
    if (!build.success) throw Error(build.logs.map(String).join('\n'));
    const scripts = build.outputs.filter((f) => f.kind === 'entry-point' && f.path.endsWith('.js'));
    const styles = build.outputs.filter((f) => f.path.endsWith('.css'));
    if (
      scripts.length !== 1 ||
      (!(source.api && side === 'ui') && styles.length) ||
      scripts.length + styles.length !== build.outputs.length
    )
      throw Error(side + ' must build one self-contained JS module: ' + build.outputs.map((f) => f.path));
    let bytes = Buffer.from(await scripts[0].arrayBuffer());
    if (styles.length) {
      const css = (await Promise.all(styles.map((f) => f.text()))).join('\n');
      bytes = Buffer.concat([bytes, Buffer.from('\nexport const stylesheet=' + JSON.stringify(css) + ';')]);
    }
    if (bytes.length > MAX_MODULE) throw Error(side + ' exceeds the module size limit');
    manifest.entrypoints[side] = modulePath(side);
    manifest.integrity[side] = digest(bytes);
    zip.addBuffer(bytes, modulePath(side), options);
  }
  if (imports.size) manifest.imports = [...imports].sort();
  if (signingKey) manifest.signingKey = publicBytes(signingKey).toString('base64');
  const raw = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  zip.addBuffer(raw, 'manifest.json', options);
  if (signingKey) zip.addBuffer(signPlugin(raw, signingKey), signatureFile, { ...options, compress: false });
  const output = buffer(zip.outputStream);
  zip.end();
  const bytes = await output;
  await readPackage(bytes, checkModule);
  return { manifest, bytes };
}
