// @vitest-environment jsdom
//
// Regression tests for Databases RowsGrid virtualization, cell pre-formatting,
// and single-row selection stability on large wide tables (200 rows x 50 cols).

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type ComponentProps } from 'react';
import { withTestRoot } from '@test/teardown';

const iconButtonRenders = vi.hoisted(() => ({ count: 0 }));

vi.mock('@workspace/ui', async (orig) => {
  const mod = await orig<typeof import('@workspace/ui')>();
  const OrigIconButton = mod.IconButton;
  return {
    ...mod,
    IconButton: ((props: ComponentProps<typeof OrigIconButton>) => {
      iconButtonRenders.count += 1;
      return createElement(OrigIconButton, props);
    }) as typeof OrigIconButton,
  };
});

import { TOOLTIP_TIMING } from '@workspace/ui';
import { t } from '@host/i18n';
import * as dbApi from '../api';
import { RowsGrid } from '../RowsGrid';

const ui = withTestRoot();

afterEach(async () => {
  await ui.unmount();
  iconButtonRenders.count = 0;
  vi.restoreAllMocks();
});

function makeWideDataset(rowCount: number, colCount: number) {
  const columns: dbApi.DbColumn[] = Array.from({ length: colCount }, (_, c) => ({
    name: c === 0 ? 'id' : `col_${c}`,
    type: c % 3 === 0 ? 'integer' : 'text',
    nullable: c > 0,
    primaryKey: c === 0,
  }));
  const rows: Record<string, unknown>[] = Array.from({ length: rowCount }, (_, r) => {
    const row: Record<string, unknown> = {};
    for (let c = 0; c < colCount; c++) {
      row[columns[c]!.name] = c === 0 ? r + 1 : c % 3 === 0 ? r * 10 + c : `r${r}_c${c}`;
    }
    return row;
  });
  const result: dbApi.QueryRowsResult = {
    columns,
    rows,
    page: 1,
    pageSize: rowCount,
    total: rowCount,
    hasMore: false,
    primaryKeys: ['id'],
    readOnly: false,
  };
  return { columns, rows, result };
}

describe('RowsGrid virtualization and memoized row stability', () => {
  it('mounts only viewport + overscan rows in a 200x50 grid and updates window on scroll', async () => {
    const { columns, result } = makeWideDataset(200, 50);
    const noop = () => {};
    await act(async () => {
      ui.draw(
        createElement(RowsGrid, {
          result,
          columns,
          target: { table: 'events', engine: dbApi.Engine.Postgres },
          loading: false,
          error: null,
          onRetry: noop,
          filtered: false,
          sort: [],
          canMutate: true,
          mutating: false,
          onSort: noop,
          onEdit: noop,
          onDelete: noop,
        }),
      );
    });

    const dataRows = () => [...ui.host.querySelectorAll<HTMLTableRowElement>('.db-grid tbody tr[data-sel-id]')];
    const initialMounted = dataRows();
    // 200 rows total, initial virtual height 600px -> mounts ~32 rows (<< 200) and << 10,000 <td>s.
    expect(initialMounted.length).toBeGreaterThan(10);
    expect(initialMounted.length).toBeLessThan(60);
    expect(ui.host.querySelectorAll('.db-grid tbody td.db-td').length).toBe(initialMounted.length * 50);
    expect(initialMounted[0]!.getAttribute('data-sel-id')).toBe('0');
    // Bottom spacer preserves total virtual height; no top spacer at scrollTop=0.
    expect(ui.host.querySelectorAll('.db-grid tbody tr.db-spacer')).toHaveLength(1);

    // Scroll deep into the middle of the 200-row table: mounts middle rows with both top and bottom spacers.
    const wrap = ui.host.querySelector<HTMLDivElement>('.db-grid-wrap')!;
    Object.defineProperty(wrap, 'clientHeight', { value: 600, configurable: true });
    wrap.scrollTop = 2600;
    await act(async () => {
      wrap.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    const middleMounted = dataRows();
    const firstId = Number(middleMounted[0]!.getAttribute('data-sel-id'));
    const lastId = Number(middleMounted.at(-1)!.getAttribute('data-sel-id'));
    expect(firstId).toBeGreaterThan(50);
    expect(lastId).toBeLessThan(180);
    expect(ui.host.querySelectorAll('.db-grid tbody tr.db-spacer')).toHaveLength(2);
    // Cell content at scrolled row matches exact row data.
    expect(middleMounted[0]!.querySelectorAll('.db-cell')[1]!.textContent).toBe(`r${firstId}_c1`);
  });

  it('pre-formats cells per result and only re-renders affected DataRows on single-row selection', async () => {
    const formatSpy = vi.spyOn(dbApi, 'formatCellValue');
    const { columns, result } = makeWideDataset(200, 50);
    const onEdit = vi.fn();
    const noop = () => {};

    iconButtonRenders.count = 0;
    await act(async () => {
      ui.draw(
        createElement(RowsGrid, {
          result,
          columns,
          target: { table: 'events', engine: dbApi.Engine.Postgres },
          loading: false,
          error: null,
          onRetry: noop,
          filtered: false,
          sort: [],
          canMutate: true,
          mutating: false,
          onSort: noop,
          onEdit,
          onDelete: noop,
        }),
      );
    });

    const mountedCount = ui.host.querySelectorAll('.db-grid tbody tr[data-sel-id]').length;
    // Initial render pre-formats all 200 x 50 cells once and mounts only visible rows (2 IconButtons each).
    expect(formatSpy).toHaveBeenCalledTimes(200 * 50);
    expect(iconButtonRenders.count).toBe(mountedCount * 2);
    formatSpy.mockClear();

    const rowEl = (id: number) => ui.host.querySelector<HTMLTableRowElement>(`.db-grid tbody tr[data-sel-id="${id}"]`)!;
    const gutter = (id: number) => rowEl(id).querySelector<HTMLElement>('td.db-gutter')!;

    // Selecting row 0 updates row 0 without re-rendering any unaffected mounted rows
    // (React Compiler also memoizes DataRow's <IconButton> elements across `selected` flips -> 0..2).
    iconButtonRenders.count = 0;
    await act(async () => {
      gutter(0).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(rowEl(0).getAttribute('aria-selected')).toBe('true');
    expect(rowEl(0).classList.contains('picked')).toBe(true);
    expect(rowEl(2).getAttribute('aria-selected')).toBe('false');
    expect(iconButtonRenders.count).toBeLessThanOrEqual(2);

    // Selecting row 2 updates only row 0 (deselected) and row 2 (selected) -> 0..4 IconButtons total!
    iconButtonRenders.count = 0;
    await act(async () => {
      gutter(2).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    });
    expect(rowEl(0).getAttribute('aria-selected')).toBe('false');
    expect(rowEl(0).classList.contains('picked')).toBe(false);
    expect(rowEl(2).getAttribute('aria-selected')).toBe('true');
    expect(rowEl(2).classList.contains('picked')).toBe(true);
    expect(iconButtonRenders.count).toBeLessThanOrEqual(4);

    // Scroll away so row 2 is unmounted, then press ArrowDown: cursor steps to off-screen
    // row 3 and the virtualized reveal fallback scrolls back to reveal and mount row 3.
    const wrap = ui.host.querySelector<HTMLDivElement>('.db-grid-wrap')!;
    Object.defineProperty(wrap, 'clientHeight', { value: 600, configurable: true });
    wrap.scrollTop = 2600;
    await act(async () => {
      wrap.dispatchEvent(new Event('scroll', { bubbles: true }));
    });
    expect(ui.host.querySelector('.db-grid tbody tr[data-sel-id="3"]')).toBeNull();

    await act(async () => {
      wrap.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    expect(wrap.scrollTop).toBeLessThan(2600);
    expect(rowEl(3)).not.toBeNull();
    expect(rowEl(3).getAttribute('aria-selected')).toBe('true');

    // Double-clicking a virtualized row still opens the row editor with the right row payload.
    await act(async () => {
      rowEl(3)
        .querySelector('td.db-td')!
        .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(onEdit).toHaveBeenCalledTimes(1);
    expect(onEdit).toHaveBeenCalledWith(result.rows[3]);

    // Zero cell re-formatting occurred across all selection clicks and keyboard navigation!
    expect(formatSpy).toHaveBeenCalledTimes(0);
  });

  it('uses delegated header tooltips without native title attributes and looks up multi-column sort via colSortMap', async () => {
    const { columns, result } = makeWideDataset(10, 8);
    const noop = () => {};
    vi.useFakeTimers();
    try {
      await act(async () => {
        ui.draw(
          createElement(RowsGrid, {
            result,
            columns,
            target: { table: 'events', engine: dbApi.Engine.Postgres },
            loading: false,
            error: null,
            onRetry: noop,
            filtered: false,
            sort: [
              { column: 'id', dir: dbApi.SortDir.Asc },
              { column: 'col_3', dir: dbApi.SortDir.Desc },
            ],
            canMutate: false,
            mutating: false,
            onSort: noop,
            onEdit: noop,
            onDelete: noop,
          }),
        );
      });

      const headers = [...ui.host.querySelectorAll<HTMLTableCellElement>('thead th.db-th:not(.db-gutter):not(.db-fill)')];
      expect(headers[0]!.getAttribute('aria-sort')).toBe('ascending');
      expect(headers[3]!.getAttribute('aria-sort')).toBe('descending');
      expect(headers[1]!.hasAttribute('aria-sort')).toBe(false);

      // Zero native title attributes anywhere in header buttons.
      const sortBtns = [...ui.host.querySelectorAll<HTMLButtonElement>('.db-th-btn')];
      expect(sortBtns).toHaveLength(8);
      for (const btn of sortBtns) expect(btn.hasAttribute('title')).toBe(false);

      // Hovering a column sort button shows delegated TooltipTargets hint.
      act(() => {
        sortBtns[3]!.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', pointerId: 1 }));
      });
      act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.delay));
      expect(document.querySelector('[role=tooltip]')?.textContent).toBe(t('databases.sortBy', { column: 'col_3' }));
    } finally {
      vi.useRealTimers();
    }
  });
});
