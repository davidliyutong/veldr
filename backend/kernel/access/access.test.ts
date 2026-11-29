import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openShared } from '#shared/store/index.ts';
import { Access, atLeast, DEFAULT_GRANTS, type Grant } from './index.ts';
import { loadGrants } from './store.ts';

const dirs: string[] = [];
const temp = () => {
  const d = fs.mkdtempSync(join(tmpdir(), 'access-'));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

describe('levels', () => {
  test('are ordered view < operate < admin; none allows nothing', () => {
    expect(atLeast('admin', 'operate')).toBe(true);
    expect(atLeast('operate', 'operate')).toBe(true);
    expect(atLeast('view', 'operate')).toBe(false);
    expect(atLeast('view', 'view')).toBe(true);
    expect(atLeast(undefined, 'view')).toBe(false);
  });
});

describe('Access', () => {
  test('the default grant makes every user admin', () => {
    const a = new Access(DEFAULT_GRANTS);
    expect(a.levelOf({}, 'browser')).toBe('admin');
    expect(a.levelOf({ user: 'ann' }, 'browser')).toBe('admin');
  });

  test("the desktop app's windows are admin whatever the grants", () => {
    expect(new Access([]).levelOf({}, 'desktop')).toBe('admin');
    expect(new Access([{ subject: '*', tag: '*', level: 'view' }]).levelOf({}, 'desktop')).toBe('admin');
  });

  test('without a grant that applies a browser has no level', () => {
    expect(new Access([]).levelOf({ user: 'ann' }, 'browser')).toBeUndefined();
    expect(new Access([{ subject: 'bob', tag: '*', level: 'admin' }]).levelOf({ user: 'ann' }, 'browser')).toBeUndefined();
    expect(new Access([{ subject: 'ann', tag: '*', level: 'admin' }]).levelOf({}, 'browser')).toBeUndefined();
  });

  test('the highest level among the grants of the user and of every user on the tags applies', () => {
    const grants: Grant[] = [
      { subject: '*', tag: '*', level: 'view' },
      { subject: 'ann', tag: 'gpu', level: 'operate' },
      { subject: 'ann', tag: 'prod', level: 'admin' },
    ];
    const a = new Access(grants);
    expect(a.levelOf({ user: 'ann' }, 'browser')).toBe('view');
    expect(a.levelOf({ user: 'ann' }, 'browser', ['gpu'])).toBe('operate');
    expect(a.levelOf({ user: 'ann' }, 'browser', ['gpu', 'prod'])).toBe('admin');
    expect(a.levelOf({ user: 'bob' }, 'browser', ['gpu', 'prod'])).toBe('view');
  });

  test('a grant of an unknown level is ignored', () => {
    expect(new Access([{ subject: '*', tag: '*', level: 'root' as never }]).levelOf({}, 'browser')).toBeUndefined();
  });

  test('hasNamedSubjects distinguishes wildcard-only from per-user grants', () => {
    expect(new Access(DEFAULT_GRANTS).hasNamedSubjects()).toBe(false);
    expect(new Access([{ subject: '*', tag: '*', level: 'view' }]).hasNamedSubjects()).toBe(false);
    expect(new Access([{ subject: 'ann', tag: '*', level: 'admin' }]).hasNamedSubjects()).toBe(true);
  });
});

describe('loadGrants', () => {
  test('a new database holds the default grant, and keeps what is in it', () => {
    const p = join(temp(), 'hub.db');
    expect(loadGrants(p)).toEqual([...DEFAULT_GRANTS]);
    const db = openShared(p);
    db.run(`UPDATE access_grants SET level = 'view'`);
    db.run(`INSERT INTO access_grants (subject, tag, level) VALUES ('ann', 'gpu', 'operate'), ('bob', '*', 'root')`);
    db.close();
    expect(loadGrants(p)).toEqual([
      { subject: '*', tag: '*', level: 'view' },
      { subject: 'ann', tag: 'gpu', level: 'operate' },
    ]);
  });

  test('grants a newer program migrated further are read', () => {
    const p = join(temp(), 'hub.db');
    loadGrants(p);
    const db = openShared(p);
    db.run(`UPDATE store_features SET version = 9 WHERE feature = 'access'`);
    db.close();
    expect(loadGrants(p)).toEqual([...DEFAULT_GRANTS]);
  });
});
