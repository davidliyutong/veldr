import { expect } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { extended } from '../shared/testdata/extended.ts';
import { tempDir } from '../shared/testdata/tempdir.ts';
import { stateReferences, storeReferences } from './state-references.ts';

extended(
  'owner references follow a re-export and an alias without merging unrelated methods or executing sources',
  async () => {
    const root = tempDir('owner-refs-');
    const files = new Set<string>();
    const save = (name: string, source: string) => {
      const path = 'renderer/src/' + name + '.ts';
      files.add(path);
      writeFileSync(join(root, path), source);
      return path;
    };
    mkdirSync(join(root, 'renderer/src'), { recursive: true });
    writeFileSync(join(root, 'renderer/tsconfig.json'), JSON.stringify({ compilerOptions: { types: [], noLib: true }, include: ['src'] }));
    writeFileSync(
      join(root, 'renderer/tsconfig.test.json'),
      JSON.stringify({ compilerOptions: { types: [], noLib: true }, files: ['src/other.ts'] }),
    );
    const owner = save(
      'owner',
      `export class Store { update(value:string){} }
export function read(){return new Store()}
export class Different { update(){} }`,
    );
    save('index', "export {read as load} from './owner';");
    const caller = save(
      'view',
      `import {load as get} from './index';
throw Error('must not execute');
get().update('private-text');
const callback=get().update;`,
    );
    mkdirSync(join(root, 'mobile/src'), { recursive: true });
    writeFileSync(join(root, 'mobile/tsconfig.json'), JSON.stringify({ compilerOptions: { types: [], noLib: true }, include: ['src'] }));
    files.add('mobile/src/app.ts');
    writeFileSync(join(root, 'mobile/src/app.ts'), "import {load} from '../../renderer/src/index';load().update('private-text');");
    save('other', 'class Other {update(){}};new Other().update();');
    save('hidden', "import {read} from './owner';read().update('private-text');");
    files.delete('renderer/src/hidden.ts');
    const result = await stateReferences(root, owner, 'update', files);
    const [main, test] = result.projects;
    expect(main!.matches).toHaveLength(2);
    expect(main!.matches[0]!.references).toEqual([
      { path: caller, line: 3, column: 7, kind: 'call' },
      { path: caller, line: 4, column: 22, kind: 'reference' },
    ]);
    expect(main!.matches[0]!.omitted).toBe(1);
    expect(main!.matches[1]!.references).toEqual([]);
    expect(test).toMatchObject({ included: false, matches: [] });
    expect(JSON.stringify(result)).not.toContain('private-text');
    expect(result.projects).toHaveLength(2);
    const cross = await stateReferences(root, owner, 'update', files, true);
    const mobile = cross.projects.find((p) => p.config === 'mobile/tsconfig.json');
    expect(mobile?.matches[0]?.references).toEqual([expect.objectContaining({ path: 'mobile/src/app.ts', kind: 'call' })]);
    expect(JSON.stringify(cross)).not.toContain('private-text');
    const usage = await stateReferences(root, owner, 'read', files);
    expect(usage.projects[0]!.matches[0]!.references.filter((r) => r.kind === 'call').map((r) => r.path)).toEqual([caller, caller]);
    // Await compiler I/O outside the matcher so Bun can drain RPC replies.
    const absent = await stateReferences(root, owner, 'unknown', files).catch((error: unknown) => error);
    expect(absent).toBeInstanceOf(Error);
    expect(String(absent)).toContain('No matching declaration');
    await expect(stateReferences(root, owner, '../bad', files)).rejects.toThrow('identifier');
  },
  30000,
);

extended(
  'owner fields distinguish assignment, mutation and incidental references',
  async () => {
    const root = tempDir('owner-fields-');
    mkdirSync(join(root, 'renderer/src'), { recursive: true });
    writeFileSync(
      join(root, 'renderer/tsconfig.json'),
      JSON.stringify({ compilerOptions: { types: [], noLib: true }, include: ['src', '../plugins/*/ui/*.ts'] }),
    );
    const owner = 'plugins/example/ui/store.ts';
    mkdirSync(join(root, 'plugins/example/ui'), { recursive: true });
    writeFileSync(
      join(root, owner),
      `interface State { count?: number }
declare const state: State;
state.count = 1;
state.count += 1;
++state.count;
state.count--;
if (state.count === 2) delete state.count;
const value = state.count;
state.count!.toString();
(state.count) = 0;
state.count ??= 1;`,
    );
    const result = await stateReferences(root, owner, 'count', new Set([owner]));
    expect(result.projects[0]!.matches[0]!.references.map((r) => [r.line, r.kind])).toEqual([
      [3, 'write'],
      [4, 'read-write'],
      [5, 'read-write'],
      [6, 'read-write'],
      [7, 'reference'],
      [7, 'delete'],
      [8, 'reference'],
      [9, 'reference'],
      [10, 'write'],
      [11, 'read-write'],
    ]);
  },
  30000,
);

extended(
  'database locations follow the shared type and withhold SQL and arguments',
  async () => {
    const root = tempDir('owner-store-');
    mkdirSync(join(root, 'backend/shared/store'), { recursive: true });
    mkdirSync(join(root, 'plugins/sample/hub'), { recursive: true });
    const owner = 'plugins/sample/hub/ledger.ts';
    const host = 'backend/host.ts';
    const store = 'backend/shared/store/store.ts';
    const files = new Set([store, owner, host]);
    writeFileSync(
      join(root, 'backend/tsconfig.bun.json'),
      JSON.stringify({ compilerOptions: { types: [], noLib: true }, include: ['**/*.ts', '../plugins/*/hub/*.ts'] }),
    );
    writeFileSync(
      join(root, store),
      `export class DB {
   run(sql:string){}
   get<T>(sql:string): T | null {return null}
   migrate(feature:string){}
 }`,
    );
    writeFileSync(
      join(root, owner),
      `import type {DB as Store} from '../../../backend/shared/store/store';
 export function read(connection:Store, generated:string){
   connection.run('  upDate private_table set secret = 2');
   connection.get<number>(\`SELECT secret FROM private_table\`);
   connection.run(generated);
   connection.get('select' + generated);
   class DB {run(sql:string){}}
   new DB().run('delete from private_table');
   const table=new Map();
   table.get('secret');
   throw Error('must not execute');
 }`,
    );
    writeFileSync(
      join(root, host),
      `import {DB} from './shared/store/store';
 new DB().migrate('private_table');`,
    );
    const result = await storeReferences(root, owner, [host, 'backend/hidden.ts'], files);
    const sources = result.projects[0]!.sources;
    expect(sources.map((s) => s.path)).toEqual([owner, host]);
    expect(sources[0]!.calls.map((c) => [c.method, c.keyword, c.line])).toEqual([
      ['run', 'UPDATE', 3],
      ['get', 'SELECT', 4],
      ['run', undefined, 5],
      ['get', undefined, 6],
    ]);
    expect(sources[1]!.calls).toMatchObject([{ method: 'migrate', line: 2 }]);
    const report = JSON.stringify(result);
    for (const text of ['private_table', 'secret', 'must not execute', 'hidden.ts']) expect(report).not.toContain(text);
    await expect(storeReferences(root, 'renderer/src/test.ts', [], files)).rejects.toThrow('backend state owner');
  },
  30000,
);
