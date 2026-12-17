import { expect } from 'bun:test';
import { extended } from '../shared/testdata/extended.ts';
import { stateReferences, storeReferences } from './state-references.ts';
import { makeTestRepo } from './test-repo.ts';

const minimalTsconfig = (extra: Record<string, unknown>) => JSON.stringify({ compilerOptions: { types: [], noLib: true }, ...extra });

extended(
  'owner references follow a re-export and an alias without merging unrelated methods or executing sources',
  async () => {
    const owner = 'renderer/src/owner.ts';
    const caller = 'renderer/src/view.ts';
    const root = makeTestRepo('owner-refs-', {
      'renderer/tsconfig.json': minimalTsconfig({ include: ['src'] }),
      'renderer/tsconfig.test.json': minimalTsconfig({ files: ['src/other.ts'] }),
      [owner]: `export class Store {
  update(value:string){
    const update = () => {};
    for (const read of [update]) read();
  }
}
export function read(){
  function update(){}
  return new Store();
}
export class Different { update(){} }`,
      'renderer/src/index.ts': "export {read as load} from './owner';",
      [caller]: `import {load as get} from './index';
throw Error('must not execute');
get().update('private-text');
const callback=get().update;`,
      'mobile/tsconfig.json': minimalTsconfig({ include: ['src'] }),
      'mobile/src/app.ts': "import {load} from '../../renderer/src/index';load().update('private-text');",
      'renderer/src/other.ts': 'class Other {update(){}};new Other().update();',
      'renderer/src/hidden.ts': "import {read} from './owner';read().update('private-text');",
    });
    const files = new Set([owner, 'renderer/src/index.ts', caller, 'mobile/src/app.ts', 'renderer/src/other.ts']);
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
    const owner = 'plugins/example/ui/store.ts';
    const root = makeTestRepo(
      'owner-fields-',
      {
        'renderer/tsconfig.json': minimalTsconfig({ include: ['src', '../plugins/*/ui/*.ts'] }),
        [owner]: `interface State { count?: number }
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
      },
      { dirs: ['renderer/src'] },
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
    const owner = 'plugins/sample/hub/ledger.ts';
    const host = 'backend/host.ts';
    const store = 'backend/shared/store/store.ts';
    const files = new Set([store, owner, host]);
    const root = makeTestRepo('owner-store-', {
      'backend/tsconfig.bun.json': minimalTsconfig({ include: ['**/*.ts', '../plugins/*/hub/*.ts'] }),
      [store]: `export class DB {
   run(sql:string){}
   get<T>(sql:string): T | null {return null}
   migrate(feature:string){}
 }`,
      [owner]: `import type {DB as Store} from '../../../backend/shared/store/store';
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
      [host]: `import {DB} from './shared/store/store';
 new DB().migrate('private_table');`,
    });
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
