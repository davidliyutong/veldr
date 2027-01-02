// @vitest-environment jsdom
//
// Databases Navigator wires activeFindTarget to focus and seed its filter
// input.

import { act, createElement } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { withTestRoot } from '@test/teardown';
import { activeFindTarget, resetFindTargets } from '@host/findTarget';
import * as L from '@host/layout';
import { Navigator } from '../Navigator';

const ui = withTestRoot();

afterEach(() => {
  ui.unmount();
  resetFindTargets();
});

describe('Databases Navigator findTarget', () => {
  it('focuses and seeds its filter input via activeFindTarget', async () => {
    ui.host.className = 'pane';
    ui.host.setAttribute('data-m', 'local');
    ui.host.setAttribute('data-pane', L.viewKey('db1'));
    await ui.renderAsync(
      createElement(Navigator, {
        hidden: false,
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
    );
    const dbTree = ui.host.querySelector<HTMLElement>('.db-tree')!;
    act(() => dbTree.focus());
    const dbTarget = activeFindTarget();
    expect(dbTarget).toBeDefined();
    act(() => dbTarget!.open('user'));
    const dbSearch = ui.host.querySelector<HTMLInputElement>('.db-search input')!;
    expect(document.activeElement).toBe(dbSearch);
    expect(dbSearch.value).toBe('user');

    // Hiding the parent kept-alive DatabasePane disables the Navigator findTarget.
    await ui.renderAsync(
      createElement(Navigator, {
        hidden: false,
        paneShown: false,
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
    );
    expect(activeFindTarget()).toBeUndefined();
  });
});
