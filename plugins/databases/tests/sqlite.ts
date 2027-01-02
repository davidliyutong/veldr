import { mkdirSync } from 'node:fs';
import { isAbsolute, join, posix } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { ActionContext } from '../../../backend/machine/feature.ts';
import { discard } from '../../../backend/shared/lib/log.ts';
import { tempDir } from '../../../backend/shared/testdata/tempdir.ts';

export function withSqlite<T>(path: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path);
  try {
    return run(db);
  } finally {
    db.close();
  }
}

export function tempSqlite(sql: string, path = join(tempDir('db-'), 'sample.sqlite')) {
  withSqlite(path, (db) => db.exec(sql));
  return path;
}

/** The machine actions see the same private home when called directly and through the hub. */
export function sqliteMachine() {
  const home = tempDir('db-machine-');
  const base = join(home, '.state');
  const work = join(home, 'project');
  mkdirSync(base);
  mkdirSync(work);
  const stop = new AbortController();
  const ctx: ActionContext = {
    instance: 'test',
    home,
    base,
    host: join(base, 'hosts', 'h'),
    run: join(base, 'run'),
    logger: discard,
    expand(path) {
      if (!path) throw new Error('empty path');
      if (path === '~') return home;
      if (path.startsWith('~/')) return posix.join(home, path.slice(2));
      return isAbsolute(path) ? path : posix.join(home, path);
    },
    environ: () => ({}),
    hcSocket: '',
    coreKind: async () => null,
    launchService: async () => {
      throw Error('unexpected service launch');
    },
    sessions: () => [],
    client: 'hub',
    session: {
      id: 1,
      client: 'hub',
      live: true,
      dialed: () => ({ open: 0, last: 0 }),
      ask: async () => {
        throw new Error('unused');
      },
    },
    signal: stop.signal,
  };
  return { ctx, work, stop };
}
