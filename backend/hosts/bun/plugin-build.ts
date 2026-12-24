import { createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { publicBytes, signatureFile, signPlugin } from '#shared/plugins/signing.ts';
import { workbenchExports, workbenchLibraries } from './workbench-exports.ts';
import { workbenchBuild } from './workbench-build.ts';
import { isBuiltin } from 'node:module';
import { join, relative, isAbsolute, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { ZipFile } from 'yazl';
import { readRegular } from '#shared/host/regular.ts';
import { nativeDevDir } from '#shared/lib/nativedev.ts';
import { REPO_ROOT } from '#shared/lib/repo.ts';
import { PackageFailure } from '#kernel/plugins/packages/management.ts';
import { MAX_MANIFEST, MAX_MODULE, MAX_NATIVE_MODULE, digest, readPackage, type CheckModule } from '#shared/plugins/archive.ts';
import { nativePlatformsFor, pluginNativeFile, pluginNativeZipPath, type NativePlatform } from '#shared/plugins/native.ts';
import { sides, sourceManifest, modulePath, type PackageManifest } from '#shared/plugins/package.ts';

export interface PackPluginOptions {
  /** Directory containing prebuilt `<id>-<platform>.node` binaries (and optional
   * `SHA256SUMS`). Pass `null` to skip packing native binaries (for source
   * host builds without `--native`). */
  readonly nativeDir?: string | null;
  /** Require at least one native addon to be packed when `native` is declared. */
  readonly requireNative?: boolean;
  /** Require every platform declared by `native.targets` to be present. */
  readonly requireAllNative?: boolean;
  /** Require `SHA256SUMS` in the native directory and verify every binary against it. */
  readonly requireNativeSums?: boolean;
}

function isInRepoPlugin(dir: string): boolean {
  try {
    const pluginsRoot = realpathSync(join(REPO_ROOT, 'plugins'));
    const realDir = realpathSync(dir);
    const rel = relative(pluginsRoot, realDir);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  } catch {
    return false;
  }
}

const SUM_LINE = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/;

function readSumsOptional(dir: string, required: boolean): Map<string, string> | undefined {
  const sumsPath = join(dir, 'SHA256SUMS');
  if (!existsSync(sumsPath)) {
    if (required) throw Error(`${sumsPath} is missing; run 'native/build.sh release'`);
    return undefined;
  }
  const sums = new Map<string, string>();
  for (const line of readFileSync(sumsPath, 'utf8').split('\n')) {
    if (line === '') continue;
    const m = SUM_LINE.exec(line);
    if (!m) throw Error(`${sumsPath}: malformed line "${line}"`);
    sums.set(m[2]!, m[1]!);
  }
  return sums;
}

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

export async function packPlugin(directory: string, signingKey?: KeyObject, packOpts?: PackPluginOptions) {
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
  if (source.native && packOpts?.nativeDir !== null) {
    const localDist = join(root, source.native.rust, 'dist');
    const explicit = packOpts?.nativeDir !== undefined;
    const dir = explicit
      ? resolve(packOpts.nativeDir!)
      : existsSync(localDist)
        ? localDist
        : isInRepoPlugin(root)
          ? nativeDevDir()
          : undefined;
    if (dir && existsSync(dir)) {
      const sums = readSumsOptional(dir, !!packOpts?.requireNativeSums);
      const nativeArtifacts: Partial<Record<NativePlatform, { path: string; integrity: string; size: number }>> = {};
      for (const platform of nativePlatformsFor(source.native.targets)) {
        const filename = pluginNativeFile(source.id, platform);
        const bin = await readRegular(join(dir, filename), MAX_NATIVE_MODULE, { noFollow: true });
        if (!bin) {
          if (packOpts?.requireAllNative) throw Error(`missing native addon ${filename} in ${dir}; run 'native/build.sh release'`);
          continue;
        }
        const sha = digest(bin);
        if (sums) {
          const want = sums.get(filename);
          if (!want && packOpts?.requireNativeSums) throw Error(`${join(dir, 'SHA256SUMS')} does not list ${filename}`);
          if (want && want !== sha) throw Error(`${join(dir, filename)} does not match ${join(dir, 'SHA256SUMS')}`);
        }
        const zipPath = pluginNativeZipPath(source.id, platform);
        nativeArtifacts[platform] = { path: zipPath, integrity: sha, size: bin.length };
        zip.addBuffer(bin, zipPath, { ...options, mode: 0o100755 });
      }
      if (Object.keys(nativeArtifacts).length > 0) {
        manifest.nativeArtifacts = nativeArtifacts;
      } else if (explicit || existsSync(localDist) || packOpts?.requireNative || packOpts?.requireAllNative) {
        throw Error(`no native addons found for ${source.id} in ${dir}`);
      }
    } else if (explicit || packOpts?.requireNative || packOpts?.requireAllNative) {
      throw Error(`native addon directory not found for ${source.id}: ${dir ?? localDist}`);
    }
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
