// References to objects (objects.ts): keys that name one object whatever
// order its fields were written in, sameRef and sameRefs, the guards by
// kind, and what a drag carries, which is refused unless every reference
// in it is one.

import { describe, expect, it } from 'vitest';
import { APP_SLUG } from '@workspace/client-core/brand';
import {
  decodeRefs,
  encodeRefs,
  isObjectRef,
  isRefOf,
  MAX_DRAG_REFS,
  OBJECT_KINDS,
  OBJECTS_MIME,
  pathRef,
  readDragRefs,
  refKey,
  refsOf,
  sameRef,
  sameRefs,
  toObjectRef,
  writeDragRefs,
  type ObjectRef,
} from '@workspace/ui/objects';

/** One reference of every kind. */
const every: ObjectRef[] = [
  { kind: 'file', m: 'm', path: '/src/a.ts' },
  { kind: 'dir', m: 'm', path: '/src' },
  { kind: 'terminal', m: 'm', terminal: 't1' },
  { kind: 'pane', m: 'm', pane: 'view:v1' },
  { kind: 'tab', m: 'm', ws: 'w1', tab: 't1' },
  { kind: 'workspace', m: 'm', ws: 'w1' },
  { kind: 'machine', m: 'gpu' },
  { kind: 'agent', m: 'm', terminal: 't2' },
  { kind: 'chat', m: 'm', chat: 'c1' },
  { kind: 'port', m: 'm', port: 3000 },
  { kind: 'process', m: 'm', pid: 4242 },
  { kind: 'variable', m: '', name: 'API_KEY' },
  { kind: 'repo', m: 'm', repo: '/src' },
  { kind: 'gitChange', m: 'm', repo: '/src', path: 'a.ts', staged: true },
  { kind: 'commit', m: 'm', repo: '/src', hash: 'abc123' },
  { kind: 'whiteboard', m: 'm', id: 'b1' },
  { kind: 'webApp', m: 'm', id: 'app1' },
  { kind: 'textSelection', m: 'm', text: 'hello', pane: 't1' },
];

describe('object references', () => {
  it('has one example of every kind', () => {
    expect(every.map((r) => r.kind)).toEqual(OBJECT_KINDS);
  });

  it('keys an object the same whatever order its fields are in, and every other one differently', () => {
    const tab: ObjectRef = { kind: 'tab', m: 'm', ws: 'w1', tab: 't1' };
    const reordered = { tab: 't1', ws: 'w1', m: 'm', kind: 'tab' } as ObjectRef;
    expect(refKey(reordered)).toBe(refKey(tab));
    expect(sameRef(tab, reordered)).toBe(true);
    // Keys are stable strings: the same as when this was written.
    expect(refKey(tab)).toBe('["tab","m","w1","t1"]');
    expect(refKey({ kind: 'machine', m: 'gpu' })).toBe('["machine","gpu"]');
    expect(refKey({ kind: 'textSelection', m: 'm', text: 'x' })).toBe('["textSelection","m","x",null]');
    // Every kind's key differs from every other's, a file's from a folder's
    // of the same path, a port number from the same digits as a string.
    expect(new Set(every.map(refKey)).size).toBe(every.length);
    expect(sameRef(pathRef('m', '/src'), pathRef('m', '/src', true))).toBe(false);
    expect(sameRef({ kind: 'port', m: 'm', port: 3000 }, { kind: 'port', m: 'm', port: '3000' } as unknown as ObjectRef)).toBe(false);
    // What is not its identity (a label) does not count.
    expect(sameRef({ kind: 'machine', m: 'gpu', label: 'GPU' } as ObjectRef, { kind: 'machine', m: 'gpu' })).toBe(true);
    expect(sameRef({ kind: 'machine', m: 'gpu' }, { kind: 'machine', m: 'cpu' })).toBe(false);
  });

  it('compares lists in any order', () => {
    const [a, b, c] = every;
    expect(sameRefs([a, b], [b, a])).toBe(true);
    expect(sameRefs([a, b], [a, b, c])).toBe(false);
    expect(sameRefs([a, a], [a, b])).toBe(false);
    expect(sameRefs([], [])).toBe(true);
  });

  it('tells kinds apart', () => {
    const file = every[0];
    expect(isRefOf(file, 'file')).toBe(true);
    expect(isRefOf(file, 'dir')).toBe(false);
    if (isRefOf(file, 'file')) expect(file.path).toBe('/src/a.ts');
    expect(refsOf(every, 'tab')).toEqual([{ kind: 'tab', m: 'm', ws: 'w1', tab: 't1' }]);
    expect(pathRef('m', '/a')).toEqual({ kind: 'file', m: 'm', path: '/a' });
    expect(pathRef('m', '/a', true)).toEqual({ kind: 'dir', m: 'm', path: '/a' });
  });

  it('takes a reference with only its own fields, of their types', () => {
    expect(toObjectRef({ kind: 'port', m: 'm', port: 8080, label: 'web' })).toEqual({ kind: 'port', m: 'm', port: 8080 });
    expect(toObjectRef({ kind: 'textSelection', m: 'm', text: 'x' })).toEqual({ kind: 'textSelection', m: 'm', text: 'x' });
    for (const bad of [
      null,
      'file',
      [],
      { kind: 'nothing', m: 'm' },
      { kind: 'file', path: '/a' },
      { kind: 'file', m: 1, path: '/a' },
      { kind: 'file', m: 'm', path: '' },
      { kind: 'file', m: 'm', path: '/a\0b' },
      { kind: 'port', m: 'm', port: 0 },
      { kind: 'port', m: 'm', port: 70000 },
      { kind: 'port', m: 'm', port: 80.5 },
      { kind: 'process', m: 'm', pid: -1 },
      { kind: 'gitChange', m: 'm', repo: '/r', path: 'a', staged: 'yes' },
      { kind: 'tab', m: 'm', ws: 'w1' },
      { kind: 'textSelection', m: 'm', text: 'x', pane: 3 },
      { kind: 'machine', m: 'x'.repeat(300) },
    ])
      expect(isObjectRef(bad), JSON.stringify(bad)).toBe(false);
  });

  it('carries references in a drag, of a type named for the product', () => {
    expect(OBJECTS_MIME).toBe(`application/x-${APP_SLUG}-objects+json`);
    expect(decodeRefs(encodeRefs(every))).toEqual(every);
    const data = new Map<string, string>();
    const dt = {
      setData: (type: string, value: string) => void data.set(type, value),
      getData: (type: string) => data.get(type) ?? '',
      get types() {
        return [...data.keys()];
      },
    };
    expect(readDragRefs(dt)).toBeUndefined();
    writeDragRefs(dt, every.slice(0, 2));
    expect(readDragRefs(dt)).toEqual(every.slice(0, 2));
  });

  it('refuses what a drag carries unless every reference in it is one', () => {
    const ok = JSON.parse(encodeRefs(every));
    for (const bad of [
      '',
      'not json',
      'null',
      '[]',
      JSON.stringify({ refs: every }),
      JSON.stringify({ ...ok, v: 2 }),
      JSON.stringify({ v: 1, refs: 'x' }),
      JSON.stringify({ v: 1, refs: [...every, { kind: 'port', m: 'm', port: -3 }] }),
      JSON.stringify({ v: 1, refs: Array.from({ length: MAX_DRAG_REFS + 1 }, () => every[6]) }),
    ])
      expect(decodeRefs(bad), bad.slice(0, 40)).toBeUndefined();
    // Fields of its own a page added are dropped.
    expect(decodeRefs(JSON.stringify({ v: 1, refs: [{ kind: 'machine', m: 'gpu', evil: '<img>' }] }))).toEqual([
      { kind: 'machine', m: 'gpu' },
    ]);
    expect(decodeRefs(JSON.stringify({ v: 1, refs: [] }))).toEqual([]);
  });
});
