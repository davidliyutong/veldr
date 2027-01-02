// @vitest-environment jsdom
//
// React Compiler pilot on SearchPanel: verifies compiler transformation and
// that untouched TreeRow instances skip re-renders on toolbar toggles and
// cursor moves.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler, type ComponentProps } from 'react';
import { withTestRoot } from '@test/teardown';

const counters = new Map<string, number>();
const bump = (key: string) => counters.set(key, (counters.get(key) ?? 0) + 1);
const countOf = (key: string) => counters.get(key) ?? 0;

vi.mock('@host/treeRow', async (orig) => {
  const mod = await orig<typeof import('@host/treeRow')>();
  const Orig = mod.TreeRow;
  return {
    ...mod,
    TreeRow: (props: ComponentProps<typeof Orig>) =>
      createElement(
        Profiler,
        {
          id: `treerow:${props.title ?? props.label}`,
          onRender: (id) => bump(id),
        },
        createElement(Orig, props),
      ),
  };
});

import { readyMachine, seedMachines } from '@test/hub';
import { SearchPanel } from '../SearchPanel';
import * as searchState from '../state';
import { setSearch, useSearch } from '../state';

const ui = withTestRoot();

beforeEach(() => {
  counters.clear();
  useSearch.setState({
    query: '',
    regex: false,
    caseSensitive: false,
    wholeWord: false,
    include: '',
    exclude: '',
    details: false,
    scope: undefined,
    result: undefined,
    busy: false,
    loadingMore: false,
    error: undefined,
    loadMoreError: undefined,
    collapsed: {},
    cursor: undefined,
  });
  seedMachines([readyMachine('m', { kind: 'local', label: 'local' })], 'm');
});

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
});

describe('P4 React Compiler pilot (SearchPanel)', () => {
  it('compiles SearchPanel with react/compiler-runtime and skips untouched TreeRow re-renders', async () => {
    // Prevent mount/option effects from issuing an unmocked live search fetch that clears seeded results under load.
    const runSpy = vi.spyOn(searchState, 'runSearch').mockResolvedValue(undefined);
    try {
      // Confirm Babel React Compiler transformed SearchPanel in this build/test pipeline.
      expect(SearchPanel.toString()).toMatch(/memo_cache_sentinel|_c\(/);

      const files = ['src/alpha.ts', 'src/beta.ts', 'src/gamma.ts'].map((path) => ({
        path,
        matches: [1, 2, 3].map((line) => ({
          line,
          col: 1,
          preview: `match ${path}:${line}`,
          ranges: [[0, 5]] as Array<[number, number]>,
        })),
      }));
      setSearch({
        query: 'match',
        cursor: 'f:src/alpha.ts',
        result: {
          m: 'm',
          key: 'match:/home/u',
          data: {
            dir: '/home/u',
            engine: 'native',
            matchCount: 9,
            truncated: false,
            files,
          },
        },
      });

      await act(async () => {
        ui.draw(createElement(SearchPanel));
      });
      expect(ui.host.querySelectorAll('.search-row')).toHaveLength(12);

      // Toggling unrelated toolbar/filter states skips ALL 12 TreeRow re-renders.
      counters.clear();
      await act(async () => {
        setSearch({ details: true });
        setSearch({ caseSensitive: true });
        setSearch({ wholeWord: true });
        setSearch({ regex: true });
      });
      const optionRenders = Array.from(counters.entries())
        .filter(([k]) => k.startsWith('treerow:'))
        .reduce((sum, [, n]) => sum + n, 0);
      expect(optionRenders).toBe(0);

      // Moving cursor from file 0 to file 1 re-renders ONLY the 2 changed rows;
      // the other 10 untouched rows have 0 TreeRow renders.
      counters.clear();
      await act(async () => {
        setSearch({ cursor: 'f:src/beta.ts' });
      });
      // (A file's row is counted by its label: its path is its tooltip's.)
      expect(countOf('treerow:alpha.ts')).toBe(1);
      expect(countOf('treerow:beta.ts')).toBe(1);
      expect(countOf('treerow:gamma.ts')).toBe(0);
      const totalCursorRenders = Array.from(counters.entries())
        .filter(([k]) => k.startsWith('treerow:'))
        .reduce((sum, [, n]) => sum + n, 0);
      expect(totalCursorRenders).toBe(2);
    } finally {
      runSpy.mockRestore();
    }
  });
});
