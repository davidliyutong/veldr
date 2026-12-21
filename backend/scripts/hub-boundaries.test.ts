import { expect, test } from 'bun:test';
import { hubImports } from './hub-boundaries.ts';
import { createTestRepo } from './test-repo.ts';

test('a contract authorizes only its declared side and entry, including re-exports and type imports', () => {
  const repo = createTestRepo(
    {
      'backend/package.json': '{"dependencies":{}}',
      'backend/plugin-api/plugin.ts': 'export const token = 1;',
      'plugins/a/hub/index.ts': "import {token} from '../../b/shared/public.ts';",
      'plugins/a/machine/index.ts': "require('../../b/shared/public.ts');",
      'plugins/b/shared/public.ts': "export * from './nested.ts';",
      'plugins/b/shared/nested.ts': 'export const token = 1;',
    },
    { realpath: true },
  );
  const provider = { id: 'b', exports: { hub: ['shared/public.ts'], machine: ['shared/public.ts'] } };
  const consumer = { id: 'a', contracts: { hub: ['b'] } };
  expect(hubImports(repo.root, [consumer, provider])).toEqual(['machine:plugins/a/machine/index.ts -> plugins/b/shared/public.ts']);
  const both = [{ ...consumer, contracts: { ...consumer.contracts, machine: ['b'] } }, provider];
  expect(hubImports(repo.root, both)).toEqual([]);
  repo.write('plugins/b/shared/nested.ts', "export * from '../../../backend/plugin-api/plugin.ts';");
  expect(hubImports(repo.root, both)).toEqual(['machine:plugins/b/shared/nested.ts -> backend/plugin-api/plugin.ts']);
  repo.write('plugins/b/shared/nested.ts', "export type { X } from './missing.ts';");
  expect(hubImports(repo.root, both)).toEqual([
    'hub:plugins/b/shared/nested.ts -> unresolved ./missing.ts',
    'machine:plugins/b/shared/nested.ts -> unresolved ./missing.ts',
  ]);
});

test('an implementation cannot be hidden behind a declaration, a backend alias or a computed import', () => {
  const repo = createTestRepo(
    {
      'backend/package.json': '{"dependencies":{}}',
      'backend/kernel/private.ts': '',
      'plugins/a/hub/declarations.ts': "export * from '../shared/api.ts';",
      'plugins/a/shared/api.ts': "export * from '../hub/index.ts';",
      'plugins/a/hub/index.ts': "import(name);require('#kernel/private.ts');",
    },
    { realpath: true },
  );
  expect(hubImports(repo.root, [{ id: 'a' }])).toEqual([
    'hub:plugins/a/hub/index.ts -> <computed>',
    'hub:plugins/a/hub/index.ts -> backend/kernel/private.ts',
    'hub:plugins/a/shared/api.ts -> plugins/a/hub/index.ts',
  ]);
});

test('a dependency exposes only its published contract, including for type-only imports', () => {
  const repo = createTestRepo(
    {
      'backend/package.json': '{}',
      'plugins/demo/hub/index.ts': [
        "import '../../second/protocol.ts';",
        "import '../../second/hub/private.ts';",
        "import type { Secret } from '../../second/hub/other.ts';",
      ].join('\n'),
      'plugins/second/protocol.ts': 'export const kind=1;',
      'plugins/second/hub/private.ts': '',
      'plugins/second/hub/other.ts': 'export interface Secret {}',
    },
    { realpath: true },
  );
  expect(
    hubImports(repo.root, [
      { id: 'demo', hub: { uses: ['second'] } },
      { id: 'second', exports: { hub: ['protocol.ts'] } },
    ]),
  ).toEqual([
    'hub:plugins/demo/hub/index.ts -> plugins/second/hub/other.ts',
    'hub:plugins/demo/hub/index.ts -> plugins/second/hub/private.ts',
  ]);
});

test('a private protocol cannot depend on registrations and a machine cannot reach a hub facade through the backend', () => {
  const repo = createTestRepo(
    {
      'backend/package.json': '{}',
      'backend/plugin-api/owned/machines.ts': 'export const name = 1;',
      'backend/plugin-api/settings.ts': 'export const name = 2;',
      'backend/shared/portable.ts': "export type { name } from '../plugin-api/settings.ts';",
      'backend/machine/helpers.ts': "export * from '#shared/portable.ts';",
      'plugins/a/hub/index.ts': "import '../protocol.ts';import '../../../backend/plugin-api/owned/machines.ts';",
      'plugins/a/hub/declarations.ts': 'export const declarations = {};',
      'plugins/a/protocol.ts': "export * from './shared/protocol.ts';",
      'plugins/a/shared/protocol.ts': "export * from '../hub/declarations.ts';",
      'plugins/a/machine/secondary.ts': "import helper = require('../../../backend/machine/helpers.ts');require(target);",
    },
    { realpath: true },
  );
  expect(hubImports(repo.root, [{ id: 'a' }])).toEqual([
    'hub:plugins/a/hub/index.ts -> backend/plugin-api/owned/machines.ts',
    'hub:plugins/a/shared/protocol.ts -> plugins/a/hub/declarations.ts',
    'machine:backend/shared/portable.ts -> backend/plugin-api/settings.ts',
    'machine:plugins/a/machine/secondary.ts -> <computed>',
  ]);
});
