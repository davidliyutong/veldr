// The requests of `<slug> open` (Op.TermOpen, open.sock): their form, which
// the node and the hub check alike.
import { expect, test } from 'bun:test';
import { MAX_OPEN_FILES, MAX_OPEN_PATH, cleanOpenRequest, validOpenPath, validOpenRequest, validTerminal } from './index.ts';

test('a path to open is absolute, normalized and printable', () => {
  for (const p of ['/', '/srv/app/main.ts', '/home/u/My Files/naïve.txt', '/a:b', `/${'x'.repeat(MAX_OPEN_PATH - 1)}`])
    expect(validOpenPath(p)).toBe(true);
  for (const p of [
    '',
    'rel',
    './a',
    '/a/',
    '//a',
    '/a//b',
    '/a/./b',
    '/a/../b',
    '/..',
    '/a\nb',
    '/a\tb',
    '/a\x7f',
    '/a\0b',
    `/${'x'.repeat(MAX_OPEN_PATH)}`,
    `/${'é'.repeat(MAX_OPEN_PATH / 2)}`,
    7,
  ])
    expect(validOpenPath(p)).toBe(false);
});

test("a terminal is an address of the core's own", () => {
  for (const t of ['t1', 'T_9-x', 'a'.repeat(64)]) expect(validTerminal(t)).toBe(true);
  for (const t of ['', 'box/t1', '-t1', '_t', 'a'.repeat(65), 't 1', 1]) expect(validTerminal(t)).toBe(false);
});

test('a request names a terminal and one to sixteen files, nothing else', () => {
  const ok = { terminal: 't1', files: [{ path: '/a', line: 2, col: 3 }, { path: '/b', dir: true }, { path: '/c' }] };
  expect(validOpenRequest(ok)).toBe(true);
  expect(validOpenRequest({ terminal: 't1', files: Array.from({ length: MAX_OPEN_FILES }, () => ({ path: '/a' })) })).toBe(true);
  for (const bad of [
    null,
    [],
    'x',
    { terminal: 't1' },
    { terminal: 't1', files: [] },
    { terminal: 't1', files: Array.from({ length: MAX_OPEN_FILES + 1 }, () => ({ path: '/a' })) },
    { terminal: 't1', files: [{ path: '/a' }], cwd: '/' },
    { terminal: 'x/t1', files: [{ path: '/a' }] },
    { terminal: 't1', files: ['/a'] },
    { terminal: 't1', files: [{ path: '/a', mode: 'w' }] },
    { terminal: 't1', files: [{ path: '/a', line: 0 }] },
    { terminal: 't1', files: [{ path: '/a', line: 1.5 }] },
    { terminal: 't1', files: [{ path: '/a', line: 10_000_001 }] },
    { terminal: 't1', files: [{ path: '/a', col: 1 }] },
    { terminal: 't1', files: [{ path: '/a', dir: 'yes' }] },
    { terminal: 't1', files: [{ path: '/a', dir: true, line: 1 }] },
  ])
    expect(validOpenRequest(bad)).toBe(false);
  // What is passed on has the members of a request only, as given.
  expect(cleanOpenRequest({ terminal: 't1', files: [{ path: '/b', dir: false, line: 4 }] })).toEqual({
    terminal: 't1',
    files: [{ path: '/b', line: 4 }],
  });
});
