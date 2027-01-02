// Emit the declarations reachable from the same public entry points the
// packer accepts. The developer can move this directory to another machine
// without a checkout, build outputs, repository aliases or local symlinks.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { packageIds } from '../backend/hosts/common/distributions.ts';
import { workbenchExports } from '../backend/hosts/bun/workbench-exports.ts';
import { REPO_BACKEND_ALIASES, extractImports, parseSource, isBackendTest } from '../backend/scripts/import-graph.ts';
import { HUB_BIN } from '../backend/shared/lib/brand.ts';
import { HOST_API } from '../backend/shared/plugins/package.ts';
import { backendModules } from '../backend/shared/plugins/workbench.ts';
import { writeProjectManifest } from './lib/workbench-manifests.mts';
import { workspaceExports } from './lib/workspace.mts';

const json = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
const copy = (from: string, to: string) => {
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
};

function emit(root: string, stage: string, project: 'backend' | 'renderer', files: string[]) {
  const dir = join(root, project);
  const config = join(stage, project + '.json');
  const modules = join(dir, 'node_modules');
  json(config, {
    extends: join(dir, project === 'backend' ? 'tsconfig.bun.json' : 'tsconfig.build.json'),
    files: files.map((file) => join(root, file)),
    include: [],
    compilerOptions: {
      rootDir: root,
      outDir: join(stage, 'sdk'),
      typeRoots: [join(modules, '@types'), modules],
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
    },
  });
  const result = Bun.spawnSync(['pnpm', 'exec', 'tsc', '-p', config], {
    cwd: dir,
    env: { ...process.env, pnpm_config_offline: 'true', pnpm_config_verify_deps_before_run: 'false' },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  if (result.exitCode !== 0) throw Error(result.stdout.toString() + result.stderr.toString());
  rmSync(config);
}

export function packageLocation(root: string) {
  const projects = [
    'renderer',
    'backend',
    ...readdirSync(join(root, 'packages'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => 'packages/' + e.name),
  ];
  return (name: string) => {
    for (const project of projects) {
      const path = join(root, project, 'node_modules', name);
      if (existsSync(join(path, 'package.json'))) return path;
    }
  };
}

// Only ship dependencies that occur in the emitted types or a project's
// own imports. Resolve their exact installed versions at the originating package.
function dependencies(root: string, stage: string) {
  const wanted = new Set(['typescript', 'vite', 'react', 'react-dom', '@types/node', '@types/bun', '@types/react', '@types/react-dom']);
  for (const tree of ['sdk', 'plugins']) {
    const dir = join(stage, tree);
    for (const name of readdirSync(dir, { recursive: true, encoding: 'utf8' })) {
      if (!/\.tsx?$/.test(name)) continue;
      const file = join(dir, name);
      for (const { specifier } of extractImports(parseSource(readFileSync(file, 'utf8'), file))) {
        if (
          specifier.startsWith('.') ||
          specifier.startsWith('*') ||
          specifier.startsWith('#') ||
          specifier.startsWith('@host/') ||
          specifier.startsWith('@workspace/') ||
          specifier === 'bun' ||
          specifier.startsWith('bun:') ||
          isBuiltin(specifier)
        )
          continue;
        wanted.add(
          specifier
            .split('/')
            .slice(0, specifier.startsWith('@') ? 2 : 1)
            .join('/'),
        );
      }
    }
  }
  const installed = packageLocation(root);
  const versions = new Map<string, string>();
  for (const key of wanted) {
    const pkg = installed(key);
    if (!pkg) throw Error('Missing SDK dependency: ' + key);
    versions.set(key, JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8')).version);
    const types = installed('@types/' + key);
    if (types) versions.set('@types/' + key, JSON.parse(readFileSync(join(types, 'package.json'), 'utf8')).version);
  }
  return Object.fromEntries([...versions].sort(([a], [b]) => (a < b ? -1 : 1)));
}

function copyProject(root: string, stage: string, id: string) {
  const dir = join(root, 'plugins', id);
  const target = join(stage, 'plugins', id);
  for (const file of readdirSync(dir, { recursive: true, encoding: 'utf8', withFileTypes: true })) {
    if (!file.isFile()) continue;
    const source = join(file.parentPath, file.name);
    const path = relative(dir, source).replaceAll('\\', '/');
    if (
      isBackendTest(path) ||
      path === 'build.ts' ||
      path === 'hub-api.json' ||
      path === 'manifest.gen.ts' ||
      path.split('/').some((p) => p.startsWith('.') || p === 'node_modules')
    )
      continue;
    if (/\.(json|css|tsx?)$/.test(path)) copy(source, join(target, path));
  }
  writeProjectManifest(target);
}

export function exportWorkbench(root: string, directory: string, id?: string) {
  const target = resolve(directory);
  if (existsSync(target)) throw Error('SDK destination already exists: ' + target);
  if (id !== undefined && !packageIds.includes(id)) throw Error('Unknown packaged plugin: ' + id);
  const projects = (id ? [id] : packageIds).filter((name) => {
    const file = join(root, 'plugins', name, 'manifest.json');
    if (!existsSync(file)) return false;
    const manifest = JSON.parse(readFileSync(file, 'utf8'));
    return !manifest.service && !manifest.desktop;
  });
  if (id && !projects.length) throw Error('Build this service or desktop package in its workspace: ' + id);
  const frontend = [...workspaceExports(root)].filter(([key]) => workbenchExports.has(key));
  const backend = [...new Set(Object.values(backendModules).flat())];
  mkdirSync(dirname(target), { recursive: true });
  const stage = mkdtempSync(join(dirname(target), '.sdk-'));
  try {
    const ambient = readdirSync(join(root, 'renderer/src'), { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.d.ts'));
    emit(root, stage, 'renderer', [...frontend.map(([, file]) => file), ...ambient.map((f) => 'renderer/src/' + f)]);
    emit(
      root,
      stage,
      'backend',
      backend.map((file) => 'backend/' + file + '.ts'),
    );
    // tsc does not emit ambient declarations it receives as input.
    copy(join(root, 'renderer/src/lib/testEnvironment.d.ts'), join(stage, 'sdk/testEnvironment.d.ts'));
    for (const name of ['tokens.json', 'task-resources.json']) copy(join(root, 'spec', name), join(stage, 'sdk/spec', name));
    mkdirSync(join(stage, 'plugins'));
    for (const name of projects) copyProject(root, stage, name);
    copy(join(root, 'LICENSE'), join(stage, 'LICENSE'));
    copy(join(root, 'scripts/lib/workbench-manifests.mts'), join(stage, 'manifests.mts'));
    const paths: Record<string, string[]> = {
      'react/index': ['./node_modules/@types/react/index.d.ts'],
      ...Object.fromEntries(frontend.map(([key, file]) => [key, ['./sdk/' + file.replace(/\.tsx?$/, '.d.ts')]])),
    };
    for (const name of backend) paths['@workspace/backend/' + name] = ['./sdk/backend/' + name + '.d.ts'];
    for (const [key, file] of Object.entries(REPO_BACKEND_ALIASES)) paths[key + '*.ts'] = ['./sdk/' + file + '*.d.ts'];
    json(join(stage, 'tsconfig.json'), {
      compilerOptions: {
        module: 'ESNext',
        target: 'ES2023',
        moduleResolution: 'Bundler',
        lib: ['ES2024', 'DOM', 'DOM.Iterable'],
        rootDirs: ['.', './sdk'],
        paths,
        types: ['bun', 'vite/client', 'react'],
        jsx: 'react-jsx',
        noEmit: true,
        strict: true,
        skipLibCheck: true,
        resolveJsonModule: true,
        allowImportingTsExtensions: true,
      },
      include: ['sdk/testEnvironment.d.ts', 'plugins/*/**/*.ts', 'plugins/*/**/*.tsx'],
      exclude: ['plugins/*/**/__tests__', 'plugins/*/tests', 'plugins/*/build.ts'],
    });
    json(join(stage, 'package.json'), {
      name: 'workbench-plugin-sdk',
      version: HOST_API,
      type: 'module',
      private: true,
      scripts: { typecheck: 'node manifests.mts && tsc -p .' },
      devDependencies: dependencies(root, stage),
    });
    const sample = projects[0] ?? 'sample';
    writeFileSync(
      join(stage, 'README.md'),
      [
        '# Workbench plugins',
        '',
        'This workspace targets host API ' +
          HOST_API +
          '. Each folder in `plugins/` builds separately. Keep its source manifest and implementation together. The ZIP contains only the compiled modules, manifest and optional signature.',
        '',
        'Run `pnpm install --ignore-scripts` for editor types. Run `pnpm typecheck` after editing a manifest. The generated type declarations in `sdk/` are for development. Packing needs only the CLI for this host API.',
        '',
        'Increase the version in `plugins/' +
          sample +
          '/manifest.json` before replacing an installed build. Set `PLUGIN_SIGNING_KEY` to the path of your signing key outside this workspace. Use the original key to update an installed signed package. Create a new key with `' +
          HUB_BIN +
          ' plugin keygen FILE.pem` for a new publisher. Try this in the isolated development instance.',
        '',
        '```sh',
        HUB_BIN + ' plugin pack plugins/' + sample + ' --key "$PLUGIN_SIGNING_KEY" --out ' + sample + '.zip',
        HUB_BIN + ' plugin inspect ' + sample + '.zip',
        HUB_BIN + ' plugin update ' + sample + '.zip --instance dev',
        HUB_BIN + ' plugin list --instance dev',
        '```',
        '',
        'Declare required plugins in `manifest.json` under `dependencies`, with a SemVer range per ID. A linked service takes `"*"`. The application alone selects default packages. An external ZIP cannot request preinstallation.',
        '',
        'Use `' +
          HUB_BIN +
          ' plugin source add DIR --instance dev` for each local ZIP folder. List candidates with `' +
          HUB_BIN +
          ' plugin sources --instance dev`. Review the missing dependencies together and use the approval hash printed by the CLI to accept the group.',
        '',
        'Use `install` for an absent ID and `uninstall ID` to remove it. For unsigned packages omit `--key`, verify the ZIP digest independently and confirm with `--allow-unsigned SHA256` or in Settings. Keep the private key backed up and share only its fingerprint. Install only trusted code. Connected nodes receive enabled machine modules automatically. A separate desktop requires local approval of the matching ZIP for its own workbench.',
        '',
      ].join('\n'),
    );
    renameSync(stage, target);
    return { directory: target, hostAPI: HOST_API, projects };
  } finally {
    rmSync(stage, { force: true, recursive: true });
  }
}
