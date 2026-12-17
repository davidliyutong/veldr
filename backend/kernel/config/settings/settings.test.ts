import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { Fail } from '#kernel/fail.ts';
import {
  bool,
  color,
  colorList,
  defineModule,
  enumOf,
  hintsOf,
  int,
  number,
  settingFlags,
  Settings,
  stringList,
  text,
  type Change,
  type Defs,
  type Module,
  type Setting,
} from './index.ts';

const temps: string[] = [];
afterAll(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'settings-test-'));
  temps.push(d);
  return d;
}

const MODULE = defineModule({
  sections: [
    { id: 'b', order: 20 },
    { id: 'a', order: 10 },
  ],
  settings: {
    'a.mode': enumOf(['x', 'y'], { owner: 'backend', default: 'x', section: 'a', order: 2, flag: 'mode' }),
    'a.size': number({ owner: 'ui', default: 13, min: 8, max: 32, section: 'a', order: 1 }),
    'a.lines': int({ owner: 'ui', default: 100, section: 'a', order: 3 }),
    'b.on': bool({ owner: 'backend', default: true, scope: 'remote-machine', section: 'b', flag: 'on' }),
    'b.path': text({
      owner: 'backend',
      default: '',
      scope: 'machine',
      section: 'b',
      order: 1,
      check: (v) => (v !== '' && !isAbsolute(v) ? 'not absolute' : undefined),
    }),
    'b.color': color({ owner: 'ui', default: '#000000', section: 'b', order: 2 }),
    'b.palette': colorList({ owner: 'ui', default: ['#000000', '#ffffff'], length: 2, section: 'b', order: 3 }),
  },
});

/** What the stores of newStore logged. */
const logged: string[] = [];

function newStore(content = '', flags?: Record<string, string>): { s: Settings<typeof MODULE.settings>; path: string } {
  const path = join(tempDir(), 'sub', 'settings.json');
  if (content !== '') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, content, { mode: 0o600 });
  }
  const s = new Settings(path, { modules: [MODULE], flags, logger: (l) => logged.push(l) }).of(MODULE);
  s.load();
  return { s, path };
}

const readFile = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

/** The Fail fn throws: its code and its answer's body ("" for none). */
function failOf(fn: () => void): { code: string; body?: Record<string, unknown> } {
  try {
    fn();
  } catch (e) {
    if (e instanceof Fail) return { code: e.code, body: e.body() };
    throw e;
  }
  return { code: '' };
}
const codeOf = (fn: () => void) => failOf(fn).code;

/** Sets a file's modification time ahead, so a store sees it changed. */
function touchAhead(path: string, seconds: number): void {
  const future = new Date(Date.now() + seconds * 1000);
  utimesSync(path, future, future);
}

describe('settings', () => {
  test('definitions in UI order; invalid definitions refused', () => {
    const s = new Settings('', { modules: [MODULE] });
    expect(s.definitions().map((d) => d.key)).toEqual(['a.size', 'a.mode', 'a.lines', 'b.on', 'b.path', 'b.color', 'b.palette']);
    expect(s.sections()[0]!.id).toBe('a');
    const bad: Module[] = [
      defineModule({ settings: { x: enumOf(['a'], { owner: 'ui', default: 'z' as 'a', section: 'a' }) } }),
      defineModule({ settings: { x: number({ owner: 'ui', default: 1, section: 'nope' }) } }),
      defineModule({ settings: { 'a.mode': bool({ owner: 'ui', default: true, section: 'a' }) } }),
      defineModule({ settings: { '[x]': bool({ owner: 'ui', default: true, section: 'a' }) } }),
      { sections: [{ id: 'a', order: 2 }] },
    ];
    for (const m of bad) expect(() => new Settings('', { modules: [MODULE, m] }), JSON.stringify(m)).toThrow();
    // @ts-expect-error Machine overrides belong to the backend, even for untyped callers.
    expect(() => bool({ owner: 'ui', default: true, scope: 'machine', section: 'a' })).toThrow(/scope 'app'/);
    expect(() => bool({ owner: 'other' as 'ui', default: true, section: 'a' })).toThrow(/invalid owner/);
    expect(
      () =>
        new Settings('', {
          modules: [
            MODULE,
            {
              settings: {
                // @ts-expect-error An untyped module can bypass the setting helpers.
                'a.badOwner': { ...MODULE.settings['b.on'], owner: 'ui' },
              },
            },
          ],
        }),
    ).toThrow(/scope 'app'/);
  });

  // Command line, then the machine's own value, then the global value,
  // then the default.
  // What a setting says of others names settings that exist, with values
  // they can have; the API lists it as set.
  test('requirements, vocabularies and inheritance', () => {
    const base = {
      'a.on': bool({ owner: 'backend', default: false, section: 's', order: 1 }),
      'a.mode': enumOf(['x', 'y'], { owner: 'backend', default: 'x', section: 's', order: 2, vocab: 'v', control: 'select' }),
    };
    const make = (settings: Record<string, ReturnType<typeof bool> | ReturnType<typeof enumOf>>) =>
      new Settings('', { modules: [defineModule({ sections: [{ id: 's', order: 1 }], settings: { ...base, ...settings } })] });
    const ok = make({
      'a.mode.k': enumOf(['inherit', 'x', 'y'], {
        owner: 'backend',
        default: 'inherit',
        section: 's',
        order: 3,
        inheritsFrom: 'a.mode',
        optionRequires: { y: [{ key: 'a.on', values: [true] }] },
        entity: { kind: 'agent', id: 'k' },
        requires: [{ key: 'a.on', values: [true] }],
        effect: 'newChats',
        advanced: true,
      }),
    });
    expect(ok.definitions().find((d) => d.key === 'a.mode.k')).toMatchObject({
      inheritsFrom: 'a.mode',
      optionRequires: { y: [{ key: 'a.on', values: [true] }] },
      entity: { kind: 'agent', id: 'k' },
      requires: [{ key: 'a.on', values: [true] }],
      effect: 'newChats',
      advanced: true,
    });
    expect(ok.definitions().find((d) => d.key === 'a.mode')).toMatchObject({ vocab: 'v', control: 'select' });
    expect(Object.keys(ok.definitions().find((d) => d.key === 'a.on')!)).not.toContain('requires');
    const refused = (settings: Parameters<typeof make>[0], why: RegExp) => expect(() => make(settings)).toThrow(why);
    refused(
      { 'b.x': bool({ owner: 'backend', default: false, section: 's', requires: [{ key: 'no.such', values: [true] }] }) },
      /unknown setting no\.such/,
    );
    refused(
      { 'b.x': bool({ owner: 'backend', default: false, section: 's', requires: [{ key: 'a.mode', values: ['z'] }] }) },
      /not one of its values/,
    );
    refused(
      { 'b.x': enumOf(['p', 'q'], { owner: 'backend', default: 'p', section: 's', optionRequires: { r: [] } as never }) },
      /optionRequires names r/,
    );
    refused(
      { 'b.x': enumOf(['inherit', 'z'], { owner: 'backend', default: 'inherit', section: 's', inheritsFrom: 'a.mode' }) },
      /z is not a value of a\.mode/,
    );
    refused({ 'b.x': bool({ owner: 'backend', default: false, section: 's', entity: { kind: 'agent', id: 'k' } }) }, /not about k/);
    expect(() => enumOf(['x'], { owner: 'backend', default: 'x', section: 's', inheritsFrom: 'a.mode' })).toThrow(/inherit/);
  });

  // A set of options that grows is chosen from a list however few it has
  // (docs/features/52, Choosing a control): the API lists the flag, and a
  // segmented control for it is refused, by the helper and by the store.
  test('a growing set of options is never segmented', () => {
    const lang = enumOf(['auto', 'en'], { owner: 'ui', default: 'auto', section: 's', growing: true });
    const font = text({ owner: 'ui', default: '', section: 's', growing: true });
    const s = new Settings('', {
      modules: [defineModule({ sections: [{ id: 's', order: 1 }], settings: { 'a.lang': lang, 'a.font': font } })],
    });
    expect(s.definitions().find((d) => d.key === 'a.lang')).toMatchObject({ growing: true });
    expect(s.definitions().find((d) => d.key === 'a.font')).toMatchObject({ growing: true });
    expect(hintsOf(s.lookup('a.lang')!)).toEqual({ growing: true });
    expect(() => enumOf(['a', 'b'], { owner: 'ui', default: 'a', section: 's', growing: true, control: 'segmented' })).toThrow(/segmented/);
    const make = (settings: Defs) => new Settings('', { modules: [defineModule({ sections: [{ id: 's', order: 1 }], settings })] });
    // A definition made by hand rather than by the helpers.
    expect(() => make({ 'a.x': { ...lang, control: 'segmented' } as Setting })).toThrow(
      /a\.x: a growing set of options cannot be segmented/,
    );
    expect(() => make({ 'a.n': { ...int({ owner: 'ui', default: 1, section: 's' }), growing: true } as Setting })).toThrow(
      /only an enum or a string/,
    );
  });

  test('merge order', () => {
    const { s, path } = newStore();
    expect(s.get('a.size')).toBe(13);
    s.set('a.size', '', 15);
    s.set('b.on', '', false);
    s.set('b.on', 'm1', true);
    expect([s.bool('b.on'), s.bool('b.on', 'm1'), s.bool('b.on', 'm2')]).toEqual([false, true, false]);
    const st = s.state();
    expect(st.values['b.on']).toEqual({ value: false, source: 'global', machines: { m1: true } });
    expect(st.values['a.mode']).toEqual({ value: 'x', source: 'default' });
    if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);

    // Another store reads the same; a flag wins everywhere and locks.
    const s2 = new Settings(path, { modules: [MODULE], flags: { on: 'off', mode: 'y', other: 'ignored', bare: true } }).of(MODULE);
    s2.load();
    expect([s2.bool('b.on', 'm1'), s2.string('a.mode'), s2.get('a.size')]).toEqual([false, 'y', 15]);
    expect(s2.state().values['b.on']).toMatchObject({ locked: true, source: 'flag' });
    for (const m of ['', 'm1']) {
      expect(codeOf(() => s2.set('b.on', m, true))).toBe('locked');
      expect(codeOf(() => s2.reset('b.on', m))).toBe('locked');
    }

    // Reset: the machine follows the global value, the global value the default.
    s.reset('b.on', 'm1');
    expect(s.bool('b.on', 'm1')).toBe(false);
    s.reset('b.on', '');
    expect(s.bool('b.on', 'm1')).toBe(true);
    expect(readFile(path)).toEqual({ 'a.size': 15 });
  });

  test('validation', () => {
    const { s } = newStore();
    const cases: [string, string, unknown, string][] = [
      ['a.mode', '', 'z', 'invalid'],
      ['a.mode', '', 1.0, 'invalid'],
      ['a.size', '', 7.0, 'invalid'],
      ['a.size', '', '13', 'invalid'],
      ['a.size', '', Infinity, 'invalid'],
      ['a.size', '', NaN, 'invalid'],
      ['a.size', '', undefined, 'invalid'],
      ['a.lines', '', 1.5, 'invalid'],
      ['b.on', '', 'true', 'invalid'],
      ['b.path', '', 'relative', 'invalid'],
      ['b.path', '', '/a\nb', 'invalid'],
      // Every control character: C0, DEL and C1.
      ['b.path', '', '/a\tb', 'invalid'],
      ['b.path', '', '/a\x1b[31mb', 'invalid'],
      ['b.path', '', '/a\x00b', 'invalid'],
      ['b.path', '', '/a\x7fb', 'invalid'],
      ['b.path', '', '/a\u0085b', 'invalid'],
      ['b.path', '', '/a\u009bb', 'invalid'],
      // Too long: more than 4096 bytes of UTF-8.
      ['b.path', '', '/' + 'é'.repeat(2048), 'invalid'],
      ['b.color', '', 'red', 'invalid'],
      ['b.palette', '', ['#000000'], 'invalid'],
      ['b.palette', '', ['#000000', 3.0], 'invalid'],
      ['b.palette', '', '#000000', 'invalid'],
      ['nope', '', 'x', 'unknown'],
      ['a.mode', 'm1', 'y', 'scope'],
      ['b.on', '[x]', true, 'scope'],
      ['b.on', 'a\nb', true, 'scope'],
      ['b.on', 'x'.repeat(257), true, 'scope'],
    ];
    for (const [key, machine, value, want] of cases) {
      expect(
        codeOf(() => s.set(key, machine, value)),
        `set(${key}, ${JSON.stringify(machine)}, ${String(value)})`,
      ).toBe(want);
    }
    expect(codeOf(() => s.set('b.path', '', '/srv/données é'))).toBe('');
    s.set('b.color', '', '#ABCDEF');
    expect(s.string('b.color')).toBe('#abcdef');
    s.set('b.palette', '', ['#FFFFFF', '#000000']);
    expect(s.get('b.palette')).toEqual(['#ffffff', '#000000']);
    // A list read is a copy.
    s.get('b.palette')[0] = '#123456';
    expect(s.get('b.palette')).toEqual(['#ffffff', '#000000']);
    // Reading an unregistered key is a programming error.
    expect(() => new Settings('').get('nope')).toThrow();
  });

  test('a string of several lines keeps its line breaks and tabs, and refuses other control characters', () => {
    const m = defineModule({
      sections: [{ id: 's', order: 1 }],
      settings: {
        's.text': text({ owner: 'backend', default: '', multiline: true, section: 's' }),
        's.line': text({ owner: 'backend', default: '', section: 's' }),
      },
    });
    const s = new Settings('', { modules: [m] }).of(m);
    s.set('s.text', '', 'one\n\ttwo\r\nthree\rfour');
    expect(s.string('s.text')).toBe('one\n\ttwo\nthree\nfour');
    for (const bad of ['a\x1b[31mb', 'a\x00b', 'a\x7fb', 'a\u0085b', 'é'.repeat(2049)])
      expect(
        codeOf(() => s.set('s.text', '', bad)),
        JSON.stringify(bad),
      ).toBe('invalid');
    // A string of one line still refuses a line break.
    expect(codeOf(() => s.set('s.line', '', 'a\nb'))).toBe('invalid');
    const defs = Object.fromEntries(s.definitions().map((d) => [d.key, d]));
    expect(defs['s.text']?.multiline).toBe(true);
    expect(defs['s.line']).not.toHaveProperty('multiline');
  });

  // The answers carry the reason as detail, which the web UI shows after
  // the code's text.
  test('failures', () => {
    const { s } = newStore('', { on: '1' });
    expect(failOf(() => s.set('a.size', '', 7)).body).toEqual({
      error: 'invalid',
      message: 'invalid value: a.size: must be between 8 and 32',
      detail: 'invalid value: a.size: must be between 8 and 32',
    });
    const detail = (fn: () => void) => failOf(fn).body?.detail;
    expect(detail(() => s.set('a.lines', '', 1.5))).toBe('invalid value: a.lines: must be a whole number');
    expect(detail(() => s.set('a.size', '', 'x'))).toBe('invalid value: a.size: must be a number');
    expect(detail(() => s.set('b.palette', '', ['#000000', 'x']))).toBe('invalid value: b.palette: item 2: must be a color #rrggbb');
    expect(detail(() => s.set('b.palette', '', ['#000000', 3]))).toBe('invalid value: b.palette: items must be strings');
    expect(detail(() => s.set('b.palette', '', ['#000000']))).toBe('invalid value: b.palette: must have 2 items');
    expect(detail(() => s.set('b.path', '', 'rel'))).toBe('invalid value: b.path: not absolute');
    expect(detail(() => s.set('a.mode', '', 'z'))).toBe('invalid value: a.mode: must be one of x, y');
    expect(detail(() => s.set('a.mode', 'm', 'x'))).toBe('setting has no per-machine values: a.mode');
    expect(failOf(() => s.set('nope', '', 1)).body).toEqual({ error: 'unknown', message: 'unknown setting: nope' });
    expect(failOf(() => s.set('b.on', '', true)).body).toEqual({
      error: 'locked',
      message: 'setting is fixed by a command-line flag: --on',
    });
    const statuses = [
      () => s.set('nope', '', 1),
      () => s.set('b.on', '', true),
      () => s.set('a.size', '', 7),
      () => s.set('a.mode', 'm', 'x'),
    ].map((fn) => {
      try {
        fn();
      } catch (e) {
        return (e as Fail).status;
      }
      return 0;
    });
    expect(statuses).toEqual([404, 409, 400, 400]);
  });

  test('flags', () => {
    const m = defineModule({
      sections: [{ id: 's', order: 1 }],
      settings: {
        n: number({ owner: 'backend', default: 1.5, min: 0.5, max: 4, section: 's', flag: 'n', usage: 'a number' }),
        l: stringList({ owner: 'backend', default: ['a', 'b'], section: 's', flag: 'l' }),
        b: bool({ owner: 'backend', default: false, section: 's', flag: 'b' }),
        x: text({ owner: 'ui', default: '', section: 's' }),
      },
    });
    expect(settingFlags([m])).toEqual([
      { name: 'n', key: 'n', usage: 'a number', default: '1.5' },
      { name: 'l', key: 'l', usage: '', default: 'a,b' },
      { name: 'b', key: 'b', usage: '', default: 'false' },
    ]);
    const s = new Settings('', { modules: [m], flags: { n: '2.5e0', l: '', b: 'YES' } }).of(m);
    expect([s.get('n'), s.get('l'), s.get('b')]).toEqual([2.5, [], true]);
    for (const bad of ['', 'x', '1x', 'inf', '-Infinity', 'nan', '9', '0x2']) {
      expect(
        codeOf(() => new Settings('', { modules: [m], flags: { n: bad } })),
        bad,
      ).toBe('invalid');
    }
    expect(codeOf(() => new Settings('', { modules: [m], flags: { b: 'maybe' } }))).toBe('invalid');
    expect(new Settings('', { modules: [m], flags: { l: 'x,y' } }).get('l')).toEqual(['x', 'y']);
  });

  // Keys this version does not know and values that do not validate stay
  // in the file, are reported as problems and count as unset.
  test('unknown and invalid entries kept', () => {
    const { s, path } = newStore(`{"a.size": 99, "zzz": [1, 2], "a.mode": "y", "[machine:m1]": {"a.mode": "y", "b.on": "yes", "nope": 1}}`);
    expect([s.get('a.size'), s.string('a.mode')]).toEqual([13, 'y']);
    const codes = s.state().problems.map((p) => `${p.code}:${p.machine ?? ''}/${p.key ?? ''}`);
    expect(codes.join(' ')).toBe('scope:m1/a.mode invalid:m1/b.on unknown:m1/nope invalid:/a.size unknown:/zzz');
    expect(s.state().problems.find((p) => p.key === 'a.size')?.detail).toBe('invalid value: a.size: must be between 8 and 32');
    s.set('b.on', 'm1', false);
    expect(readFile(path)).toEqual({ 'a.size': 99, zzz: [1, 2], 'a.mode': 'y', '[machine:m1]': { 'a.mode': 'y', 'b.on': false, nope: 1 } });
  });

  // Edits of the file by hand are read again, with the changes reported; a
  // file that is not JSON is looked at once more (a save seen half written),
  // then the defaults are used, writes are refused until it is fixed and the
  // log says so.
  test('reload', () => {
    const { s, path } = newStore(`{"a.size": 14}`);
    let got: Change[][] = [];
    const off = s.onChange((c) => got.push(c));
    s.reload();
    expect(got).toEqual([]);
    // A change through the store is not reloaded as an edit.
    s.set('a.mode', '', 'y');
    s.reload();
    expect(got).toEqual([[{ key: 'a.mode', machine: '' }]]);
    got = [];

    const edit = (content: string) => {
      // A different size or a later time: either tells the file changed.
      writeFileSync(path, content, { mode: 0o600 });
      touchAhead(path, got.length + 1);
      s.reload();
    };
    edit(`{"a.size": 16, "a.mode": "y", "[machine:m]": {"b.on": false}}`);
    expect([s.get('a.size'), s.bool('b.on', 'm'), got.length]).toEqual([16, false, 1]);
    expect(got[0]).toEqual([
      { key: 'a.size', machine: '' },
      { key: 'b.on', machine: 'm' },
    ]);

    // Seen once (a save half written, as an editor writes in place): the
    // values stay, nothing is written over it, and the next look is fine.
    edit(`{"a.size": 16, "a.mode": "y", "[machine`);
    expect([s.get('a.size'), s.state().problems.length]).toEqual([16, 0]);
    expect(codeOf(() => s.set('a.size', '', 20))).toBe('file');
    got = [];
    edit(`{"a.size": 16, "a.mode": "y", "[machine:m]": {"b.on": false}}`);
    expect([s.get('a.size'), s.state().problems.length, got.length]).toEqual([16, 0, 0]);

    edit(`{"a.size": 17,`);
    expect(s.get('a.size')).toBe(16);
    s.reload();
    expect([s.get('a.size'), s.string('a.mode'), s.bool('b.on', 'm')]).toEqual([13, 'x', true]);
    const problems = s.state().problems;
    expect(problems).toEqual([{ code: 'parse', detail: expect.stringContaining('line 1') }]);
    expect(got.at(-1)).toEqual([
      { key: 'a.mode', machine: '' },
      { key: 'a.size', machine: '' },
      { key: 'b.on', machine: 'm' },
    ]);
    expect(logged.some((l) => l.includes('the defaults are used until it is fixed'))).toBe(true);
    expect(codeOf(() => s.set('a.size', '', 20))).toBe('file');
    expect(readFileSync(path, 'utf8')).toBe(`{"a.size": 17,`);
    edit(`{"a.size": 18}`);
    expect([s.get('a.size'), s.state().problems.length, s.string('a.mode')]).toEqual([18, 0, 'x']);
    expect(logged.at(-1)).toContain('read again');

    // A file that is JSON but not an object is reported as well.
    for (const content of ['[1]', 'null']) {
      edit(content);
      s.reload();
      expect(s.state().problems).toEqual([{ code: 'parse', detail: 'not a JSON object' }]);
      expect(s.get('a.size')).toBe(13);
    }
    edit(`{"a.size": 18}`);

    // A change through the store keeps an edit made since the last read.
    writeFileSync(path, `{"a.size": 19, "kept": true}`, { mode: 0o600 });
    touchAhead(path, 3600);
    s.set('a.mode', '', 'y');
    expect(readFile(path)).toEqual({ 'a.size': 19, 'a.mode': 'y', kept: true });

    // A removed file is empty: the defaults.
    unlinkSync(path);
    s.reload();
    expect(s.get('a.size')).toBe(13);

    off();
    got = [];
    s.set('a.size', '', 9);
    expect(got).toEqual([]);
  });

  test('a file that is not JSON at start: the defaults, told, never written over', () => {
    const { s, path } = newStore(`{"a.size": 20, "a.mode": "y"`);
    expect([s.get('a.size'), s.string('a.mode')]).toEqual([13, 'x']);
    expect(s.state().problems).toEqual([{ code: 'parse', detail: expect.stringContaining('line 1') }]);
    expect(logged.at(-1)).toContain(`${path}: `);
    expect(codeOf(() => s.set('a.size', '', 9))).toBe('file');
    expect(readFileSync(path, 'utf8')).toBe(`{"a.size": 20, "a.mode": "y"`);
  });

  test('memory store', () => {
    const s = new Settings('', { modules: [MODULE] }).of(MODULE);
    s.load();
    s.set('b.path', 'm', '/x');
    expect([s.string('b.path', 'm'), s.string('b.path')]).toEqual(['/x', '']);
    s.load();
    s.reload();
    expect(s.string('b.path', 'm')).toBe('/x');
  });

  // A change from the UI edits the file's text: comments, trailing commas
  // and the layout of what it does not touch stay; what it adds goes
  // where the file keeps it sorted (global values, then each machine's).
  test('file edits keep the user text', () => {
    const { s, path } = newStore(`// my settings
{
  "zzz": {"n": 1.50, "big": 12345678901234567890}, // not ours
  /* by hand */ "a.lines": 1e2,
  "[machine:m2]": {"b.on": true},
}
`);
    expect(s.get('a.lines')).toBe(100);
    s.set('b.path', 'm1', '/a<b');
    s.set('a.size', '', 9);
    s.set('b.palette', '', ['#000000', '#FFFFFF']);
    s.set('b.on', 'm2', false);
    expect(readFileSync(path, 'utf8')).toBe(`// my settings
{
  "a.size": 9,
  "b.palette": [
    "#000000",
    "#ffffff"
  ],
  "zzz": {"n": 1.50, "big": 12345678901234567890}, // not ours
  /* by hand */ "a.lines": 1e2,
  "[machine:m1]": {
    "b.path": "/a<b"
  },
  "[machine:m2]": {"b.on": false},
}
`);
    expect(s.string('b.path', 'm1')).toBe('/a<b');
    s.reset('b.palette', '');
    s.reset('a.lines', '');
    s.reset('a.size', '');
    s.reset('b.path', 'm1');
    s.reset('b.on', 'm2');
    expect(readFileSync(path, 'utf8')).toBe(`// my settings
{
  "zzz": {"n": 1.50, "big": 12345678901234567890}, // not ours
}
`);
    s.set('a.size', '', 10);
    s.reset('a.size', '');
    for (const m of ['m1', 'm3']) s.reset('b.path', m);
    // A new file.
    const { s: e, path: ep } = newStore();
    e.set('b.on', 'x', false);
    e.set('a.size', '', 9);
    expect(readFileSync(ep, 'utf8')).toBe(`{
  "a.size": 9,
  "[machine:x]": {
    "b.on": false
  }
}
`);
  });

  // A machine's entry that is not an object is reported and refuses the
  // machine's changes; null is no values.
  test('machine entries', () => {
    const { s, path } = newStore(`{"[machine:m1]": 5, "[machine:m2]": null, "[machine:]": {}}`);
    expect(s.state().problems).toEqual([
      { key: '[machine:]', code: 'unknown', token: expect.any(String) },
      { key: '[machine:m1]', code: 'invalid', detail: 'must be an object of settings' },
    ]);
    expect(codeOf(() => s.set('b.on', 'm1', false))).toBe('file');
    s.set('b.on', 'm2', false);
    expect(s.bool('b.on', 'm2')).toBe(false);
    expect((readFile(path) as Record<string, unknown>)['[machine:m2]']).toEqual({ 'b.on': false });
  });

  // A number that may not exceed another (a run's timeout, at most the
  // longest allowed): refused above it, and that one refused below it,
  // for the global value and each machine it applies to; a reset too.
  test('a number at most another', () => {
    const m = defineModule({
      sections: [{ id: 's', order: 1 }],
      settings: {
        'r.max': int({ owner: 'backend', default: 600, min: 5, max: 3600, scope: 'machine', section: 's', order: 1 }),
        'r.timeout': int({ owner: 'backend', default: 120, min: 5, max: 3600, scope: 'machine', section: 's', order: 2, atMost: 'r.max' }),
      },
    });
    const path = join(tempDir(), 'settings.json');
    writeFileSync(path, `{"[machine:m1]": {"r.max": 200}}`, { mode: 0o600 });
    const s = new Settings(path, { modules: [m] });
    s.load();
    expect(s.definitions().find((d) => d.key === 'r.timeout')).toMatchObject({ atMost: 'r.max' });
    const why = (fn: () => void) => failOf(fn).body?.detail;
    expect(why(() => s.set('r.timeout', '', 700))).toBe('invalid value: r.timeout: must be at most r.max (600)');
    // m1's own limit is lower: a global value above it is refused too.
    expect(why(() => s.set('r.timeout', '', 300))).toBe('invalid value: r.timeout: must be at most r.max (200)');
    s.set('r.timeout', '', 150);
    expect(why(() => s.set('r.max', '', 100))).toBe('invalid value: r.max: must be at least r.timeout (150)');
    expect(why(() => s.set('r.max', 'm1', 140))).toBe('invalid value: r.max: must be at least r.timeout (150)');
    s.set('r.timeout', 'm1', 180);
    s.set('r.max', '', 1000);
    s.set('r.timeout', '', 900);
    // m1's own limit (200) would fall back to 1000: fine; the global limit
    // back to its default (600) is below the global timeout (900): refused.
    s.reset('r.max', 'm1');
    expect(why(() => s.reset('r.max', ''))).toBe('invalid value: r.max: must be at least r.timeout (900)');
    expect(
      () =>
        new Settings('', {
          modules: [
            defineModule({
              sections: [{ id: 's', order: 1 }],
              settings: { 'r.t': int({ owner: 'backend', default: 1, section: 's', atMost: 'r.none' }) },
            }),
          ],
        }),
    ).toThrow(/not two number settings/);
  });

  // An SSH machine whose address changed gets a new id: its own values go
  // with it rather than staying behind under the old one.
  test('a machine’s own values move to the machine that replaces it', () => {
    const { s, path } = newStore(`{"[machine:old]": {"b.on": false, "b.path": "/p"}, "[machine:taken]": {"b.on": true}}`);
    const changes: string[] = [];
    s.onChange((cs) => changes.push(...cs.map((c) => `${c.machine}:${c.key}`)));
    expect(s.moveMachine('old', 'new')).toBe(2);
    const file = readFile(path) as Record<string, unknown>;
    expect(file['[machine:old]']).toBeUndefined();
    expect(file['[machine:new]']).toEqual({ 'b.on': false, 'b.path': '/p' });
    expect(s.bool('b.on', 'new')).toBe(false);
    expect(changes.sort()).toEqual(['new:b.on', 'new:b.path', 'old:b.on', 'old:b.path']);
    // Nothing to move, or a machine with values of its own already: unchanged.
    expect(s.moveMachine('old', 'other')).toBe(0);
    expect(s.moveMachine('new', 'taken')).toBe(0);
    expect((readFile(path) as Record<string, unknown>)['[machine:taken]']).toEqual({ 'b.on': true });
  });

  test('a renamed setting moves its global value once without overwriting or accepting invalid values', () => {
    const { s, path } = newStore(`{"old.size": 18, "old.mode": "y", "a.mode": "x", "old.bad": "nope"}`);
    const changes: Change[][] = [];
    s.onChange((cs) => changes.push(cs));

    expect(s.moveUnknown('old.size', 'a.size')).toBe(true);
    expect(s.get('a.size')).toBe(18);
    expect(readFile(path)).toEqual({ 'a.size': 18, 'old.mode': 'y', 'a.mode': 'x', 'old.bad': 'nope' });
    expect(s.state().problems.some((p) => p.code === 'unknown' && p.key === 'old.size')).toBe(false);
    expect(changes).toEqual([[{ key: 'a.size', machine: '' }]]);

    expect(s.moveUnknown('old.size', 'a.size')).toBe(false);
    expect(changes).toHaveLength(1);

    expect(s.moveUnknown('old.mode', 'a.mode')).toBe(false);
    expect(s.string('a.mode')).toBe('x');
    expect(readFile(path)).toEqual({ 'a.size': 18, 'a.mode': 'x', 'old.bad': 'nope', 'old.mode (not migrated)': 'y' });
    expect(s.state().problems.some((p) => p.code === 'unknown' && p.key === 'old.mode')).toBe(false);
    expect(s.state().problems.some((p) => p.code === 'unknown' && p.key === 'old.mode (not migrated)')).toBe(true);
    expect(changes).toEqual([[{ key: 'a.size', machine: '' }], []]);

    // Resetting the new key must not revive the parked old value on a later startup.
    s.reset('a.mode', '');
    expect(s.moveUnknown('old.mode', 'a.mode')).toBe(false);
    expect(s.state().values['a.mode']).toEqual({ value: 'x', source: 'default' });
    expect(readFile(path)).toEqual({ 'a.size': 18, 'old.bad': 'nope', 'old.mode (not migrated)': 'y' });
    expect(s.state().problems.some((p) => p.code === 'unknown' && p.key === 'old.mode (not migrated)')).toBe(true);

    const beforeBad = changes.length;
    expect(s.moveUnknown('old.bad', 'a.lines')).toBe(false);
    expect(s.get('a.lines')).toBe(100);
    expect(readFile(path)).toEqual({ 'a.size': 18, 'old.bad': 'nope', 'old.mode (not migrated)': 'y' });
    expect(s.state().problems.some((p) => p.code === 'unknown' && p.key === 'old.bad')).toBe(true);
    expect(changes).toHaveLength(beforeBad);

    // If a parked review key already exists, number the new reconciliation key
    // so the source key is always moved out and cannot resurrect later.
    const existingText = `{"old.mode": "y", "a.mode": "x", "old.mode (not migrated)": "earlier"}`;
    const { s: kept, path: keptPath } = newStore(existingText);
    const keptChanges: Change[][] = [];
    kept.onChange((cs) => keptChanges.push(cs));
    expect(kept.moveUnknown('old.mode', 'a.mode')).toBe(false);
    expect(readFile(keptPath)).toEqual({
      'a.mode': 'x',
      'old.mode (not migrated)': 'earlier',
      'old.mode (not migrated 2)': 'y',
    });
    expect(kept.state().problems.some((p) => p.code === 'unknown' && p.key === 'old.mode')).toBe(false);
    expect(kept.state().problems.some((p) => p.code === 'unknown' && p.key === 'old.mode (not migrated 2)')).toBe(true);
    expect(keptChanges).toEqual([[]]);
    // Resetting a.mode cannot revive the old key.
    kept.reset('a.mode', '');
    expect(kept.moveUnknown('old.mode', 'a.mode')).toBe(false);
    expect(kept.state().values['a.mode']).toEqual({ value: 'x', source: 'default' });
  });

  test('moveUnknown enforces atMost bounds and skips numbering past taken reconciliation keys', () => {
    const bounded = defineModule({
      sections: [{ id: 'r', order: 1 }],
      settings: {
        'r.fast': int({ owner: 'backend', default: 5, min: 1, max: 60, section: 'r', order: 1, atMost: 'r.slow' }),
        'r.slow': int({ owner: 'backend', default: 10, min: 1, max: 60, section: 'r', order: 2 }),
      },
    });
    const path = join(tempDir(), 'bounded', 'settings.json');
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(
      path,
      JSON.stringify({
        'old.fast': 20,
        'old.slow': 3,
        'r.slow': 10,
        'old.slow (not migrated)': 1,
        'old.slow (not migrated 2)': 2,
      }),
      { mode: 0o600 },
    );
    const s = new Settings(path, { modules: [bounded] }).of(bounded);
    s.load();

    // old.fast = 20 validates against min/max (1..60) but exceeds r.slow (10).
    expect(s.moveUnknown('old.fast', 'r.fast')).toBe(false);
    expect(s.get('r.fast')).toBe(5);
    expect((readFile(path) as Record<string, unknown>)['old.fast']).toBe(20);

    // Raising r.slow allows migrating old.fast = 20.
    s.set('r.slow', '', 30);
    expect(s.moveUnknown('old.fast', 'r.fast')).toBe(true);
    expect(s.get('r.fast')).toBe(20);

    // Repeat collision skips both (not migrated) and (not migrated 2) to use (not migrated 3).
    expect(s.moveUnknown('old.slow', 'r.slow')).toBe(false);
    expect(readFile(path)).toEqual({
      'r.fast': 20,
      'r.slow': 30,
      'old.slow (not migrated)': 1,
      'old.slow (not migrated 2)': 2,
      'old.slow (not migrated 3)': 3,
    });
  });

  test('state and definitions as JSON', () => {
    const { s } = newStore(`{"[machine:z]": {"b.on": false}, "[machine:a]": {"b.on": true, "b.path": "/p"}}`);
    expect(JSON.stringify(s.state().values['b.on'])).toBe('{"value":true,"source":"default","machines":{"a":true,"z":false}}');
    expect(Object.keys(s.state().values)).toEqual(['a.lines', 'a.mode', 'a.size', 'b.color', 'b.on', 'b.palette', 'b.path']);
    const defs = Object.fromEntries(s.definitions().map((d) => [d.key, JSON.stringify(d)]));
    expect(defs['a.size']).toBe(
      '{"key":"a.size","type":"number","default":13,"min":8,"max":32,"owner":"ui","scope":"app","section":"a","order":1}',
    );
    expect(defs['a.lines']).toBe(
      '{"key":"a.lines","type":"number","default":100,"integer":true,"owner":"ui","scope":"app","section":"a","order":3}',
    );
    expect(defs['a.mode']).toBe(
      '{"key":"a.mode","type":"enum","default":"x","enum":["x","y"],"owner":"backend","scope":"app","section":"a","order":2,"flag":"mode"}',
    );
    expect(defs['b.palette']).toBe(
      '{"key":"b.palette","type":"list","default":["#000000","#ffffff"],"item":"color","length":2,"owner":"ui","scope":"app","section":"b","order":3}',
    );
    expect(defs['b.on']).toBe(
      '{"key":"b.on","type":"bool","default":true,"owner":"backend","scope":"remote-machine","section":"b","order":0,"flag":"on"}',
    );
    // Owner-filtered views return only the matching half's definitions, sections and values.
    expect(s.definitions('ui').map((d) => d.key)).toEqual(['a.size', 'a.lines', 'b.color', 'b.palette']);
    expect(s.definitions('backend').map((d) => d.key)).toEqual(['a.mode', 'b.on', 'b.path']);
    expect(Object.keys(s.state('ui').values)).toEqual(['a.lines', 'a.size', 'b.color', 'b.palette']);
    expect(Object.keys(s.state('backend').values)).toEqual(['a.mode', 'b.on', 'b.path']);
    expect(s.sections('ui').map((sec) => sec.id)).toEqual(['a', 'b']);
    expect(s.sections('backend').map((sec) => sec.id)).toEqual(['a', 'b']);
    const sec = new Settings('', { modules: [{ sections: [{ id: 'p', order: 66, domain: 'ai', plugin: 'usage' }] }] }).sections();
    expect(JSON.stringify(sec)).toBe('[{"id":"p","order":66,"domain":"ai","plugin":"usage"}]');
  });

  test('watch', async () => {
    const { s, path } = newStore(`{"a.size": 14}`);
    const changed = new Promise<Change[]>((resolve) => s.onChange(resolve));
    const ac = new AbortController();
    const done = new Settings(path, { modules: [MODULE], pollMs: 10 }).watch(ac.signal);
    const mine = s.watch(ac.signal, 10);
    writeFileSync(path, `{"a.size": 15}`);
    touchAhead(path, 5);
    expect(await changed).toEqual([{ key: 'a.size', machine: '' }]);
    // A broken hand edit triggers the single-shot #unsure recheck and falls back
    // to defaults without requiring periodic polling.
    const fellBack = new Promise<Change[]>((resolve) => {
      const off = s.onChange((c) => {
        if (s.state().problems.some((p) => p.code === 'parse')) {
          off();
          resolve(c);
        }
      });
    });
    writeFileSync(path, `{"a.size": `);
    touchAhead(path, 10);
    expect(await fellBack).toEqual([{ key: 'a.size', machine: '' }]);
    expect(s.get('a.size')).toBe(13);
    ac.abort();
    await Promise.all([done, mine]);
  });

  // A file the store cannot read is an error of load and of a change.
  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('unreadable file', () => {
    const { s, path } = newStore(`{"a.size": 14}`);
    chmodSync(path, 0o000);
    touchAhead(path, 10);
    expect(() => new Settings(path, { modules: [MODULE] }).load()).toThrow();
    expect(codeOf(() => s.set('a.size', '', 15))).toBe('save');
    s.reload();
    expect(s.get('a.size')).toBe(14);
    chmodSync(path, 0o600);
  });
});
