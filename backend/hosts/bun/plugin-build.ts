import { createPrivateKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { publicBytes, signatureFile, pluginMessage, signerOf, type PluginSigner } from '#shared/plugins/signing.ts';
import { workbenchExports, workbenchLibraries } from './workbench-exports.ts';
import { workbenchBuild } from './workbench-build.ts';
import { iconSource } from './workbench-icons.ts';
import { isBuiltin } from 'node:module';
import { dirname, extname, join, relative, isAbsolute, resolve } from 'node:path';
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
  readonly e2e?: boolean;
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
    for (const key of manifest.manifestImports ?? [])
      if (!workbenchExports.has(key)) throw incompatible('unknown workbench export: ' + key);
    for (const key of manifest.libraries ?? []) if (!workbenchLibraries.has(key)) throw incompatible('unknown workbench library: ' + key);
  }
  const web = side === 'extension' || side === 'ui';
  function exportsFor() {
    if (!manifest.api) return [side === 'machine' || side === 'extension' ? 'actions' : 'activate'];
    if (side === 'desktop') return ['desktopPlugin'];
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

const WORKBENCH_SPEC = /^(?:@host\/|@workspace\/|react(?:$|\/)|react-dom(?:$|\/)|zustand(?:$|\/))/;
const LOCAL_EXTENSIONS = ['', '.ts', '.tsx', '.mjs', '.js', '.jsx', '/index.ts', '/index.tsx', '/index.mjs', '/index.js'];

function resolveLocalModule(root: string, fromFile: string, specifier: string): string | undefined {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, ...LOCAL_EXTENSIONS.slice(1).map((ext) => base + ext)];
  if (/\.[cm]?js$/.test(base)) {
    const stem = base.replace(/\.[cm]?js$/, '');
    candidates.push(stem + '.ts', stem + '.tsx');
  }
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      const real = realpathSync(candidate);
      const rel = relative(root, real);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
      if (statSync(real).isFile()) return real;
    } catch {
      continue;
    }
  }
  return undefined;
}

function transpilerLoader(file: string): 'ts' | 'tsx' | 'js' | 'jsx' | undefined {
  if (file.endsWith('.tsx')) return 'tsx';
  if (file.endsWith('.ts') || file.endsWith('.mts') || file.endsWith('.cts')) return 'ts';
  if (file.endsWith('.jsx')) return 'jsx';
  if (!extname(file) || /\.[cm]?js$/.test(file)) return 'js';
  // Bun bundles styles and other assets, which cannot import the SDK.
  return undefined;
}

/** Collects workbench SDK specifiers reachable via static imports from `entry`
 * (ignoring dynamic `import()` edges such as `loadPlugin()`). Intersected with
 * `allImports` collected by `Bun.build` so erased type-only imports are omitted. */
function staticWorkbenchImports(root: string, entry: string, allImports: ReadonlySet<string>): string[] {
  const visited = new Set<string>([entry]);
  const i18nEn = resolveLocalModule(root, entry, './i18n/en.ts');
  const i18nZh = resolveLocalModule(root, entry, './i18n/zh-CN.ts');
  if (i18nEn) visited.add(i18nEn);
  if (i18nZh) visited.add(i18nZh);
  const found = new Set<string>();
  const scanners = {
    ts: new Bun.Transpiler({ loader: 'ts' }),
    tsx: new Bun.Transpiler({ loader: 'tsx' }),
    js: new Bun.Transpiler({ loader: 'js' }),
    jsx: new Bun.Transpiler({ loader: 'jsx' }),
  };
  for (const file of visited) {
    const loader = transpilerLoader(file);
    if (!loader) continue;
    const src = readFileSync(file, 'utf8');
    for (const { path, kind } of scanners[loader].scanImports(src)) {
      if (kind === 'dynamic-import') continue;
      if (path === 'lucide-react') {
        found.add('@host/icons');
        continue;
      }
      if (path === 'react/jsx-dev-runtime') {
        found.add('react/jsx-runtime');
        continue;
      }
      if (WORKBENCH_SPEC.test(path)) {
        found.add(path);
        continue;
      }
      if (path.startsWith('.')) {
        const next = resolveLocalModule(root, file, path);
        if (next) visited.add(next);
      }
    }
  }
  return [...found].filter((key) => allImports.has(key)).sort();
}

async function extractPanelIconData(name: string): Promise<PackageManifest['panelIcon']> {
  const src = await iconSource();
  const aliasMatch = new RegExp(`export \\{([A-Za-z0-9_]+) as ${name}\\};`).exec(src);
  const canonical = aliasMatch ? aliasMatch[1]! : name;
  const marker = `export const ${canonical}=/* @__PURE__ */createLucideIcon(`;
  const start = src.indexOf(marker);
  if (start < 0) return undefined;
  const jsonStart = start + marker.length;
  const end = src.indexOf(');', jsonStart);
  if (end < 0) return undefined;
  return JSON.parse(src.slice(jsonStart, end)) as PackageManifest['panelIcon'];
}

/** Reads static string literal entries from a plugin's i18n file without
 * executing plugin code. */
function readStaticStringDict(file: string): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(file)) return out;
  const src = readFileSync(file, 'utf8');
  const pair = /(['"])((?:\\.|(?!\1)[^\\\r\n])+)\1\s*:\s*(['"])((?:\\.|(?!\3)[^\\\r\n])+)\3/g;
  const decode = (quote: string, body: string): string | undefined => {
    try {
      return JSON.parse(quote === '"' ? `"${body}"` : `"${body.replace(/\\'/g, "'").replace(/(?<!\\)"/g, '\\"')}"`);
    } catch {
      return undefined;
    }
  };
  for (const match of src.matchAll(pair)) {
    const key = decode(match[1]!, match[2]!);
    const val = decode(match[3]!, match[4]!);
    if (key && val) out.set(key, val);
  }
  return out;
}

function readLocalizedEntry(
  en: ReadonlyMap<string, string>,
  zh: ReadonlyMap<string, string>,
  key: string,
): { en: string; 'zh-CN'?: string } | undefined {
  const enVal = en.get(key)?.trim();
  if (!enVal || enVal.length > 160) return undefined;
  const zhVal = zh.get(key)?.trim();
  return zhVal && zhVal.length <= 160 ? { en: enVal, 'zh-CN': zhVal } : { en: enVal };
}

export async function packPlugin(directory: string, signingKey?: KeyObject | PluginSigner, packOpts?: PackPluginOptions) {
  const root = realpathSync(directory);
  const data = await readRegular(join(root, 'manifest.json'), MAX_MANIFEST, { noFollow: true });
  if (!data) throw Error('missing manifest.json');
  const project = JSON.parse(data.toString());
  // Repository-only ownership and build declarations do not travel in a ZIP.
  for (const field of [
    'exports',
    'contracts',
    'machineService',
    'machineSockets',
    'machineLinks',
    'windowEntry',
    'providerOrder',
    'desktop',
  ])
    delete project[field];
  const source = sourceManifest.parse(project);
  const imports = new Set<string>();
  let uiEntryPath: string | undefined;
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
    if (side === 'ui') uiEntryPath = path;
    const local = relative(root, path);
    if (isAbsolute(local) || local.startsWith('..')) throw Error('entry outside plugin: ' + entry);
    const build = await Bun.build({
      root,
      entrypoints: [path],
      target: side === 'hub' || side === 'machine' ? 'bun' : side === 'desktop' ? 'node' : 'browser',
      format: 'esm',
      minify: { whitespace: true },
      packages: 'bundle',
      throw: false,
      ...(source.api && {
        plugins: [workbenchBuild(side, root, path, imports, release)],
        define: {
          'import.meta.hot': 'false',
          'import.meta.env.MODE': JSON.stringify(packOpts?.e2e ? 'e2e' : 'production'),
          'import.meta.env.PROD': 'true',
          'import.meta.env.DEV': 'false',
          'process.env.NODE_ENV': '"production"',
        },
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
  if (source.api && uiEntryPath) {
    const i18nDir = join(dirname(uiEntryPath), 'i18n');
    const en = readStaticStringDict(join(i18nDir, 'en.ts'));
    const zh = readStaticStringDict(join(i18nDir, 'zh-CN.ts'));
    const label = (field: string) =>
      readLocalizedEntry(en, zh, source.id + '.' + field) ?? readLocalizedEntry(en, zh, 'plugins.' + source.id + '.' + field);
    if (!manifest.title) {
      const title = label('title');
      if (title) manifest.title = title;
    }
    const description = label('description');
    if (description) manifest.description = description;

    if (source.panel) {
      manifest.manifestImports = [];
      const iconData = await extractPanelIconData(source.panel);
      if (iconData) manifest.panelIcon = iconData;
      const panelLabel = readLocalizedEntry(en, zh, 'command.view.panel.' + source.id);
      if (panelLabel) manifest.panelLabel = panelLabel;
    } else if (source.ui === 'lazy') {
      manifest.manifestImports = staticWorkbenchImports(root, uiEntryPath, imports);
    }
  }
  const signer = signingKey && signerOf(signingKey);
  if (signer) manifest.signingKey = signer.publicKey.toString('base64');
  const raw = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  zip.addBuffer(raw, 'manifest.json', options);
  if (signer) zip.addBuffer(await signer.sign(pluginMessage(raw)), signatureFile, { ...options, compress: false });
  const output = buffer(zip.outputStream);
  zip.end();
  const bytes = await output;
  await readPackage(bytes, checkModule);
  return { manifest, bytes };
}
