// @vitest-environment jsdom
import { act, createElement, createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { commands } from '../commands/commands';
import {
  SETTINGS_FIND_KEY,
  activeFindTarget,
  paneFindKey,
  panelFindKey,
  registerFindTarget,
  resetFindTargets,
  setNativeFindTarget,
  useFindTarget,
  withPreferredFindTarget,
  type FindTarget,
} from '../findTarget';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import * as L from '../workbench/layout';
import type { Layout } from '../workbench/layout';
import { Navigator } from '../plugins/databases/Navigator';
import { TaskManagerPanel } from '../plugins/monitor/TaskManagerPanel';

function makeTarget(id: string, o: Partial<FindTarget> = {}): FindTarget {
  return {
    id,
    open: vi.fn(),
    isActive: () => true,
    ...o,
  };
}

function setFocusedPane(m: string, viewId: string) {
  const pane = L.viewKey(viewId);
  const layout: Layout = {
    version: 2,
    selected: 0,
    workspaces: [
      {
        id: 'ws1',
        name: 'main',
        cwd: '',
        selected: 0,
        tabs: [
          {
            focused: pane,
            root: { view: { id: viewId, plugin: 'browser', kind: 'browser' } },
          },
        ],
      },
    ],
  };
  useStore.setState({ machineId: m, settingsTab: undefined, panel: undefined });
  useTerms.setState({
    machines: {
      [m]: {
        status: 'ready',
        terminals: {},
        layout,
      } as never,
    },
  });
}

afterEach(() => {
  resetFindTargets();
  document.body.innerHTML = '';
  useStore.setState({ machineId: undefined, settingsTab: undefined, panel: undefined });
  useTerms.setState({ machines: {} });
});

describe('findTarget registry', () => {
  it('resolves DOM container containing activeElement with deepest-container precedence', () => {
    const outer = document.createElement('div');
    const inner = document.createElement('div');
    const btn = document.createElement('button');
    inner.appendChild(btn);
    outer.appendChild(inner);
    document.body.appendChild(outer);

    const outerT = makeTarget('outer', { priority: 10 });
    const innerT = makeTarget('inner', { priority: 1 });
    registerFindTarget(outerT, outer);
    registerFindTarget(innerT, inner);

    btn.focus();
    expect(activeFindTarget()?.id).toBe('inner');

    // When inner becomes inactive, falls back to outer container.
    registerFindTarget(makeTarget('inner', { isActive: () => false }), inner);
    expect(activeFindTarget()?.id).toBe('outer');
  });

  it('resolves [data-find-scope] ancestor when target registered without direct container', () => {
    const scope = document.createElement('div');
    scope.setAttribute('data-find-scope', 'custom-scope');
    const input = document.createElement('input');
    scope.appendChild(input);
    document.body.appendChild(scope);

    const t = makeTarget('custom-scope');
    registerFindTarget(t);
    input.focus();
    expect(activeFindTarget()).toBe(t);
  });

  it('resolves right-sidebar panel target when focus is inside .panel[data-panel]', () => {
    const panel = document.createElement('aside');
    panel.className = 'panel';
    panel.setAttribute('data-panel', 'search');
    const btn = document.createElement('button');
    panel.appendChild(btn);
    document.body.appendChild(panel);

    const pane = L.viewKey('p1');
    const panelTarget = makeTarget(panelFindKey('search'));
    const paneTarget = makeTarget(paneFindKey('local', pane));
    registerFindTarget(panelTarget);
    registerFindTarget(paneTarget);
    setFocusedPane('local', 'p1');
    useStore.setState({ panel: 'search' });

    btn.focus();
    expect(activeFindTarget()).toBe(panelTarget);
  });

  it('resolves focused workspace pane target and nested child target (e.g. PdfView in PreviewPane)', () => {
    const paneKey = L.viewKey('p1');
    const pane = document.createElement('div');
    pane.className = 'pane';
    pane.setAttribute('data-m', 'local');
    pane.setAttribute('data-pane', paneKey);
    const header = document.createElement('button');
    header.className = 'pane-header';
    header.setAttribute('data-m', 'local');
    header.setAttribute('data-pane', paneKey);
    const pdf = document.createElement('div');
    pane.appendChild(header);
    pane.appendChild(pdf);
    document.body.appendChild(pane);

    const previewTarget = makeTarget(paneFindKey('local', paneKey), { isActive: () => false });
    const pdfTarget = makeTarget('pdf:1', { priority: 2 });
    registerFindTarget(previewTarget, pane);
    registerFindTarget(pdfTarget, pdf);
    setFocusedPane('local', 'p1');

    // Focus on pane header resolves the child PdfView target.
    header.focus();
    expect(activeFindTarget()).toBe(pdfTarget);

    // Even with body focused (no activeElement inside pane), focused workspace pane resolves PdfView.
    header.blur();
    expect(activeFindTarget()).toBe(pdfTarget);
  });

  it('resolves active settings tab target when settings tab is shown', () => {
    const settingsTarget = makeTarget(SETTINGS_FIND_KEY);
    const paneTarget = makeTarget(paneFindKey('local', L.viewKey('p1')));
    registerFindTarget(settingsTarget);
    registerFindTarget(paneTarget);
    setFocusedPane('local', 'p1');
    useStore.setState({ settingsTab: { view: { page: 'general' }, active: true } });

    expect(activeFindTarget()).toBe(settingsTarget);

    useStore.setState({ settingsTab: { view: { page: 'general' }, active: false } });
    expect(activeFindTarget()).toBe(paneTarget);
  });

  it('prefers explicit synchronous preferred target and native focused target over stale DOM focus', () => {
    const panel = document.createElement('div');
    const btn = document.createElement('button');
    panel.appendChild(btn);
    document.body.appendChild(panel);

    const panelT = makeTarget('panel:search');
    const browserT = makeTarget(paneFindKey('local', 'v:b1'));
    registerFindTarget(panelT, panel);
    registerFindTarget(browserT);

    btn.focus();
    expect(activeFindTarget()).toBe(panelT);

    const inside = withPreferredFindTarget(browserT.id, () => activeFindTarget());
    expect(inside).toBe(browserT);
    expect(activeFindTarget()).toBe(panelT);

    setNativeFindTarget(browserT.id);
    expect(activeFindTarget()).toBe(browserT);
    setNativeFindTarget(undefined);
    expect(activeFindTarget()).toBe(panelT);
  });

  it('useFindTarget registers, updates handlers without churning, sets data-find-scope, and cleans up on unmount', () => {
    const open1 = vi.fn();
    const open2 = vi.fn();
    const next2 = vi.fn();
    const containerRef = createRef<HTMLDivElement>();

    function Demo({ active, fn, next }: { active: boolean; fn: (seed?: string) => void; next?: () => void }) {
      useFindTarget('demo:scope', containerRef, { open: fn, next }, active);
      return createElement('div', { ref: containerRef }, createElement('button', { type: 'button' }, 'inner'));
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    act(() => root.render(createElement(Demo, { active: true, fn: open1 })));
    expect(containerRef.current?.getAttribute('data-find-scope')).toBe('demo:scope');
    containerRef.current?.querySelector('button')?.focus();

    const first = activeFindTarget();
    expect(first?.id).toBe('demo:scope');
    first?.open('hello');
    expect(open1).toHaveBeenCalledWith('hello');
    expect(first?.next).toBeUndefined();

    act(() => root.render(createElement(Demo, { active: true, fn: open2, next: next2 })));
    const second = activeFindTarget();
    expect(second?.id).toBe('demo:scope');
    second?.open('world');
    second?.next?.();
    expect(open2).toHaveBeenCalledWith('world');
    expect(next2).toHaveBeenCalledTimes(1);

    act(() => root.render(createElement(Demo, { active: false, fn: open2, next: next2 })));
    expect(activeFindTarget()).toBeUndefined();

    act(() => root.unmount());
    expect(activeFindTarget()).toBeUndefined();
  });

  it('wires Databases Navigator and Monitor TaskManagerPanel to focus their filter inputs via activeFindTarget', () => {
    const dbHost = document.createElement('div');
    dbHost.className = 'pane';
    dbHost.setAttribute('data-m', 'local');
    dbHost.setAttribute('data-pane', L.viewKey('db1'));
    document.body.appendChild(dbHost);
    const dbRoot = createRoot(dbHost);
    act(() =>
      dbRoot.render(
        createElement(Navigator, {
          hidden: false,
          viewOnly: false,
          sqlitePath: '/tmp/app.db',
          sqliteAllowWrite: false,
          connections: [],
          connectionsError: null,
          selectedConnId: '',
          testingConnId: null,
          onSelectConnection: () => {},
          onNewConnection: () => {},
          onEditConnection: () => {},
          onDeleteConnection: () => {},
          onDuplicateConnection: () => {},
          onDisconnectConnection: () => {},
          onTestConnection: () => {},
          schema: { objects: [{ name: 'users', kind: 'table' }] } as never,
          schemaLoading: false,
          schemaError: null,
          selectedObj: null,
          onSelectObject: () => {},
          onRefresh: () => {},
        }),
      ),
    );
    const dbTree = dbHost.querySelector<HTMLElement>('.db-tree')!;
    act(() => dbTree.focus());
    const dbTarget = activeFindTarget();
    expect(dbTarget).toBeDefined();
    act(() => dbTarget!.open('user'));
    const dbSearch = dbHost.querySelector<HTMLInputElement>('.db-search input')!;
    expect(document.activeElement).toBe(dbSearch);
    expect(dbSearch.value).toBe('user');
    act(() => dbRoot.unmount());
    dbHost.remove();

    // Monitor TaskManagerPanel inside a right-sidebar panel.
    useStore.setState({
      machineId: 'local',
      order: ['local'],
      machines: { local: { id: 'local', label: 'local', kind: 'local', enabled: true, status: 'offline', updated_at: 1 } as never },
      panel: 'monitor',
    });
    const monPanel = document.createElement('aside');
    monPanel.className = 'panel';
    monPanel.setAttribute('data-panel', 'monitor');
    const monHeader = document.createElement('button');
    const monBody = document.createElement('div');
    monPanel.append(monHeader, monBody);
    document.body.appendChild(monPanel);
    const monRoot = createRoot(monBody);
    act(() => monRoot.render(createElement(TaskManagerPanel)));
    monHeader.focus();
    const monTarget = activeFindTarget();
    expect(monTarget).toBeDefined();
    act(() => monTarget!.open('node'));
    const monInput = monBody.querySelector<HTMLInputElement>('.monitor-search-input')!;
    expect(document.activeElement).toBe(monInput);
    expect(monInput.value).toBe('node');
    act(() => monRoot.unmount());
    monPanel.remove();
  });

  it('seeds find.open only when the selection lies within the resolved target container', () => {
    const paneA = document.createElement('div');
    paneA.className = 'pane';
    paneA.innerHTML = '<p id="sel-a">alphaToken</p>';
    const paneB = document.createElement('div');
    paneB.className = 'pane focused';
    paneB.tabIndex = -1;
    paneB.innerHTML = '<p id="sel-b">betaToken</p>';
    document.body.append(paneA, paneB);
    const openB = vi.fn();
    const offB = registerFindTarget(makeTarget('pane:m:b', { open: openB }), paneB);
    try {
      paneB.focus();
      const sel = window.getSelection()!;
      const rangeA = document.createRange();
      rangeA.selectNodeContents(paneA.querySelector('#sel-a')!);
      sel.removeAllRanges();
      sel.addRange(rangeA);
      commands['find.open'].run();
      expect(openB).toHaveBeenLastCalledWith(undefined);

      const rangeB = document.createRange();
      rangeB.selectNodeContents(paneB.querySelector('#sel-b')!);
      sel.removeAllRanges();
      sel.addRange(rangeB);
      commands['find.open'].run();
      expect(openB).toHaveBeenLastCalledWith('betaToken');
    } finally {
      offB();
      window.getSelection()?.removeAllRanges();
      paneA.remove();
      paneB.remove();
    }
  });
});
