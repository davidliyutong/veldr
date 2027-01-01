import api from '../../../packages/services/src/plugin.ts' with { type: 'text' };
import { mkdirSync, realpathSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { HUB_BIN, validInstance } from '#shared/lib/brand.ts';
import { userHomeDir } from '#shared/host/hostdirs.ts';
import { readRegular } from '#shared/host/regular.ts';
import { write } from '#shared/host/userfile.ts';
import { digest, MAX_ZIP, readPackage } from '#shared/plugins/archive.ts';
import { compatible, HOST_API, sourceManifest } from '#shared/plugins/package.ts';
import { claimNamespace, commandOutput } from './supervisor.ts';
import { HubLocked } from '#kernel/config/hublock.ts';
import { settingsPath } from '#kernel/config/paths.ts';
import { distributions, shippedArchive } from './distributions.ts';
import { builtins } from '../common/builtins.ts';
import { PluginPackages, packageAction } from '../common/plugin-packages.ts';
import { directoryId } from '../common/plugin-sources.ts';
import { requestPackages } from '../common/plugin-control.ts';
import { packPlugin, checkModule, generateSigningKey, openSigningKey } from './plugin-build.ts';

const usage = `usage: ${HUB_BIN} plugin init DIR [--id ID]
       ${HUB_BIN} plugin keygen FILE.pem
       ${HUB_BIN} plugin pack DIR [--key FILE.pem] [--native DIR] [--out FILE.zip]
       ${HUB_BIN} plugin export ID [--out FILE.zip]\n       ${HUB_BIN} plugin inspect FILE.zip
       ${HUB_BIN} plugin sources [--instance NAME]
       ${HUB_BIN} plugin source add DIR [--instance NAME]
       ${HUB_BIN} plugin source remove DIR|SOURCE_ID [--instance NAME]
       ${HUB_BIN} plugin install|update FILE.zip|ID[@VERSION] [--source SOURCE_ID] [--approve SHA256] [--allow-unsigned SHA256] [--instance NAME]
       ${HUB_BIN} plugin uninstall ID [--instance NAME]
       ${HUB_BIN} plugin list|restart [--instance NAME]
Host API ${HOST_API}. Install only trusted code. Use the hub's node namespace.
A restart applies every pending plugin change on the running hub.`;

export function initPlugin(directory: string, id = basename(resolve(directory))) {
  const command = id + '.greet';
  const manifest = sourceManifest.parse({
    id,
    version: '1.0.0',
    engines: { host: '^' + HOST_API },
    title: { en: id, 'zh-CN': id },
    hub: { host: 'extension', reload: false },
    entrypoints: { hub: 'hub/index.ts', ui: 'ui/index.ts', extension: 'extension/index.ts', machine: 'machine/index.ts' },
    contributes: {
      commands: [{ id: command, title: { en: id + ' · Say hello', 'zh-CN': id + ' · 问好' } }],
      routes: [
        { method: 'GET', path: '/hello' },
        { method: 'GET', path: '/platform', machine: true },
      ],
      settings: { [id + '.greeting']: '👋' },
      actions: ['platform'],
    },
  });
  const files = {
    'api.d.ts': api.trimEnd(),
    'tsconfig.json': JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2023',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          lib: ['ES2023', 'DOM'],
          strict: true,
          types: [],
          noEmit: true,
        },
      },
      null,
      2,
    ),
    'manifest.json': JSON.stringify(manifest, null, 2),
    'hub/index.ts': `import type { WorkspaceContext } from '../api';

export function activate(ctx: WorkspaceContext) {
  ctx.http.api.get('/hello', (c) => c.json({ message: ctx.settings.string('${id}.greeting') }));
  ctx.http.machine.get('/platform', async (c) => c.json(await ctx.callMachine('platform', {})));
}`,
    'machine/index.ts': `import type { MachineAction } from '../api';

export const actions = {
  platform(_, ctx) { return { platform: ctx.platform, arch: ctx.arch }; },
} satisfies Record<string, MachineAction>;`,
    'extension/index.ts': `import type { LocalAction } from '../api';

export const actions = {
  greet(message) { return String(message) + ' ${id}'; },
} satisfies Record<string, LocalAction>;`,
    'ui/index.ts': `import type { WorkbenchContext } from '../api';

export function activate(ctx: WorkbenchContext) {
  ctx.registerCommand('${command}', async () => {
    const result = await ctx.request('/hello');
    if (result && typeof result === 'object' && 'message' in result && typeof result.message === 'string')
      ctx.showInformationMessage(String(await ctx.call('greet', result.message)));
  });
}`,
  };
  mkdirSync(directory, { recursive: true });
  if (readdirSync(directory).length) throw Error('plugin directory is not empty');
  for (const [file, contents] of Object.entries(files)) {
    const path = join(directory, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents + '\n', { flag: 'wx' });
  }
  return { directory, id, files: Object.keys(files) };
}

async function command(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      key: { type: 'string' },
      native: { type: 'string' },
      'allow-unsigned': { type: 'string' },
      approve: { type: 'string' },
      source: { type: 'string' },
      instance: { type: 'string' },
      out: { type: 'string' },
      id: { type: 'string' },
      help: { type: 'boolean' },
    },
  });
  const [action, arg, path] = positionals;
  const installing = action === 'install' || action === 'update';
  if (values.help || !action) return usage;
  if (
    positionals.length !== (action === 'source' ? 3 : ['list', 'restart', 'sources'].includes(action) ? 1 : 2) ||
    (action === 'source' && (!path || !['add', 'remove'].includes(arg))) ||
    (values.out !== undefined && action !== 'pack' && action !== 'export') ||
    (values.id !== undefined && action !== 'init') ||
    (values.key !== undefined && (action !== 'pack' || !values.key)) ||
    (values.native !== undefined && (action !== 'pack' || !values.native)) ||
    (!installing && (values['allow-unsigned'] !== undefined || values.approve !== undefined || values.source !== undefined)) ||
    (values.instance !== undefined && ['init', 'keygen', 'pack', 'export', 'inspect'].includes(action))
  )
    throw Error(usage);
  if (action === 'keygen') return generateSigningKey(resolve(arg));
  if (action === 'init') return initPlugin(resolve(arg), values.id);
  if (action === 'pack' || action === 'export') {
    const key = values.key ? await openSigningKey(resolve(values.key)) : undefined;
    const packOpts = { ...(values.native ? { nativeDir: resolve(values.native) } : {}), requireNative: true };
    const bytes = action === 'pack' ? (await packPlugin(arg, key, packOpts)).bytes : await shippedArchive(arg);
    const { manifest, signer } = await readPackage(bytes, checkModule);
    const output = resolve(values.out ?? manifest.id + '-' + manifest.version + '.zip');
    if (!output.endsWith('.zip')) throw Error('output must end in .zip');
    if (values.key) {
      const out = statSync(output, { throwIfNoEntry: false });
      const keyFile = statSync(resolve(values.key));
      if (out && out.ino === keyFile.ino && out.dev === keyFile.dev) throw Error('cannot overwrite the signing key');
    }
    write(output, bytes, { private: true, preserveDirectoryMode: true, lock: false });
    return { id: manifest.id, version: manifest.version, path: output, sha256: digest(bytes), signer: signer ?? null };
  }
  if (!['inspect', 'list', 'restart', 'install', 'update', 'uninstall', 'sources', 'source'].includes(action)) throw Error(usage);
  const selection = installing && /^([a-z][a-z0-9]*)(?:@([^@/]+))?$/.exec(arg);
  if (values.source !== undefined && !selection) throw Error(usage);
  const archive = action === 'inspect' || (installing && !selection) ? await readRegular(resolve(arg), MAX_ZIP) : undefined;
  if (archive === null) throw Error('plugin archive not found: ' + arg);
  if (action === 'inspect' && archive) {
    const pack = await readPackage(archive, checkModule);
    if (!pack.signer) console.error('Unsigned plugin. Verify the ZIP digest independently before granting code access to your account.');
    return {
      manifest: pack.manifest,
      sha256: pack.digest,
      signer: pack.signer ?? null,
      hostAPI: HOST_API,
      compatible: compatible(pack.manifest),
    };
  }
  function selectSource(value: string) {
    if (value === 'builtin' || value === 'registry' || /^[0-9a-f]{64}$/.test(value)) return value;
    try {
      return directoryId(realpathSync(value));
    } catch {
      return directoryId(resolve(value));
    }
  }
  const request = packageAction.parse(
    action === 'source'
      ? arg === 'add'
        ? { action: 'addSource', directory: resolve(path) }
        : { action: 'removeSource', source: selectSource(path) }
      : action === 'uninstall'
        ? { action, id: arg }
        : installing
          ? {
              action,
              unsigned: values['allow-unsigned'],
              approval: values.approve,
              ...(selection && { id: selection[1], version: selection[2], source: values.source && selectSource(values.source) }),
            }
          : action === 'sources'
            ? { action, registry: true }
            : { action },
  );
  const instance = values.instance ?? '';
  if (!validInstance(instance)) throw Error('invalid instance');
  const file = settingsPath(userHomeDir(), instance);
  const base = dirname(file);
  let lock;
  try {
    lock = await claimNamespace(instance);
  } catch (error) {
    if (!(error instanceof HubLocked)) throw error;
    return requestPackages(base, request, archive);
  }
  try {
    return await new PluginPackages(base, builtins(), checkModule, distributions).run(request, archive);
  } finally {
    lock.release();
  }
}

export async function pluginCommand(argv: string[]) {
  try {
    const result = await command(argv);
    await commandOutput((typeof result === 'string' ? result : JSON.stringify(result, null, 2)) + '\n');
    return 0;
  } catch (error) {
    console.error(HUB_BIN + ' plugin: ' + (error instanceof Error ? error.message : String(error)));
    return 1;
  }
}
