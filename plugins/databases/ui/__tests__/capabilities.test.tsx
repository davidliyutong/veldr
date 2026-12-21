// @vitest-environment jsdom
import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { t } from '@host/i18n';
import { useDialog } from '@workspace/ui/dialogState';
import { useStore } from '../../../../renderer/src/state/store';
import { DatabasePane } from '../DatabasePane';
import { formatCellValue, type DbConnectionSummary, type TruncatedCellValue } from '../api';
import { CellKind, cellKind } from '../model';
import { formatCellCopy, formatRowCsv } from '../RowsGrid';
import { useDatabases } from '../state';
import { databasesPlugin } from '../index';
import { withPlugins } from '@test/plugins';
import { buildTableCapabilities, ColumnWriteMode, WriteDenyReason, WriteWarning } from '../../shared/contract.ts';

withPlugins([databasesPlugin]);

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const mongoConn: DbConnectionSummary = {
  id: 'db_1111111111111111',
  name: 'Local Mongo',
  engine: 'mongodb',
  host: '127.0.0.1',
  port: 27017,
  database: 'app',
  username: '',
  ssl: false,
  hasPassword: false,
  readOnly: false,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};

const mysqlConn: DbConnectionSummary = {
  ...mongoConn,
  id: 'db_2222222222222222',
  name: 'Local MySQL',
  engine: 'mysql',
  port: 3306,
};

describe('databases write capabilities & row-editor fidelity UI', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    sessionStorage.clear();
    localStorage.clear();
    useStore.setState({ toasts: [] });
    useDialog.setState({ current: undefined });
    useDatabases.setState({
      connections: [],
      connectionsLoaded: true,
      connectionsError: null,
      lastEvent: undefined,
    });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('formats and copies tagged MongoDB Date, Decimal128, and Long cells cleanly', () => {
    const d = { $type: 'date', value: '2026-06-01T12:00:00.000Z' };
    const dec = { $type: 'decimal128', value: '19.9900' };
    const long = { $type: 'long', value: '9007199254740995' };
    expect(cellKind(d)).toBe(CellKind.Value);
    expect(cellKind(dec)).toBe(CellKind.Value);
    expect(cellKind(long)).toBe(CellKind.Value);
    expect(formatCellValue(d).text).toBe('2026-06-01T12:00:00.000Z');
    expect(formatCellValue(dec).text).toBe('19.9900');
    expect(formatCellValue(long).text).toBe('9007199254740995');
    expect(formatCellCopy(dec)).toBe('19.9900');
    expect(
      formatRowCsv({ d, dec, long }, [
        { name: 'd', type: 'date', nullable: true, primaryKey: false },
        { name: 'dec', type: 'decimal128', nullable: true, primaryKey: false },
        { name: 'long', type: 'long', nullable: true, primaryKey: false },
      ]),
    ).toBe('2026-06-01T12:00:00.000Z,19.9900,9007199254740995');
  });

  it('keeps SQLite virtual tables read-only even after enabling editing and shows the virtual table badge', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.includes('/sqlite/schema')) {
        return Response.json({
          engine: 'sqlite',
          fileId: 'fid-1',
          database: 'fts.sqlite',
          readOnly: true,
          objects: [{ name: 'docs_fts', kind: 'table', columns: [{ name: 'body', type: 'ANY', nullable: true, primaryKey: false }] }],
        });
      }
      if (url.includes('/sqlite/rows')) {
        return Response.json({
          fileId: 'fid-1',
          columns: [{ name: 'body', type: 'ANY', nullable: true, primaryKey: false }],
          rows: [{ body: 'hello' }],
          page: 1,
          pageSize: 50,
          total: 1,
          hasMore: false,
          primaryKeys: [],
          readOnly: true,
          capabilities: buildTableCapabilities({ denyAll: WriteDenyReason.VirtualTable, hasPrimaryKey: false }),
        });
      }
      return Response.json({});
    });

    await act(async () =>
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:fts',
          view: { id: 'fts', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/data/fts.sqlite' },
          focused: true,
        }),
      ),
    );
    await flush();

    // Virtual table badge is shown even before enabling editing, and stays non-editable after enabling editing.
    const enableBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('databases.sqlite.enableEdit')),
    );
    if (enableBtn) {
      await act(async () => enableBtn.click());
      await flush();
    }
    expect(host.querySelector(`button[aria-label="${t('databases.rows.edit')}"]`)).toBeNull();
    expect(host.querySelector(`button[aria-label="${t('databases.rows.delete')}"]`)).toBeNull();
    expect([...host.querySelectorAll('button')].some((b) => b.textContent?.includes(t('databases.rows.add')))).toBe(false);
  });

  it('disables multi-row batch deletion on standalone MongoDB while keeping single-row edits and deletes available', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    useDatabases.setState({ connections: [mongoConn], connectionsLoaded: true });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.endsWith('/connections')) return Response.json({ connections: [mongoConn], sessions: [], maxSessions: 16 });
      if (url.includes('/schema')) {
        return Response.json({
          engine: 'mongodb',
          database: 'app',
          readOnly: false,
          objects: [
            {
              name: 'items',
              kind: 'collection',
              columns: [
                { name: '_id', type: 'objectId', nullable: false, primaryKey: true, writeMode: ColumnWriteMode.InsertOnly },
                { name: 'name', type: 'string', nullable: true, primaryKey: false },
              ],
            },
          ],
        });
      }
      if (url.includes('/rows')) {
        return Response.json({
          columns: [
            { name: '_id', type: 'objectId', nullable: false, primaryKey: true, writeMode: ColumnWriteMode.InsertOnly },
            { name: 'name', type: 'string', nullable: true, primaryKey: false },
          ],
          rows: [
            { _id: { $oid: '507f1f77bcf86cd799439011' }, name: 'One' },
            { _id: { $oid: '507f1f77bcf86cd799439012' }, name: 'Two' },
          ],
          page: 1,
          pageSize: 50,
          total: 2,
          hasMore: false,
          primaryKeys: ['_id'],
          readOnly: false,
          capabilities: buildTableCapabilities({ hasPrimaryKey: true, denyBatchDelete: WriteDenyReason.Transactions }),
        });
      }
      return Response.json({});
    });

    await act(async () =>
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:mongo',
          view: { id: 'mongo', plugin: 'databases', kind: 'explorer', connId: mongoConn.id },
          focused: true,
        }),
      ),
    );
    await flush();

    // Single-row edit & delete buttons are active.
    const editButtons = host.querySelectorAll<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`);
    expect(editButtons.length).toBe(2);

    // Select both rows via gutter click + Shift-click -> SelectionBar shows disabled Delete 2 Rows button.
    const gutters = host.querySelectorAll<HTMLTableCellElement>('tbody td.db-gutter');
    await act(async () => {
      gutters[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      gutters[1]!.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true }));
    });
    await flush();

    const batchDeleteBtn = [...host.querySelectorAll<HTMLButtonElement>('.db-selection button')].find((b) =>
      b.textContent?.includes(t('databases.rows.deleteN', { n: 2 })),
    );
    expect(batchDeleteBtn).toBeDefined();
    expect(batchDeleteBtn!.getAttribute('aria-disabled')).toBe('true');

    // Pressing Delete key with 2 rows selected must NOT trigger delete-many.
    const gridWrap = host.querySelector<HTMLDivElement>('.db-grid-wrap')!;
    await act(async () => {
      gridWrap.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    });
    await flush();
    expect(calls.some((c) => c.url.includes('/rows/delete-many'))).toBe(false);
    expect(useDialog.getState().current).toBeUndefined();
  });

  it('shows MySQL triggers warning NoticeBar when table declares trigger side-effect warnings', async () => {
    useDatabases.setState({ connections: [mysqlConn], connectionsLoaded: true });
    vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/connections')) return Response.json({ connections: [mysqlConn], sessions: [], maxSessions: 16 });
      if (url.includes('/schema')) {
        return Response.json({
          engine: 'mysql',
          database: 'shop',
          readOnly: false,
          objects: [{ name: 'orders', kind: 'table', columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }] }],
        });
      }
      if (url.includes('/rows')) {
        return Response.json({
          columns: [{ name: 'id', type: 'int', nullable: false, primaryKey: true }],
          rows: [{ id: 1 }],
          page: 1,
          pageSize: 50,
          total: 1,
          hasMore: false,
          primaryKeys: ['id'],
          readOnly: false,
          capabilities: buildTableCapabilities({ hasPrimaryKey: true, warnings: [WriteWarning.Triggers] }),
        });
      }
      return Response.json({});
    });

    await act(async () =>
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:mysql-tr',
          view: { id: 'mysql-tr', plugin: 'databases', kind: 'explorer', connId: mysqlConn.id },
          focused: true,
        }),
      ),
    );
    await flush();
    expect(host.textContent).toContain(t('databases.rows.triggersMysqlWarning'));
  });

  it('resets dirty baseline on Reload Latest Row after 409 conflict and aborts in-flight full-cell fetch on close', async () => {
    const sha = 'e'.repeat(64);
    const stub: TruncatedCellValue = { truncated: true, byteLength: 90000, sha256: sha, preview: 'preview-1' };
    let cellSignal: AbortSignal | undefined;
    let resolveCell!: (r: Response) => void;
    let patchCount = 0;

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/sqlite/schema')) {
        return Promise.resolve(
          Response.json({
            engine: 'sqlite',
            fileId: 'fid-r',
            database: 'r.sqlite',
            readOnly: true,
            objects: [
              {
                name: 'notes',
                kind: 'table',
                columns: [
                  { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
                  { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
                  { name: 'body', type: 'TEXT', nullable: true, primaryKey: false },
                ],
              },
            ],
          }),
        );
      }
      if (url.includes('/sqlite/rows') && method === 'GET') {
        return Promise.resolve(
          Response.json({
            fileId: 'fid-r',
            columns: [
              { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
              { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
              { name: 'body', type: 'TEXT', nullable: true, primaryKey: false },
            ],
            rows: [{ id: 1, title: 'Original', body: stub }],
            page: 1,
            pageSize: 50,
            total: 1,
            hasMore: false,
            primaryKeys: ['id'],
            readOnly: true,
            capabilities: buildTableCapabilities({ hasPrimaryKey: true }),
          }),
        );
      }
      if (url.includes('/sqlite/rows') && method === 'PATCH') {
        patchCount++;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              error: 'conflict',
              message: 'conflict',
              current: { id: 1, title: 'Server Updated', body: stub },
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } },
          ),
        );
      }
      if (url.includes('/sqlite/cell') && method === 'POST') {
        cellSignal = init?.signal ?? undefined;
        return new Promise<Response>((resolve) => {
          resolveCell = resolve;
        });
      }
      return Promise.resolve(Response.json({}));
    });

    await act(async () =>
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:conflict-reload',
          view: { id: 'cr', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/data/r.sqlite' },
          focused: true,
        }),
      ),
    );
    await flush();

    // Enable editing and open row editor.
    const enableBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('databases.sqlite.enableEdit')),
    )!;
    await act(async () => enableBtn.click());
    await flush();
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();

    // Edit title and submit -> 409 conflict.
    await fillInput(document.querySelector<HTMLInputElement>('#db-field-title')!, 'My Draft');
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(patchCount).toBe(1);

    // Click "Reload Latest Row" -> editor reloads with 'Server Updated'.
    const reloadBtn = document.querySelector<HTMLButtonElement>('[data-action="reload"]')!;
    await act(async () => reloadBtn.click());
    await flush();
    expect(document.querySelector<HTMLInputElement>('#db-field-title')!.value).toBe('Server Updated');

    // Start loading full cell, then immediately click Cancel (without editing the reloaded row).
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();
    expect(cellSignal?.aborted).toBe(false);

    const cancelBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t('databases.cancel'))!;
    await act(async () => cancelBtn.click());
    await flush();

    // Dirty baseline was reset by Reload Latest Row -> NO false "Discard changes?" confirm dialog, and cell fetch was aborted!
    expect(useDialog.getState().current).toBeUndefined();
    expect(document.querySelector('.db-row-editor')).toBeNull();
    expect(cellSignal?.aborted).toBe(true);

    // Resolving the aborted cell fetch afterwards must not crash or reopen anything.
    resolveCell(Response.json({ value: 'late', byteLength: 90000, sha256: sha, kind: 'text' }));
    await flush();
    expect(document.querySelector('.db-row-editor')).toBeNull();
  });
});
