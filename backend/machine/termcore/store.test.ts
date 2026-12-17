import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { tempDir } from '#shared/testdata/tempdir.ts';
import { DatabaseSync } from 'node:sqlite';
import { TermcoreStore, newPersistedTerminal } from './store.ts';

// An unrelated view field cannot hide the split's terminal addresses.
const root = { view: {}, split: 'horizontal', children: [{ terminal: 't2' }, { terminal: 't61' }] };
const layout = { version: 2, workspaces: [{ id: 'w', tabs: [{ root }] }] };

test('the legacy address floor includes closed tabs and survives an identical retry and reopen', () => {
  const path = join(tempDir('core-import-'), 'state.db');
  let store = TermcoreStore.open(path);
  try {
    store.importLegacyLayout(layout, ['t13']);
    store.close();
    store = TermcoreStore.open(path);
    store.importLegacyLayout(layout, ['t13']);
    expect(store.getDoc('layout')).toMatchObject({ value: layout, version: 1 });
    expect(store.nextAddress()).toBe('t62');
    store.importLegacyLayout(null, ['t84']);
    expect(store.nextAddress()).toBe('t85');
    expect(store.getDoc('layout').version).toBe(1);
    const tooHigh = 't9007199254740993';
    const tabs = [{ root: { terminal: tooHigh } }];
    expect(() => store.importLegacyLayout(layout, [tooHigh])).toThrow('invalid terminal address');
    expect(() => store.importLegacyLayout({ ...layout, tabs }, [])).toThrow('invalid terminal address');
    expect(() => store.importLegacyLayout({ ...layout, workspaces: [...layout.workspaces, { id: 'w', tabs }] }, [])).toThrow(
      'invalid terminal address',
    );
    expect(store.nextAddress()).toBe('t86');
  } finally {
    store.close();
  }
});

test('the reopened import checks the prior high water mark and allocation refuses corrupt or exhausted counters', () => {
  const path = join(tempDir('core-counter-'), 'state.db');
  const store = TermcoreStore.open(path);
  let floor: number;
  try {
    store.ensureNextAddressAbove('t120');
    floor = store.importLegacyLayout(layout, ['t13'], undefined, 'import');
    expect(floor).toBe(120);
  } finally {
    store.close();
  }
  for (const value of ['120', '61', '120junk', String(Number.MAX_SAFE_INTEGER)]) {
    const db = new DatabaseSync(path);
    try {
      db.prepare("UPDATE meta SET value=? WHERE key='next_addr'").run(value);
    } finally {
      db.close();
    }
    const reopened = TermcoreStore.open(path);
    try {
      const check = () => reopened.verifyLegacyImport('import', layout, floor);
      if (value === '120') check();
      else expect(check).toThrow();
      if (value === '120junk' || value === String(Number.MAX_SAFE_INTEGER)) expect(() => reopened.nextAddress()).toThrow();
    } finally {
      reopened.close();
    }
  }
});

test('a replacement marker follows one program and is retired with its record', () => {
  const path = join(tempDir('restored-shell-'), 'state.db');
  const shell = newPersistedTerminal('t14', { pid: 123, created_ms: 10 });
  const db = TermcoreStore.open(path);
  try {
    db.saveReplacement(shell);
    expect(db.listTerminals()[0]?.restored_shell).toBe(true);
    db.upsertTerminal({ ...shell, created_ms: 11 });
    expect(db.getTerminal('t14')?.restored_shell).toBeUndefined();
    db.pruneReplacementMarkers();
    db.upsertTerminal(shell);
    expect(db.getTerminal('t14')?.restored_shell).toBeUndefined();
    db.saveReplacement(shell);
    db.deleteTerminal('t14');
    db.upsertTerminal(shell);
    expect(db.getTerminal('t14')?.restored_shell).toBeUndefined();
  } finally {
    db.close();
  }
});

test('a failed layout commit rolls back the allocation floor too', () => {
  const path = join(tempDir('core-import-fail-'), 'state.db');
  const store = TermcoreStore.open(path);
  try {
    expect(store.nextAddress()).toBe('t1');
    const db = new DatabaseSync(path);
    try {
      db.exec("CREATE TRIGGER fail_doc BEFORE INSERT ON docs BEGIN SELECT RAISE(ABORT,'disk unavailable'); END");
    } finally {
      db.close();
    }
    expect(() => store.importLegacyLayout(layout, ['t99'])).toThrow('disk unavailable');
    expect(store.nextAddress()).toBe('t2');
    expect(store.getDoc('layout').version).toBe(0);
  } finally {
    store.close();
  }
});

test('an offline import cannot hide recoverable programs or replace a known layout with a missing document', () => {
  const store = TermcoreStore.open(join(tempDir('core-recovery-'), 'state.db'));
  try {
    store.upsertTerminal(newPersistedTerminal('t5', { state: 'finished', keep: true, reason: 'holder_lost' }));
    expect(() => store.importLegacyLayout(layout, [], undefined, 'sample')).toThrow('recovery pending');
    store.deleteTerminal('t5');
    store.importLegacyLayout(layout, [], undefined, 'sample');
    expect(() => store.importLegacyLayout(null, ['t100'], undefined, 'second')).toThrow('layout missing');
    expect(store.legacyImport()).toBe('sample');
    expect(store.nextAddress()).toBe('t62');
  } finally {
    store.close();
  }
});

test('retry after a failed stop preserves layout version on identical state and keeps addresses strictly monotonic across edits', () => {
  const path = join(tempDir('core-retry-'), 'state.db');

  // First attempt writes layout + watermark + fingerprint.
  let store = TermcoreStore.open(path);
  try {
    expect(store.importLegacyLayout(layout, ['t13'], undefined, 'fp-1')).toBe(61);
    expect(store.getDoc('layout')).toMatchObject({ value: layout, version: 1 });
  } finally {
    store.close();
  }

  // Case A: identical retry after failed stop keeps version 1 and watermark 61.
  store = TermcoreStore.open(path);
  try {
    store.verifyLegacyImport('fp-1', layout, 61);
    expect(store.importLegacyLayout(layout, ['t13'], undefined, 'fp-1')).toBe(61);
    expect(store.getDoc('layout')).toMatchObject({ value: layout, version: 1 });
  } finally {
    store.close();
  }
  store = TermcoreStore.open(path);
  try {
    store.verifyLegacyImport('fp-1', layout, 61);
  } finally {
    store.close();
  }

  // Case B: legacy core stayed alive, ran t950 and updated layout, then drained again.
  const editedLayout = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't80' } }] }] };
  store = TermcoreStore.open(path);
  try {
    expect(store.importLegacyLayout(editedLayout, ['t950'], undefined, 'fp-2')).toBe(950);
    expect(store.getDoc('layout')).toMatchObject({ value: editedLayout, version: 2 });
  } finally {
    store.close();
  }
  store = TermcoreStore.open(path);
  try {
    store.verifyLegacyImport('fp-2', editedLayout, 950);
  } finally {
    store.close();
  }

  // Case C: subsequent retry with lower addresses cannot move the watermark backward.
  const smallerLayout = { version: 2, workspaces: [{ id: 'w', tabs: [{ root: { terminal: 't10' } }] }] };
  store = TermcoreStore.open(path);
  try {
    expect(store.importLegacyLayout(smallerLayout, ['t5'], undefined, 'fp-3')).toBe(950);
    expect(store.getDoc('layout')).toMatchObject({ value: smallerLayout, version: 3 });
  } finally {
    store.close();
  }
  store = TermcoreStore.open(path);
  try {
    store.verifyLegacyImport('fp-3', smallerLayout, 950);
    expect(store.nextAddress()).toBe('t951');
    expect(store.nextAddress()).toBe('t952');
  } finally {
    store.close();
  }
});

test('verifyLegacyImport rejects layout, version, watermark, and fingerprint mismatches', () => {
  const path = join(tempDir('core-verify-'), 'state.db');
  const store = TermcoreStore.open(path);
  try {
    expect(store.importLegacyLayout(layout, ['t13'], undefined, 'fp-ok')).toBe(61);
  } finally {
    store.close();
  }

  const checkOpen = (fn: (s: TermcoreStore) => void) => {
    const s = TermcoreStore.open(path);
    try {
      fn(s);
    } finally {
      s.close();
    }
  };

  checkOpen((s) => {
    s.verifyLegacyImport('fp-ok', layout, 61);
    expect(() => s.verifyLegacyImport('fp-wrong', layout, 61)).toThrow('legacy import verification failed');
    expect(() => s.verifyLegacyImport('', layout, 61)).toThrow('legacy import verification failed');
    expect(() => s.verifyLegacyImport('fp-ok', { version: 2, workspaces: [] }, 61)).toThrow('legacy import verification failed');
    expect(() => s.verifyLegacyImport('fp-ok', layout, 60)).toThrow('legacy import verification failed');
    expect(() => s.verifyLegacyImport('fp-ok', layout, 62)).toThrow('legacy import verification failed');
  });

  const tamper = (sql: string, ...args: (string | number)[]) => {
    const db = new DatabaseSync(path);
    try {
      db.prepare(sql).run(...args);
    } finally {
      db.close();
    }
  };

  tamper("UPDATE docs SET version = 0 WHERE name = 'layout'");
  checkOpen((s) => expect(() => s.verifyLegacyImport('fp-ok', layout, 61)).toThrow('legacy import verification failed'));

  tamper("UPDATE docs SET version = 1, value = '{corrupt' WHERE name = 'layout'");
  checkOpen((s) => expect(() => s.verifyLegacyImport('fp-ok', layout, 61)).toThrow('legacy import verification failed'));

  tamper("UPDATE docs SET value = ? WHERE name = 'layout'", JSON.stringify(layout));
  tamper("UPDATE meta SET value = 'tampered' WHERE key = 'legacy_import_v1'");
  checkOpen((s) => expect(() => s.verifyLegacyImport('fp-ok', layout, 61)).toThrow('legacy import verification failed'));
});
