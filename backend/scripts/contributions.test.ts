import { expect, test } from 'bun:test';
import { unlinkSync, linkSync, existsSync, readdirSync, readFileSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { createBuiltin } from './create-builtin.ts';
import { ordered, discover, generate, validateLanguages, commandContributions } from './contributions.ts';

function dictionary(locale: string, body: string) {
  return 'export const ' + (locale === 'en' ? 'en' : 'zhCN') + ' = {\n' + body + '\n};';
}

const panel = { id: 'sample', order: 10, panel: 'ChartBar' };

test('a panel may ship alone, assembly is order independent and fails closed on ambiguity', () => {
  const b = { ...panel, id: 'second', order: 1, requires: ['sample'] };
  expect(ordered([panel, b])).toEqual(ordered([b, panel]));
  expect(ordered([b, panel]).map((e) => e.id)).toEqual(['sample', 'second']);
  for (const inputs of [
    [panel, panel],
    [{ id: 'widget', order: 1, ui: 'lazy', messageNamespaces: ['sample'] }, panel],
    [b],
    [{ ...panel, requires: ['second'] }, b],
    [{ ...panel, id: '../foo' }],
    [{ ...panel, machine: true }],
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
  ])
    expect(() => ordered(inputs)).toThrow();
  expect(() =>
    validateLanguages([
      { id: 'a', extensions: ['x'] },
      { id: 'b', extensions: ['x'] },
    ]),
  ).toThrow();
});

test('dependencies of a package absent from a host cannot reorder that host', () => {
  const first = { id: 'a', operation: 'files', machine: true, order: 2 };
  const last = { id: 'b', operation: 'files', machine: true, order: 3 };
  const view = { ...panel, order: 1, requires: ['b'] };
  const inputs = [last, view, first];
  for (const side of ['hub', 'machine'] as const) {
    expect(
      ordered(inputs, side)
        .filter((e) => e.operation)
        .map((e) => e.id),
    ).toEqual(['a', 'b']);
    expect(
      ordered([{ ...first, requires: ['sample'] }, view, last], side)
        .filter((e) => e.operation)
        .map((e) => e.id),
    ).toEqual(['b', 'a']);
  }
});

test('missing translations, overlapping legacy registrations and linked entries fail discovery', () => {
  const root = realpathSync(tempDir('plugin-'));
  const put = (path: string, text: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  put('plugins/sample/manifest.json', JSON.stringify(panel));
  put('backend/hosts/common/compose.ts', '');
  put('backend/hosts/machine/features.ts', '');
  mkdirSync(join(root, 'renderer/src/plugin-host'), { recursive: true });
  put('renderer/src/app/plugins.ts', '');
  put('plugins/sample/ui/index.tsx', '');
  const messages = "'sample.title':'a',\n'sample.description':'b',\n'command.view.panel.sample':'c'";
  put('plugins/sample/ui/i18n/en.ts', dictionary('en', messages));
  put('plugins/sample/ui/i18n/zh-CN.ts', '');
  expect(() => discover(root)).toThrow('translation');
  put('plugins/sample/ui/i18n/zh-CN.ts', dictionary('zh-CN', messages));
  expect(discover(root)).toHaveLength(1);
  put('plugins/sample/ui/providerPanels.ts', 'export const panels=[];');
  expect(() => discover(root)).toThrow('undeclared provider panels');
  unlinkSync(join(root, 'plugins/sample/ui/providerPanels.ts'));
  const dicts = (text: string) => {
    for (const lang of ['en', 'zh-CN']) put('plugins/sample/ui/i18n/' + lang + '.ts', dictionary(lang, text));
  };
  dicts(messages + ", /*\n'sample.extra':'comment'\n*/");
  expect(discover(root)).toHaveLength(1);
  dicts(messages + ", 'foreign.override':'no'");
  expect(() => discover(root)).toThrow('foreign message');
  put('plugins/sample/ui/i18n/zh-CN.ts', dictionary('zh-CN', messages.replace("'a'", "'{machine}'")));
  put('plugins/sample/ui/i18n/en.ts', dictionary('en', messages));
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
  put('plugins/sample/ui/index.ts', '');
  put('plugins/sample/manifest.json', JSON.stringify(legacy));
  dicts("'hostDialog.title':'Dialog'");
  expect(() => discover(root)).toThrow('foreign message');
  put('plugins/sample/manifest.json', JSON.stringify({ ...legacy, messageNamespaces: ['hostDialog'] }));
  expect(discover(root)).toHaveLength(1);
  put('plugins/sample/manifest.json', JSON.stringify(panel));
  dicts(messages);
  put('renderer/src/app/plugins.ts', 'const load=()=>import("../../../plugins/sample/ui/index.tsx");');
  expect(() => discover(root)).toThrow('already registered');
  put('renderer/src/app/plugins.ts', "import '../../../plugins/sample/ui';");
  expect(() => discover(root)).toThrow('already registered');
  if (process.platform !== 'win32') {
    symlinkSync('sample', join(root, 'plugins', 'linked'));
    expect(() => discover(root)).toThrow('linked input');
  }
});

test('a commented translation does not satisfy a required label', async () => {
  const root = realpathSync(tempDir('absent-message-'));
  for (const dir of ['plugins', 'renderer/src/app', 'renderer/src/plugin-host', 'backend/hosts/common', 'backend/hosts/machine'])
    mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'renderer/package.json'), JSON.stringify({ dependencies: { '@workspace/ui': 'link:../packages/ui' } }));
  for (const path of ['renderer/src/app/plugins.ts', 'backend/hosts/common/compose.ts', 'backend/hosts/machine/features.ts'])
    writeFileSync(join(root, path), '');
  writeFileSync(
    join(root, 'renderer/tsconfig.json'),
    JSON.stringify({ compilerOptions: { paths: { '@host/i18n': ['./src/plugin-host/i18n.ts'] } } }),
  );
  mkdirSync(join(root, 'renderer/src/plugin-host'), { recursive: true });
  writeFileSync(join(root, 'renderer/src/plugin-host/i18n.ts'), '');
  await createBuiltin(root, 'lost', 'command', true);
  for (const lang of ['en', 'zh-CN']) {
    const path = join(root, 'plugins/lost/ui/i18n/' + lang + '.ts');
    writeFileSync(
      path,
      dictionary(lang, "'lost.title':'Lost',\n'lost.description':'Description',\n/*\n'command.lost.showStatus':'missing'\n*/"),
    );
  }
  expect(() => discover(root)).toThrow('translation');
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
  const root = realpathSync(tempDir('command-builtin-'));
  function put(path: string, text: string) {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  const read = (path: string) => readFileSync(join(root, path), 'utf8');
  for (const dir of ['backend/kernel/config/keybindings', 'renderer/src/i18n', 'renderer/src/core'])
    mkdirSync(join(root, dir), { recursive: true });
  put('backend/hosts/common/compose.ts', '');
  put('backend/hosts/machine/features.ts', '');
  mkdirSync(join(root, 'renderer/src/plugin-host'), { recursive: true });
  put('renderer/src/app/plugins.ts', '');
  put('spec/languages.json', '[]');
  put('plugins/sample/manifest.json', JSON.stringify(command));
  put('plugins/sample/ui/commands.ts', 'export const commands={openDemo:()=>{}};');
  const messages = "'sample.title':'x',\n'sample.description':'x',\n";
  for (const lang of ['en', 'zh-CN']) put('plugins/sample/ui/i18n/' + lang + '.ts', dictionary(lang, messages));
  expect(() => discover(root)).toThrow('translation');
  for (const lang of ['en', 'zh-CN'])
    put('plugins/sample/ui/i18n/' + lang + '.ts', dictionary(lang, messages + "'command.sample.openDemo':'Open'"));
  await generate(root, false);
  await generate(root, true);
  expect(read('backend/kernel/config/keybindings/builtins.ts')).toContain("'sample.openDemo'");
  const ui = read('renderer/src/plugin-host/builtins.ts');
  expect(ui).toContain("await import('../../../plugins/sample/ui/commands')");
  expect(ui).toContain('run: commands.openDemo');
  expect(ui).toContain("import.meta.hot.accept('../../../plugins/sample/ui/commands.ts'");
  expect(ui).not.toContain('ui/index.tsx');
  expect(ui).not.toContain('panels:');
  expect(read('backend/hosts/common/builtins.ts')).not.toContain('sample');
  expect(read('backend/hosts/machine/builtins.ts')).not.toContain('sample');
  expect(read('renderer/src/plugin-host/coreCommands.ts')).not.toContain('sample');
  put(
    'plugins/resident/manifest.json',
    JSON.stringify({
      id: 'resident',
      build: true,
      order: 2,
      ui: 'core',
      publicContract: true,
      stateWorker: true,
      hub: 'provided',
      operation: 'machines',
      shortcuts: [{ id: 'app.example', section: 'app', order: 1, before: 'app.undo' }],
    }),
  );
  put('plugins/resident/build.ts', "import './ui/assetPath.ts';");
  put('plugins/resident/ui/assetPath.ts', "export * from './Inbox';");
  expect(() => discover(root)).toThrow('invalid build import');
  put('plugins/resident/ui/assetPath.ts', "export const path='/assets/icons/';");
  put('plugins/resident/shared/contract.ts', 'export const limit = 1;');
  put('plugins/resident/ui/index.ts', 'export const install = () => {};');
  for (const lang of ['en', 'zh-CN']) put('plugins/resident/ui/i18n/' + lang + '.ts', dictionary(lang, "'command.app.example':'Example'"));
  expect(() => discover(root)).toThrow('commands.ts');
  put('plugins/resident/ui/commands.ts', "export const commands={'app.example':{run(){}}};");
  expect(() => discover(root)).toThrow('state-worker.ts');
  put('plugins/resident/hub/state-worker.ts', "export function operations(data: {kind:'resident'}) {return {}}");
  await generate(root, false);
  expect(read('backend/hosts/common/state-workers.ts')).toContain('/plugins/resident/hub/state-worker.ts');
  expect(read('backend/hosts/common/builtins.ts')).not.toContain('state-worker');
  expect(read('renderer/builtins.build.ts')).toContain('../plugins/resident/build.ts');
  expect(read('renderer/src/plugin-host/builtins.ts')).not.toContain('resident/build');
  expect(read('renderer/src/core/builtinContracts.ts')).toContain("export * as resident from '../../../plugins/resident/shared/contract'");
  const handlers = read('renderer/src/plugin-host/coreCommands.ts');
  expect(handlers).toContain("commands_resident['app.example']");
  expect(handlers).not.toContain('ui/index');
  expect(handlers).not.toContain('sample');
  expect(read('renderer/src/plugin-host/builtins.ts')).toContain("'app.example': 'resident'");
  put('plugins/mixed/manifest.json', JSON.stringify({ id: 'mixed', order: 3, ui: 'startup', windowEntry: true }));
  put('plugins/mixed/ui/index.ts', 'export const mixedPlugin = {};');
  for (const lang of ['en', 'zh-CN']) put('plugins/mixed/ui/i18n/' + lang + '.ts', dictionary(lang, "'mixed.title':'Mixed'"));
  expect(() => discover(root)).toThrow('window.ts');
  put('plugins/mixed/ui/window.ts', 'export const install = () => {};');
  await generate(root, false);
  const catalog = read('renderer/src/plugin-host/builtins.ts');
  expect(catalog).toContain('builtinResidents = [install_resident, install_mixed]');
  expect(catalog).toContain("from '../../../plugins/mixed/ui/window'");
  expect(catalog).toContain("from '../../../plugins/mixed/ui/index'");

  if (process.platform !== 'win32') {
    const output = join(root, 'renderer/src/plugin-host/builtins.ts');
    const outside = join(root, 'unrelated.ts');
    unlinkSync(output);
    symlinkSync(outside, output);
    put('backend/hosts/common/builtins.ts', 'prior');
    await expect(generate(root, false)).rejects.toThrow('linked');
    expect(existsSync(outside)).toBe(false);
    expect(read('backend/hosts/common/builtins.ts')).toBe('prior');
    unlinkSync(output);
    writeFileSync(outside, 'other');
    linkSync(outside, output);
    await expect(generate(root, false)).rejects.toThrow('linked');
    expect(read('unrelated.ts')).toBe('other');
  }
});

test('creating a built-in first previews the fixed paths and never overwrites an existing feature', async () => {
  const root = realpathSync(tempDir('new-builtin-'));
  for (const dir of ['plugins', 'renderer/src/app', 'renderer/src/plugin-host', 'backend/hosts/common', 'backend/hosts/machine'])
    mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, 'renderer/package.json'), JSON.stringify({ dependencies: { '@workspace/ui': 'link:../packages/ui' } }));
  for (const path of ['renderer/src/app/plugins.ts', 'backend/hosts/common/compose.ts', 'backend/hosts/machine/features.ts'])
    writeFileSync(join(root, path), '');
  for (const bad of ['constructor', '../outside', 'a/b', 'Upper', 'aux', 'lpt2', 'a'.repeat(65)])
    await expect(createBuiltin(root, bad, 'command', true)).rejects.toThrow();
  await expect(createBuiltin(root, 'valid', 'unknown', true)).rejects.toThrow();
  writeFileSync(
    join(root, 'renderer/tsconfig.json'),
    JSON.stringify({ compilerOptions: { paths: { '@host/i18n': ['./src/plugin-host/i18n.ts'] } } }),
  );
  mkdirSync(join(root, 'renderer/src/plugin-host'), { recursive: true });
  writeFileSync(join(root, 'renderer/src/plugin-host/i18n.ts'), '');
  const hostFiles = readdirSync(join(root, 'renderer/src/plugin-host'));
  const plan = await createBuiltin(root, 'example', 'panel');
  expect(plan.files).toContain('plugins/example/ui/__tests__/example.test.ts');
  expect(readdirSync(join(root, 'plugins'))).toEqual([]);
  expect(readdirSync(join(root, 'renderer/src/plugin-host'))).toEqual(hostFiles);
  expect(await createBuiltin(root, 'example', 'panel', true)).toEqual({ ...plan, written: true });
  await createBuiltin(root, 'simple', 'command', true);
  expect(discover(root).map((e) => [e.id, e.panel, e.commands])).toEqual([
    ['example', 'Blocks', ['showStatus']],
    ['simple', undefined, ['showStatus']],
  ]);
  const file = join(root, 'plugins/example/ui/commands.ts');
  writeFileSync(file, 'owned');
  await expect(createBuiltin(root, 'example', 'command', true)).rejects.toThrow('Occupied');
  expect(readFileSync(file, 'utf8')).toBe('owned');
  mkdirSync(join(root, 'plugins/Another'));
  await expect(createBuiltin(root, 'another', 'panel', true)).rejects.toThrow('Occupied');
  expect(readdirSync(join(root, 'plugins'))).not.toContain('another');
  if (process.platform !== 'win32') {
    symlinkSync('example', join(root, 'plugins/alias'));
    await expect(createBuiltin(root, 'alias', 'panel', true)).rejects.toThrow('Occupied');
  }
});

test('the old feature directories reject implementations, fixtures and tests', () => {
  const root = realpathSync(tempDir('package-placement-'));
  const put = (path: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '');
  };
  mkdirSync(join(root, 'plugins'));
  for (const path of [
    'backend/hosts/common/compose.ts',
    'backend/hosts/machine/features.ts',
    'renderer/src/app/plugins.ts',
    'renderer/src/plugin-host/platform/services.ts',
  ])
    put(path);
  expect(discover(root)).toEqual([]);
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
    put(path);
    expect(() => discover(root)).toThrow('plugin implementation belongs under plugins/: ' + path);
    unlinkSync(join(root, path));
  }
});

test('custom UI entries are package-owned and can coexist with explicit host wiring', () => {
  const root = realpathSync(tempDir('package-entry-'));
  const put = (path: string, source: string) => {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, source);
  };
  put('backend/hosts/common/compose.ts', "import { sampleFeature } from '../../../plugins/sample/hub/index.ts';");
  put('backend/hosts/machine/features.ts', '');
  mkdirSync(join(root, 'renderer/src/plugin-host'), { recursive: true });
  put('renderer/src/app/plugins.ts', '');
  put('plugins/sample/manifest.json', JSON.stringify({ id: 'sample', order: 2, ui: 'lazy' }));
  for (const locale of ['en', 'zh-CN']) put('plugins/sample/ui/i18n/' + locale + '.ts', dictionary(locale, "'sample.title':'Sample'"));
  const entry = 'plugins/sample/ui/manifest.ts';
  put(entry, "import './view';");
  expect(discover(root).map((item) => item.id)).toEqual(['sample']);
  put(entry, "import '../shared/contract.ts';");
  put('plugins/sample/shared/contract.ts', 'export const limit=1;');
  expect(discover(root).map((item) => item.id)).toEqual(['sample']);
  for (const source of ["export * from './other';", "import type { X } from './types';", 'export const get=(id:string)=>import(id);']) {
    put('plugins/sample/shared/contract.ts', source);
    expect(() => discover(root)).toThrow('plugin contract must have zero imports');
  }
  for (const source of [
    '../../other/shared/contract.ts',
    '../shared/private.ts',
    '../../../renderer/src/plugin-host/other/view',
    '../../../backend/features/sample/hub',
    '../../other/ui/index',
  ]) {
    put(entry, "import '" + source + "';");
    expect(() => discover(root)).toThrow('invalid plugin import');
  }
});
