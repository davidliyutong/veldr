// @vitest-environment jsdom
//
// Wave 5C Databases Navigator virtualization, keyboard revealTop navigation,
// deferred search filtering, and single TreeRowHints compliance tests.

import { act, createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { withTestRoot } from '@test/teardown';
import { dispatchInput } from '@workspace/ui/testing/input';
import { TOOLTIP_TIMING } from '@workspace/ui';
import { t } from '@host/i18n';
import { Engine, ObjectKind, type DbObject, type DbSchemaResult } from '../api';
import { Navigator } from '../Navigator';

const ui = withTestRoot();

afterEach(async () => {
  await ui.unmount();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function makeLargeSchema(count: number): DbSchemaResult {
  const objects: DbObject[] = Array.from({ length: count }, (_, i) => ({
    schema: i < count / 2 ? 'public' : 'analytics',
    name: `table_${String(i).padStart(3, '0')}`,
    kind: i % 10 === 0 ? ObjectKind.View : ObjectKind.Table,
    columns: [
      { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
      { name: 'created_at', type: 'timestamptz', nullable: false, primaryKey: false },
    ],
  }));
  return { engine: Engine.SQLite, database: '/tmp/large.db', readOnly: true, objects };
}

function renderNavigator(schema: DbSchemaResult, onSelectObject = vi.fn()) {
  return ui.renderAsync(
    createElement(Navigator, {
      hidden: false,
      sqlitePath: '/tmp/large.db',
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
      schema,
      schemaLoading: false,
      schemaError: null,
      selectedObj: null,
      onSelectObject,
      onRefresh: () => {},
    }),
  );
}

describe('Databases Navigator virtualization & keyboard navigation (Wave 5C)', () => {
  it('virtualizes 500 tables + schema groups, updates window on scroll, and reveals targets via keyboard', async () => {
    const schema = makeLargeSchema(500);
    const onSelectObject = vi.fn();
    await renderNavigator(schema, onSelectObject);

    const tree = ui.host.querySelector<HTMLDivElement>(`[role="tree"][aria-label="${t('databases.tables')}"]`)!;
    expect(tree).not.toBeNull();
    Object.defineProperty(tree, 'clientHeight', { value: 480, configurable: true });

    const mountedRows = () => [...tree.querySelectorAll<HTMLElement>('.tree-row')];
    const initial = mountedRows();
    // 500 tables + 2 schema headers -> only viewport + overscan rows mounted (<< 500).
    expect(initial.length).toBeGreaterThan(10);
    expect(initial.length).toBeLessThan(60);
    expect(tree.querySelector('.db-group')?.textContent).toBe('public');

    // Zero native title attributes on any rendered row or group.
    expect(tree.querySelectorAll('[title]')).toHaveLength(0);

    // Scrolling into the analytics schema mounts middle/lower rows.
    tree.scrollTop = 7200;
    await act(async () => void tree.dispatchEvent(new Event('scroll')));
    const scrolled = mountedRows();
    const ids = scrolled.map((el) => el.getAttribute('data-id'));
    expect(ids.some((id) => id?.startsWith('analytics.'))).toBe(true);
    expect(tree.querySelector('[data-id="public.table_000"]')).toBeNull();

    // Keyboard End jumps to the last table (analytics.table_499) via revealTop, mounts it, and Enter selects it.
    await act(async () => tree.focus());
    await act(async () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true })));
    const lastRow = tree.querySelector<HTMLElement>('[data-id="analytics.table_499"]');
    expect(lastRow).not.toBeNull();
    expect(lastRow!.classList.contains('cursor')).toBe(true);
    await act(async () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(onSelectObject).toHaveBeenCalledWith({ schema: 'analytics', name: 'table_499' });

    // ArrowRight expands columns inline; ArrowDown moves into first column; ArrowLeft returns to parent and collapses.
    await act(async () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true })));
    expect(tree.querySelector('[data-column]')).not.toBeNull();
    await act(async () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true })));
    expect(tree.querySelector('.tree-row.cursor')?.hasAttribute('data-column')).toBe(true);
    await act(async () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })));
    expect(tree.querySelector('.tree-row.cursor')?.getAttribute('data-id')).toBe('analytics.table_499');
    await act(async () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true })));
    expect(tree.querySelector('[data-column]')).toBeNull();

    // Keyboard Home from deep scroll jumps to the first object AND reveals the top schema group header (scrollTop === 0).
    await act(async () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true, cancelable: true })));
    expect(tree.scrollTop).toBe(0);
    expect(tree.querySelector('.db-group')?.textContent).toBe('public');
    expect(tree.querySelector('.tree-row.cursor')?.getAttribute('data-id')).toBe('public.table_000');

    // Filtering while scrolled deep clamps scrollTop so matching items remain visible.
    const search = ui.host.querySelector<HTMLInputElement>('.db-search input')!;
    await act(async () => dispatchInput(search, 'table_005'));
    expect(tree.querySelector('[data-id="public.table_005"]')).not.toBeNull();
  });

  it('shows qualified object and column hints via a single TreeRowHints container without per-row Tooltip wrappers', async () => {
    const schema = makeLargeSchema(4);
    await renderNavigator(schema);

    vi.useFakeTimers();
    const tree = ui.host.querySelector<HTMLDivElement>(`[role="tree"][aria-label="${t('databases.tables')}"]`)!;
    const objText = tree.querySelector<HTMLElement>('[data-id="public.table_000"] .tree-text')!;
    expect(objText.dataset.detail).toBe('public.table_000');

    act(() => {
      objText.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', pointerId: 1 }));
    });
    act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.delay));
    expect(document.querySelector('[role=tooltip]')?.textContent).toBe('public.table_000');

    // Expand table_000 and verify column tooltip through the same TreeRowHints container.
    const twisty = tree.querySelector<HTMLElement>('[data-id="public.table_000"] .tree-twisty')!;
    await act(async () => twisty.click());
    const colText = tree.querySelector<HTMLElement>('[data-column] .tree-text')!;
    expect(colText.dataset.detail).toContain('id: bigint');
    act(() => {
      colText.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', pointerId: 1 }));
    });
    act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.delay));
    expect(document.querySelector('[role=tooltip]')?.textContent).toContain('id: bigint');
  });
});
