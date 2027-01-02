import { expect, test } from 'bun:test';
import { unlinkSync, linkSync, existsSync, readdirSync, symlinkSync } from 'node:fs';
import { createBuiltin } from './create-builtin.ts';
import { ordered, manifests, discover, generate, validateLanguages, commandContributions } from './contributions.ts';
import { createTestRepo, type RepoFiles } from './test-repo.ts';

function dictionary(locale: string, body: string) {
  return 'export const ' + (locale === 'en' ? 'en' : 'zhCN') + ' = {\n' + body + '\n};';
}

function makeHostRepo(prefix: string, files: RepoFiles = {}, options?: { dirs?: readonly string[]; withBuiltinScaffold?: boolean }) {
  const linked = Object.entries(files).flatMap(([name, raw]) => {
    if (!/^plugins\/[^/]+\/manifest\.json$/.test(name)) return [];
    const item = JSON.parse(String(raw));
    return item.api ? [] : [item.id];
  });
  const scaffold: RepoFiles = {
    'spec/plugin-distribution.json': JSON.stringify({ linked, bundled: [] }),
    'backend/hosts/bun/main.ts': '',
    'backend/hosts/common/compose.ts': '',
    'backend/hosts/machine/features.ts': '',
    'renderer/src/app/main.tsx': "import './plugins';",
    'renderer/src/app/plugins.ts': '',
    ...(options?.withBuiltinScaffold
      ? {
          'renderer/package.json': JSON.stringify({ dependencies: { '@workspace/ui': 'link:../packages/ui' } }),
          'renderer/tsconfig.json': JSON.stringify({ compilerOptions: { paths: { '@host/i18n': ['./src/plugin-host/i18n.ts'] } } }),
          'renderer/src/plugin-host/i18n.ts': '',
        }
      : {}),
    ...files,
  };
  return createTestRepo(scaffold, {
    prefix,
    realpath: true,
    dirs: ['plugins', 'renderer/src/plugin-host', ...(options?.dirs ?? [])],
  });
}

const panel = { id: 'sample', order: 10, panel: 'ChartBar' };

test('a panel may ship alone, assembly is order independent and fails closed on ambiguity', () => {
  const b = { ...panel, id: 'second', order: 1, uiRequires: ['sample'] };
  expect(ordered([panel, b])).toEqual(ordered([b, panel]));
  expect(ordered([b, panel]).map((e) => e.id)).toEqual(['sample', 'second']);
  for (const inputs of [
    [panel, panel],
    [{ id: 'widget', order: 1, ui: 'lazy', messageNamespaces: ['sample'] }, panel],
    [b],
    [{ ...panel, uiRequires: ['second'] }, b],
    [{ ...panel, id: '../foo' }],
    [{ ...panel, machine: true }],
    [{ id: 'sample', order: 1, machine: true, machineLinks: ['../other'] }],
    [{ id: 'sample', order: 1, machine: true, machineLinks: ['tool', 'tool'] }],
    [{ id: 'sample', order: 1, machine: true, machineSockets: ['node.sock'] }],
    [{ ...panel, stateWorker: true }],
    [{ id: 'maintenance', order: 1, operation: 'files', stateWorker: true }],
    [{ ...panel, entry: '../index.ts' }],
    [{ ...panel, ui: 'startup' }],
    [{ id: 'sample', ui: 'core', order: 1 }],
    [{ id: 'sample', ui: 'settings', order: 1, operation: 'machines' }],
    [{ ...panel, providerOrder: 0 }],
    [{ id: 'sample', order: 1, ui: 'lazy', windowEntry: true }],
    [{ id: 'sample', order: 1, ui: 'startup', publicContract: true }],
    [{ id: 'sample', order: 1, ui: '../entry' }],
    [{ ...panel, operation: 'made-up' }],
    [{ id: 'sample', order: 1, operation: 'files', hub: {}, machine: true, native: { rust: 'native', targets: ['machine'] } }],
  ])
    expect(() => ordered(inputs)).toThrow();
  expect(() =>
    validateLanguages([
      { id: 'a', extensions: ['x'] },
      { id: 'b', extensions: ['x'] },
    ]),
  ).toThrow();
});

test('bundling a ZIP does not opt it into startup and every default must work with the bundled versions alone', () => {
  const project = {
    id: 'helper',
    api: 'workbench',
    ui: 'startup',
    version: '1.0.0',
    engines: { host: '^1' },
    entrypoints: { ui: 'ui/index.ts' },
    order: 2,
  };
  const client = { ...project, id: 'sample', dependencies: { helper: '^1' }, order: 1 };
  expect(ordered([client, project]).map((m) => m.id)).toEqual(['helper', 'sample']);
  const installed = { ...client, defaultInstall: true };
  expect(() => ordered([installed, project])).toThrow('defaultInstall');
  expect(() => ordered([installed, { ...project, defaultInstall: true, version: '2.0.0' }])).toThrow('unsatisfied');
  expect(() => ordered([client, { ...project, dependencies: { sample: '*' } }])).toThrow('cyclic');
  expect(() => ordered([client, { ...project, uiRequires: ['sample'] }])).toThrow('cyclic UI');
  expect(ordered([installed, { ...project, defaultInstall: true }]).filter((m) => m.defaultInstall)).toHaveLength(2);
});

test('distribution accounts for each linked plugin and names only real ZIPs for installation', () => {
  const repo = makeHostRepo('plugin-selection-', {
    'plugins/sample/manifest.json': JSON.stringify(panel),
    'plugins/extra/manifest.json': JSON.stringify({
      id: 'extra',
      order: 9,
      api: 'workbench',
      version: '1.0.0',
      engines: { host: '^1' },
      ui: 'startup',
      entrypoints: { ui: 'ui/index.ts' },
    }),
  });
  const check = (linked: string[], bundled: string[]) => {
    repo.write('spec/plugin-distribution.json', JSON.stringify({ linked, bundled }));
    return manifests(repo.root);
  };
  expect(() => check([], [])).toThrow('missing linked');
  expect(() => check(['sample', 'extra'], [])).toThrow('cannot be a ZIP');
  expect(() => check([], ['sample'])).toThrow('must be a ZIP');
  expect(() => check(['sample'], ['missing'])).toThrow('unknown plugin');
  expect(check(['sample'], ['extra']).find((e) => e.id === 'extra')?.defaultInstall).toBe(true);
});

test('UI dependencies cannot reorder backend hosts', () => {
  const first = { id: 'a', operation: 'files', hub: {}, machine: true, order: 2 };
  const last = { id: 'b', operation: 'files', hub: {}, machine: true, order: 3 };
  const view = { ...panel, order: 1, uiRequires: ['b'] };
  const inputs = [last, view, first];
  for (const side of ['hub', 'machine'] as const) {
    expect(
      ordered(inputs, side)
        .filter((e) => e.operation)
        .map((e) => e.id),
    ).toEqual(['a', 'b']);
    expect(
      ordered([{ ...first, uiRequires: ['sample'] }, view, last], side)
        .filter((e) => e.operation)
        .map((e) => e.id),
    ).toEqual(['a', 'b']);
  }
});

test('missing translations, overlapping legacy registrations and linked entries fail discovery', () => {
  const messages = "'sample.title':'a',\n'sample.description':'b',\n'command.view.panel.sample':'c'";
  const repo = makeHostRepo('plugin-', {
    'plugins/sample/manifest.json': JSON.stringify(panel),
    'plugins/sample/ui/index.tsx': '',
    'plugins/sample/ui/i18n/en.ts': dictionary('en', messages),
    'plugins/sample/ui/i18n/zh-CN.ts': '',
  });
  const { root } = repo;
  expect(() => discover(root)).toThrow('translation');
  repo.write('plugins/sample/ui/i18n/zh-CN.ts', dictionary('zh-CN', messages));
  expect(discover(root)).toHaveLength(1);
  repo.write('plugins/sample/ui/providerPanels.ts', 'export const panels=[];');
  expect(() => discover(root)).toThrow('undeclared provider panels');
  unlinkSync(repo.path('plugins/sample/ui/providerPanels.ts'));
  const dicts = (text: string) => {
    for (const lang of ['en', 'zh-CN']) repo.write('plugins/sample/ui/i18n/' + lang + '.ts', dictionary(lang, text));
  };
  dicts(messages + ", /*\n'sample.extra':'comment'\n*/");
  expect(discover(root)).toHaveLength(1);
  dicts(messages + ", 'foreign.override':'no'");
  expect(() => discover(root)).toThrow('foreign message');
  repo.write('plugins/sample/ui/i18n/zh-CN.ts', dictionary('zh-CN', messages.replace("'a'", "'{machine}'")));
  repo.write('plugins/sample/ui/i18n/en.ts', dictionary('en', messages));
  expect(() => discover(root)).toThrow('placeholders');
  dicts(messages + ", 'sample.title':'again'");
  expect(() => discover(root)).toThrow('translation');
  dicts(messages + ', ...extra');
  expect(() => discover(root)).toThrow('translation');
  dicts(messages.replace("'a'", "'  '"));
  expect(() => discover(root)).toThrow('translation');
  dicts(messages.replaceAll('\n', ''));
  expect(discover(root)).toHaveLength(1);
  const legacy = { id: 'sample', order: 10, ui: 'settings' };
  repo.write('plugins/sample/ui/index.ts', '');
  repo.write('plugins/sample/manifest.json', JSON.stringify(legacy));
  dicts("'hostDialog.title':'Dialog'");
  expect(() => discover(root)).toThrow('foreign message');
  repo.write('plugins/sample/manifest.json', JSON.stringify({ ...legacy, messageNamespaces: ['hostDialog'] }));
  expect(discover(root)).toHaveLength(1);
  repo.write('plugins/sample/manifest.json', JSON.stringify(panel));
  dicts(messages);
  repo.write('renderer/src/app/plugins.ts', 'const load=()=>import("../../../plugins/sample/ui/index.tsx");');
  expect(() => discover(root)).toThrow('already registered');
  repo.write('renderer/src/app/plugins.ts', "import '../../../plugins/sample/ui';");
  expect(() => discover(root)).toThrow('already registered');
  if (process.platform !== 'win32') {
    symlinkSync('sample', repo.path('plugins', 'linked'));
    expect(() => discover(root)).toThrow('linked input');
  }
});

test('a commented translation does not satisfy a required label', async () => {
  const repo = makeHostRepo('absent-message-', {}, { withBuiltinScaffold: true });
  await createBuiltin(repo.root, 'lost', 'command', true);
  for (const lang of ['en', 'zh-CN']) {
    repo.write(
      'plugins/lost/ui/i18n/' + lang + '.ts',
      dictionary(lang, "'lost.title':'Lost',\n'lost.description':'Description',\n/*\n'command.lost.showStatus':'missing'\n*/"),
    );
  }
  expect(() => discover(repo.root)).toThrow('translation');
});

test('custom shortcuts cannot shadow a host key, use a missing anchor or capture a typing key', () => {
  const key = { id: 'sample.open', section: 'tab', order: 1 };
  const from = (shortcuts: unknown[]) => commandContributions(ordered([{ id: 'sample', order: 1, ui: 'lazy', shortcuts }]));
  const custom = {
    id: 'tool',
    ui: 'startup',
    order: 1,
    shortcutSection: { id: 'tools', order: 10 },
    shortcuts: [{ ...key, section: 'tools' }],
  };
  expect(commandContributions(ordered([custom]))[0].command.section).toBe('tools');
  expect(() => commandContributions(ordered([custom, { ...custom, id: 'other' }]))).toThrow('duplicate keyboard section');
  expect(() =>
    commandContributions(
      ordered([custom, { id: 'other', ui: 'lazy', order: 2, shortcuts: [{ ...key, id: 'other.show', section: 'tools' }] }]),
    ),
  ).toThrow('unknown shortcut section');
  expect(from([key])[0]).toMatchObject({ owner: 'sample', command: { id: key.id, when: 'terminal' } });
  expect(() => from([{ ...key, defaults: [{ key: 'cmd+t', platforms: ['mac'] }] }])).toThrow('conflicting default shortcut');
  expect(() => from([{ ...key, defaults: [{ key: 'cmd+t x', platforms: ['mac'] }] }])).toThrow('conflicting default shortcut');
  for (const rows of [
    [key, key],
    [{ ...key, id: 'tab.new' }],
    [{ ...key, before: 'app.undo' }],
    [{ ...key, section: 'missing' }],
    [{ ...key, defaults: [{ key: 'a', platforms: [] }] }],
    [{ ...key, defaults: [{ key: 'alt', platforms: [] }] }],
  ]) {
    expect(() => from(rows)).toThrow();
  }
});

test('command-only plugins stay lazy alongside always-on package handlers', async () => {
  const command = { id: 'sample', order: 1, commands: ['openDemo'] };
  for (const bad of [
    { ...command, commands: ['../outside'] },
    { ...command, commands: ['openDemo', 'openDemo'] },
    { ...command, commands: ['constructor'] },
    { ...command, commands: [] },
    { ...command, editorExtensions: ['txt'] },
  ])
    expect(() => ordered([bad])).toThrow();
  const messages = "'sample.title':'x',\n'sample.description':'x',\n";
  const repo = makeHostRepo(
    'command-builtin-',
    {
      'spec/languages.json': '[]',
      'plugins/sample/manifest.json': JSON.stringify(command),
      'plugins/sample/ui/commands.ts': 'export const commands={openDemo:()=>{}};',
      'plugins/sample/ui/i18n/en.ts': dictionary('en', messages),
      'plugins/sample/ui/i18n/zh-CN.ts': dictionary('zh-CN', messages),
    },
    { dirs: ['backend/kernel/config/keybindings', 'renderer/src/i18n', 'renderer/src/core'] },
  );
  const { root } = repo;
  expect(() => discover(root)).toThrow('translation');
  for (const lang of ['en', 'zh-CN'])
    repo.write('plugins/sample/ui/i18n/' + lang + '.ts', dictionary(lang, messages + "'command.sample.openDemo':'Open'"));
  await generate(root, false);
  await generate(root, true);
  expect(repo.read('backend/kernel/config/keybindings/builtins.ts')).toContain("'sample.openDemo'");
  const ui = repo.read('renderer/src/plugin-host/builtins.ts');
  expect(ui).toContain("await import('../../../plugins/sample/ui/commands')");
  expect(ui).toContain('run: commands.openDemo');
  expect(ui).toContain("import.meta.hot.accept('../../../plugins/sample/ui/commands.ts'");
  expect(ui).not.toContain('ui/index.tsx');
  expect(ui).not.toContain('panels:');
  // The ID is reserved on every host. A UI command has no hub import.
  expect(repo.read('backend/hosts/common/builtins.ts')).not.toContain('plugins/sample/');
  expect(repo.read('backend/hosts/machine/builtins.ts')).not.toContain('sample');
  expect(repo.read('renderer/src/plugin-host/coreCommands.ts')).not.toContain('sample');
  repo.writeFiles({
    'spec/plugin-distribution.json': JSON.stringify({ linked: ['sample', 'resident'], bundled: [] }),
    'plugins/resident/manifest.json': JSON.stringify({
      id: 'resident',
      build: true,
      order: 2,
      ui: 'core',
      publicContract: true,
      hub: { stateWorker: true },
      operation: 'machines',
      shortcuts: [{ id: 'app.example', section: 'app', order: 1, before: 'app.undo' }],
    }),
    'plugins/resident/hub/index.ts': 'export const residentPlugin=()=>({});',
    'plugins/resident/hub/declarations.ts': 'export const declarations={id:"resident",routes:[]};',
    'plugins/resident/build.ts': "import './ui/assetPath.ts';",
    'plugins/resident/ui/assetPath.ts': "export * from './Inbox';",
  });
  expect(() => discover(root)).toThrow('invalid build import');
  repo.writeFiles({
    'plugins/resident/ui/assetPath.ts': "export const path='/assets/icons/';",
    'plugins/resident/shared/contract.ts': 'export const limit = 1;',
    'plugins/resident/ui/index.ts': 'export const install = () => {};',
    'plugins/resident/ui/i18n/en.ts': dictionary('en', "'command.app.example':'Example'"),
    'plugins/resident/ui/i18n/zh-CN.ts': dictionary('zh-CN', "'command.app.example':'Example'"),
  });
  expect(() => discover(root)).toThrow('commands.ts');
  repo.write('plugins/resident/ui/commands.ts', "export const commands={'app.example':{run(){}}};");
  expect(() => discover(root)).toThrow('state-worker.ts');
  repo.write('plugins/resident/hub/state-worker.ts', "export function operations(data: {kind:'resident'}) {return {}}");
  await generate(root, false);
  expect(repo.read('backend/hosts/common/state-workers.ts')).toContain('/plugins/resident/hub/state-worker.ts');
  expect(repo.read('backend/hosts/common/builtins.ts')).not.toContain('state-worker');
  expect(repo.read('renderer/builtins.build.ts')).toContain('../plugins/resident/build.ts');
  expect(repo.read('renderer/src/plugin-host/builtins.ts')).not.toContain('resident/build');
  expect(repo.read('renderer/src/core/builtinContracts.ts')).toContain(
    "export * as resident from '../../../plugins/resident/shared/contract'",
  );
  const handlers = repo.read('renderer/src/plugin-host/coreCommands.ts');
  expect(handlers).toContain("commands_resident['app.example']");
  expect(handlers).not.toContain('ui/index');
  expect(handlers).not.toContain('sample');
  expect(repo.read('renderer/src/plugin-host/builtins.ts')).toContain("'app.example': 'resident'");
  repo.writeFiles({
    'spec/plugin-distribution.json': JSON.stringify({ linked: ['sample', 'resident', 'mixed'], bundled: [] }),
    'plugins/mixed/manifest.json': JSON.stringify({ id: 'mixed', order: 3, ui: 'startup', windowEntry: true }),
    'plugins/mixed/ui/index.ts': 'export const mixedPlugin = {};',
    'plugins/mixed/ui/i18n/en.ts': dictionary('en', "'mixed.title':'Mixed'"),
    'plugins/mixed/ui/i18n/zh-CN.ts': dictionary('zh-CN', "'mixed.title':'Mixed'"),
  });
  expect(() => discover(root)).toThrow('window.ts');
  repo.write('plugins/mixed/ui/window.ts', 'export const install = () => {};');
  await generate(root, false);
  const catalog = repo.read('renderer/src/plugin-host/builtins.ts');
  expect(catalog).toContain('builtinResidents = [install_resident, install_mixed]');
  expect(catalog).toContain("from '../../../plugins/mixed/ui/window'");
  expect(catalog).toContain("from '../../../plugins/mixed/ui/index'");

  if (process.platform !== 'win32') {
    const output = repo.path('renderer/src/plugin-host/builtins.ts');
    const outside = repo.path('unrelated.ts');
    unlinkSync(output);
    symlinkSync(outside, output);
    repo.write('backend/hosts/common/builtins.ts', 'prior');
    await expect(generate(root, false)).rejects.toThrow('linked');
    expect(existsSync(outside)).toBe(false);
    expect(repo.read('backend/hosts/common/builtins.ts')).toBe('prior');
    unlinkSync(output);
    repo.write('unrelated.ts', 'other');
    linkSync(outside, output);
    await expect(generate(root, false)).rejects.toThrow('linked');
    expect(repo.read('unrelated.ts')).toBe('other');
  }
});

test('creating a built-in first previews the fixed paths and never overwrites an existing feature', async () => {
  const repo = makeHostRepo('new-builtin-', {}, { withBuiltinScaffold: true });
  const { root } = repo;
  for (const bad of ['constructor', '../outside', 'a/b', 'Upper', 'aux', 'lpt2', 'a'.repeat(65)])
    await expect(createBuiltin(root, bad, 'command', true)).rejects.toThrow();
  await expect(createBuiltin(root, 'valid', 'unknown', true)).rejects.toThrow();
  const hostFiles = readdirSync(repo.path('renderer/src/plugin-host'));
  const plan = await createBuiltin(root, 'example', 'panel');
  expect(plan.files).toContain('plugins/example/ui/__tests__/example.test.ts');
  expect(readdirSync(repo.path('plugins'))).toEqual([]);
  expect(readdirSync(repo.path('renderer/src/plugin-host'))).toEqual(hostFiles);
  expect(await createBuiltin(root, 'example', 'panel', true)).toEqual({ ...plan, written: true });
  await createBuiltin(root, 'simple', 'command', true);
  expect(discover(root).map((e) => [e.id, e.panel, e.commands])).toEqual([
    ['example', 'Blocks', ['showStatus']],
    ['simple', undefined, ['showStatus']],
  ]);
  repo.write('plugins/example/ui/commands.ts', 'owned');
  await expect(createBuiltin(root, 'example', 'command', true)).rejects.toThrow('Occupied');
  expect(repo.read('plugins/example/ui/commands.ts')).toBe('owned');
  repo.mkdir('plugins/Another');
  await expect(createBuiltin(root, 'another', 'panel', true)).rejects.toThrow('Occupied');
  expect(readdirSync(repo.path('plugins'))).not.toContain('another');
  if (process.platform !== 'win32') {
    symlinkSync('example', repo.path('plugins/alias'));
    await expect(createBuiltin(root, 'alias', 'panel', true)).rejects.toThrow('Occupied');
  }
});

test('the old feature directories reject implementations, fixtures and tests', () => {
  const repo = makeHostRepo('package-placement-', {
    'renderer/src/plugin-host/platform/services.ts': '',
  });
  expect(discover(repo.root)).toEqual([]);
  for (const path of [
    'backend/features/sample/machine/testing.ts',
    'backend/features/sample/testdata/node.ts',
    'backend/features/sample/demo.test.ts',
    'backend/features/sample/machine/action.ts',
    'backend/features/new/hub.ts',
    'renderer/src/plugin-host/sample/view.tsx',
    'renderer/src/plugin-host/sample/__tests__/view.test.tsx',
    'renderer/src/plugin-host/sample/i18n/en.ts',
    'renderer/src/plugin-host/new/editor/theme.css',
  ]) {
    repo.write(path, '');
    expect(() => discover(repo.root)).toThrow('plugin implementation belongs under plugins/: ' + path);
    unlinkSync(repo.path(path));
  }
});

test('custom UI entries are package-owned and can coexist with explicit host wiring', () => {
  const entry = 'plugins/sample/ui/manifest.ts';
  const repo = makeHostRepo('package-entry-', {
    'backend/hosts/common/compose.ts': "import { sampleFeature } from '../../../plugins/sample/hub/index.ts';",
    'plugins/sample/manifest.json': JSON.stringify({ id: 'sample', order: 2, ui: 'lazy' }),
    'plugins/sample/ui/i18n/en.ts': dictionary('en', "'sample.title':'Sample'"),
    'plugins/sample/ui/i18n/zh-CN.ts': dictionary('zh-CN', "'sample.title':'Sample'"),
    [entry]: "import './view';",
  });
  expect(discover(repo.root).map((item) => item.id)).toEqual(['sample']);
  repo.writeFiles({
    [entry]: "import '../shared/contract.ts';",
    'plugins/sample/shared/contract.ts': 'export const limit=1;',
  });
  expect(discover(repo.root).map((item) => item.id)).toEqual(['sample']);
  for (const source of ["export * from './other';", "import type { X } from './types';", 'export const get=(id:string)=>import(id);']) {
    repo.write('plugins/sample/shared/contract.ts', source);
    expect(() => discover(repo.root)).toThrow('plugin contract must have zero imports');
  }
  for (const source of [
    '../../other/shared/contract.ts',
    '../shared/private.ts',
    '../../../renderer/src/plugin-host/other/view',
    '../../../backend/features/sample/hub',
    '../../other/ui/index',
  ]) {
    repo.write(entry, "import '" + source + "';");
    expect(() => discover(repo.root)).toThrow('invalid plugin import');
  }
});

test('local extension helpers keep workbench and native dependencies outside the worker', () => {
  const helper = 'plugins/sample/extension/lib/edit.ts';
  const repo = makeHostRepo('extension-', {
    'plugins/sample/manifest.json': JSON.stringify({ id: 'sample', order: 2, ui: 'lazy', extension: true }),
    'plugins/sample/ui/i18n/en.ts': dictionary('en', "'sample.title':'Sample'"),
    'plugins/sample/ui/i18n/zh-CN.ts': dictionary('zh-CN', "'sample.title':'Sample'"),
    'plugins/sample/ui/manifest.ts': '',
    'plugins/sample/shared/contract.ts': 'export const limit = 1;',
    'plugins/sample/extension/index.ts': "import '@workspace/services/rpc'; import './lib/edit';",
    [helper]: "import '../../shared/contract.ts';",
  });
  expect(discover(repo.root).map((entry) => entry.id)).toEqual(['sample']);
  for (const path of ['electron', 'node:fs', '../../ui/manifest', '../../../other/extension/lib/edit']) {
    repo.write(helper, "export * from '" + path + "';");
    expect(() => discover(repo.root)).toThrow('invalid extension plugin import');
  }
});

test('desktop contributions validate imports, endpoint contracts and generate desktop/src/plugins.ts and pluginEndpoints.ts', async () => {
  const validContract = `import { ALL_MODES, MAIN_ONLY, booleanSchema, voidSchema, type EndpointSpec } from '@workspace/desktop-contract/contract/schema';
export const desktopEndpoints = {
  ping: {
    name: 'shellfeat.ping',
    channel: 'desktop:plugin:shellfeat:ping',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: booleanSchema,
    fallback: false,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;`;

  const repo = makeHostRepo(
    'desktop-plugin-',
    {
      'spec/languages.json': '[]',
      'desktop/package.json': JSON.stringify({ devDependencies: { '@workspace/desktop-contract': 'link:../packages/desktop-contract' } }),
      'plugins/shellfeat/manifest.json': JSON.stringify({ id: 'shellfeat', order: 1, desktop: true }),
      'plugins/shellfeat/desktop/index.ts':
        "import type { DesktopPlugin } from '../../../desktop/src/pluginHost';\nexport const desktopPlugin: DesktopPlugin = { id: 'shellfeat', install() {} };",
      'plugins/shellfeat/desktop/contract.ts': validContract,
    },
    { dirs: ['backend/kernel/config/keybindings', 'renderer/src/i18n', 'renderer/src/core', 'desktop/src'] },
  );
  await generate(repo.root, false);
  await generate(repo.root, true);
  const generated = repo.read('desktop/src/plugins.ts');
  const endpoints = repo.read('desktop/src/pluginEndpoints.ts');
  expect(generated).toContain("import { desktopPlugin as desktop_shellfeat } from '../../plugins/shellfeat/desktop/index'");
  expect(generated).toContain("export { builtinDesktopPluginEndpoints } from './pluginEndpoints'");
  expect(generated).toContain('builtinDesktopPlugins: readonly DesktopPlugin[] = [desktop_shellfeat]');
  expect(endpoints).toContain("import { desktopEndpoints as endpoints_shellfeat } from '../../plugins/shellfeat/desktop/contract'");
  expect(endpoints).toContain('shellfeat: endpoints_shellfeat');

  // Out-of-namespace channels, core channel collisions, duplicate names/channels,
  // missing call result schemas and unsafe imports in desktop/contract.ts are rejected.
  for (const [bad, pattern] of [
    [validContract.replace('desktop:plugin:shellfeat:ping', 'desktop:plugin:other:ping'), 'outside namespace'],
    [validContract.replace('desktop:plugin:shellfeat:ping', 'desktop:metrics'), 'collides with core'],
    [validContract.replace("name: 'shellfeat.ping'", "name: 'metrics.sample'"), 'collides with core'],
    [validContract.replace("name: 'shellfeat.ping'", "name: 'other.ping'"), "must be 'shellfeat.ping'"],
    [
      validContract.replace(
        'ping: {',
        "ping: { name: 'shellfeat.ping', channel: 'desktop:plugin:shellfeat:ping', kind: 'send', params: voidSchema },\n  ping: {",
      ),
      'duplicate desktop plugin endpoint key',
    ],
    [
      validContract.replace(
        'ping: {',
        "pong: { name: 'shellfeat.pong', channel: 'desktop:plugin:shellfeat:ping', kind: 'send', params: voidSchema },\n  ping: {",
      ),
      'duplicate desktop plugin channel',
    ],
    [validContract.replace('result: booleanSchema,', ''), 'requires result schema'],
    [validContract.replace("kind: 'call',", "kind: 'event',"), 'invalid desktop plugin endpoint kind'],
    ["import fs from 'node:fs';\n" + validContract, 'invalid desktop plugin contract import'],
  ] as const) {
    repo.write('plugins/shellfeat/desktop/contract.ts', bad);
    expect(() => discover(repo.root), pattern).toThrow(pattern);
  }
  repo.write('plugins/shellfeat/desktop/contract.ts', validContract);

  repo.write('plugins/shellfeat/desktop/index.ts', "import '../../../renderer/src/host';");
  expect(() => discover(repo.root)).toThrow('invalid desktop plugin import');
  repo.write('plugins/shellfeat/desktop/index.ts', "import '../../../desktop/src/main/state';");
  expect(() => discover(repo.root)).toThrow('invalid desktop plugin import');
  repo.write('plugins/shellfeat/desktop/index.ts', "import '../../other/desktop/index';");
  expect(() => discover(repo.root)).toThrow('invalid desktop plugin import');

  repo.write('plugins/shellfeat/manifest.json', JSON.stringify({ id: 'shellfeat', order: 1, operation: 'files', hub: {} }));
  repo.write('plugins/shellfeat/hub/index.ts', 'export const shellfeatFeature = () => ({});');
  expect(() => discover(repo.root)).toThrow('undeclared desktop contribution');

  // With zero desktop plugins in the catalog, generated plugin tables stay empty
  // (removing inspection requires no core edits).
  const emptyRepo = makeHostRepo(
    'desktop-empty-',
    { 'spec/languages.json': '[]' },
    { dirs: ['backend/kernel/config/keybindings', 'renderer/src/i18n', 'renderer/src/core', 'desktop/src'] },
  );
  await generate(emptyRepo.root, false);
  await generate(emptyRepo.root, true);
  expect(emptyRepo.read('desktop/src/plugins.ts')).toContain('builtinDesktopPlugins: readonly DesktopPlugin[] = []');
  expect(emptyRepo.read('desktop/src/pluginEndpoints.ts')).toContain('builtinDesktopPluginEndpoints: PluginEndpointRegistry = {}');
});

test('native Rust plugins are auto-discovered, validated for Cargo.toml/Cargo.lock, and emitted without hardcoded lists', async () => {
  const packagedFast = {
    id: 'fast',
    version: '1.0.0',
    engines: { host: '^1.0.0' },
    api: 'workbench',
    entrypoints: { hub: 'hub/index.ts', machine: 'machine/index.ts' },
    order: 10,
    operation: 'search',
    hub: { host: 'extension', reload: false },
    machine: true,
    native: { rust: 'native', targets: ['machine'] },
    contributes: { routes: [], actions: ['search'] },
  };
  const repo = makeHostRepo(
    'native-plugin-',
    {
      'spec/languages.json': '[]',
      'plugins/fast/manifest.json': JSON.stringify(packagedFast),
      'plugins/fast/hub/index.ts': 'export const fastPlugin = () => ({ load: async () => ({}) });',
      'plugins/fast/hub/declarations.ts': 'export const declarations = { id: "fast", routes: [] };',
      'plugins/fast/machine/index.ts': 'export const fastMachine = () => ({ protocol: { id: "fast" }, start: () => ({ actions: {} }) });',
    },
    { dirs: ['backend/kernel/config/keybindings', 'renderer/src/i18n', 'renderer/src/core'] },
  );
  // Missing Cargo.toml / Cargo.lock fails discovery.
  expect(() => discover(repo.root)).toThrow();
  repo.writeFiles({
    'plugins/fast/native/Cargo.toml': '[package]\nname = "fast-native"\nversion = "0.1.0"\n',
    'plugins/fast/native/Cargo.lock': 'version = 4\n',
  });
  await generate(repo.root, false);
  await generate(repo.root, true);
  expect(repo.read('backend/hosts/common/native-plugins.ts')).toContain("id: 'fast', rust: 'plugins/fast/native', targets: ['machine']");

  // Undeclared plugins/<id>/native/Cargo.toml is rejected.
  const { native: _unused, ...withoutNative } = packagedFast;
  repo.write('plugins/fast/manifest.json', JSON.stringify(withoutNative));
  expect(() => discover(repo.root)).toThrow('undeclared native contribution');

  // Non-api builtin plugins cannot declare native addons (Principle 2).
  expect(() =>
    ordered([{ id: 'fast', order: 10, operation: 'search', hub: {}, machine: true, native: { rust: 'native', targets: ['machine'] } }]),
  ).toThrow('native addon requires a packaged api plugin');

  // Target mismatch (machine target without machine entry) is rejected.
  expect(() => ordered([{ ...packagedFast, machine: undefined }])).toThrow('native machine target requires machine contribution');
});
