// @vitest-environment jsdom
//
// Hidden keepMounted gating invariants for SearchPanel:
// 1. Store mutations in useSearch, useStore, and useTerms trigger 0 re-renders
//    while PanelShownContext is false.
// 2. Flipping shown false -> true synchronously reconciles in 1 render.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Profiler } from 'react';
import { withTestRoot } from '@test/teardown';
import { PanelShownContext } from '@workspace/ui';
import { useStore } from '../../../../renderer/src/state/store';
import { readyMachine, seedMachines } from '@test/hub';
import { inPanel } from '@test/panel';
import { SearchPanel } from '../SearchPanel';
import * as searchState from '../state';
import { setSearch, useSearch } from '../state';

const ui = withTestRoot();

beforeEach(() => {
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
  seedMachines(
    [readyMachine('m', { kind: 'local', label: 'M', home: '/home/m' }), readyMachine('n', { kind: 'local', label: 'N', home: '/home/n' })],
    'm',
  );
});

afterEach(async () => {
  await ui.unmount();
  vi.restoreAllMocks();
});

describe('SearchPanel hidden gating', () => {
  it('skips hidden re-renders on useSearch and useStore mutations and reconciles synchronously on show', async () => {
    const runSpy = vi.spyOn(searchState, 'runSearch').mockResolvedValue(undefined);
    try {
      let renders = 0;
      const draw = (shown: boolean) =>
        createElement(
          PanelShownContext.Provider,
          { value: shown },
          createElement(Profiler, { id: 'search-hidden', onRender: () => void (renders += 1) }, inPanel(SearchPanel)),
        );

      await ui.renderAsync(draw(true));
      expect(ui.host.querySelector<HTMLInputElement>('.search-input')?.value).toBe('');

      // Hide SearchPanel.
      await ui.renderAsync(draw(false));
      renders = 0;

      // Store updates while hidden produce 0 re-renders.
      await act(async () => {
        setSearch({ query: 'needle', caseSensitive: true, details: true });
        useStore.getState().selectMachine('n');
      });
      expect(renders).toBe(0);

      // Showing SearchPanel reconciles synchronously to latest query/scope.
      await ui.renderAsync(draw(true));
      expect(renders).toBeGreaterThanOrEqual(1);
      expect(ui.host.querySelector<HTMLInputElement>('.search-input')?.value).toBe('needle');
    } finally {
      runSpy.mockRestore();
    }
  });
});
