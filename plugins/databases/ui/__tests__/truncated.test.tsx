// @vitest-environment jsdom
import { fillInput } from '@workspace/ui/testing/input';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { t } from '@host/i18n';
import { useStore } from '../../../../renderer/src/state/store';
import { DatabasePane } from '../DatabasePane';
import { formatCellValue, isTruncatedCell, toOriginalRef, type TruncatedCellValue } from '../api';
import { CellKind, cellKind, hasTruncatedKey } from '../model';
import { useDatabases } from '../state';
import { databasesPlugin } from '../index';
import { withPlugins } from '@test/plugins';

import { identityColumns, stubSqlite, type SqliteFixture } from './sqliteFixture';

withPlugins([databasesPlugin]);

async function flush() {
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe('databases truncated cells UI', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    sessionStorage.clear();
    localStorage.clear();
    useStore.setState({ toasts: [] });
    useDatabases.setState({
      connections: [],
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

  async function openTable({ id, ...fixture }: SqliteFixture & { id: string }) {
    const calls = stubSqlite(fixture);
    const { path } = fixture;
    await act(async () =>
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:' + id,
          view: {
            id,
            plugin: 'databases',
            kind: 'explorer',
            source: 'sqlite',
            path,
          },
          focused: true,
        }),
      ),
    );
    await flush();
    const enableBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('databases.sqlite.enableEdit')),
    )!;
    await act(async () => enableBtn.click());
    await flush();
    return calls;
  }

  it('identifies truncated stubs, formats preview, and strips preview in original refs', () => {
    const stub: TruncatedCellValue = {
      truncated: true,
      byteLength: 204800,
      sha256: 'a'.repeat(64),
      preview: 'hello world',
    };
    expect(isTruncatedCell(stub)).toBe(true);
    expect(cellKind(stub)).toBe(CellKind.Truncated);
    expect(formatCellValue(stub).text).toContain('204800');
    expect(formatCellValue(stub).text).toContain('hello world');
    expect(toOriginalRef({ id: 1, body: stub })).toEqual({
      id: 1,
      body: { truncated: true, byteLength: 204800, sha256: 'a'.repeat(64) },
    });
    expect(hasTruncatedKey({ id: 1, body: stub }, ['id'])).toBe(false);
    expect(hasTruncatedKey({ id: stub, body: 'ok' }, ['id'])).toBe(true);
  });

  it('renders truncated cells read-only, preserves digest ref on sibling edits, and becomes editable after loading full value', async () => {
    const sha = 'b'.repeat(64);
    const stub: TruncatedCellValue = {
      truncated: true,
      byteLength: 204800,
      sha256: sha,
      preview: 'start of large text',
    };
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fullText = 'start of large text ' + 'x'.repeat(200);
    const calls = await openTable({
      id: 'sq-trunc',
      path: '/data/large.sqlite3',
      table: 'docs',
      columns: [
        ...identityColumns,
        { name: 'amount', type: 'NUMERIC', nullable: true, primaryKey: false },
        { name: 'body', type: 'TEXT', nullable: true, primaryKey: false },
      ],
      rows: [
        { id: 1, title: 'Original', amount: '9007199254740993', body: stub },
        { id: 2, title: 'Second', amount: '2', body: stub },
      ],
      cell: async () => {
        await delayed;
        return {
          value: fullText,
          byteLength: fullText.length,
          sha256: sha,
          kind: 'text',
        };
      },
    });

    // Open Edit dialog
    const editBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!;
    await act(async () => editBtn.click());
    await flush();

    // Truncated `body` input is read-only and shows "Load full value"
    const bodyInput = document.querySelector<HTMLInputElement>('#db-field-body')!;
    const titleInput = document.querySelector<HTMLInputElement>('#db-field-title')!;
    expect(bodyInput.readOnly).toBe(true);
    expect(bodyInput.getAttribute('aria-readonly')).toBe('true');
    expect(bodyInput.value).toBe('start of large text');
    const loadBtn = document.querySelector<HTMLButtonElement>('.db-load-full')!;
    expect(loadBtn).not.toBeNull();
    expect(loadBtn.textContent).toBe(t('databases.rows.loadFullValue'));

    // Edit `title` without loading `body` and submit -> PATCH sends digest ref for `body` and only `title` in changes
    await fillInput(titleInput, 'Renamed');
    const form = document.querySelector<HTMLFormElement>('.db-row-editor')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const firstPatch = calls.find((c) => c.method === 'PATCH' && c.url.includes('/sqlite/rows'));
    expect(firstPatch).toBeDefined();
    expect(firstPatch?.body).toMatchObject({
      path: '/data/large.sqlite3',
      table: 'docs',
      key: { id: 1 },
      changes: { title: 'Renamed' },
      original: { id: 1, title: 'Original', body: { truncated: true, byteLength: 204800, sha256: sha } },
    });
    expect(firstPatch?.body?.changes).toEqual({ title: 'Renamed' });
    expect((firstPatch?.body?.original as Record<string, Record<string, unknown>>).body).not.toHaveProperty('preview');

    // Re-open Edit dialog, click "Load full value", verify field becomes editable, edit it, and save
    const editBtn2 = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!;
    await act(async () => editBtn2.click());
    await flush();

    const loadBtn2 = document.querySelector<HTMLButtonElement>('.db-load-full')!;
    await act(async () => loadBtn2.click());
    await flush();

    const cancel = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t('databases.cancel'))!;
    await act(async () => cancel.click());
    await flush();
    const other = host.querySelectorAll<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)[1]!;
    await act(async () => other.click());
    await flush();
    await act(async () => release());
    await flush();
    expect(document.querySelector<HTMLInputElement>('#db-field-title')!.value).toBe('Second');
    expect(document.querySelector<HTMLInputElement>('#db-field-body')!.readOnly).toBe(true);
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();
    const cellCall = calls.find((c) => c.method === 'POST' && c.url.includes('/sqlite/cell'));
    expect(cellCall?.body).toEqual({
      path: '/data/large.sqlite3',
      table: 'docs',
      key: { id: 1 },
      column: 'body',
    });

    const bodyInputAfter = document.querySelector<HTMLInputElement>('#db-field-body')!;
    expect(bodyInputAfter.readOnly).toBe(false);
    expect(bodyInputAfter.value).toBe(fullText);
    expect(document.querySelector('.db-load-full')).toBeNull();

    await fillInput(bodyInputAfter, 'Edited full body');
    const form2 = document.querySelector<HTMLFormElement>('.db-row-editor')!;
    await act(async () => {
      form2.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const patches = calls.filter((c) => c.method === 'PATCH' && c.url.includes('/sqlite/rows'));
    expect(patches).toHaveLength(2);
    expect(patches[1]?.body).toMatchObject({
      changes: { body: 'Edited full body' },
      key: { id: 2 },
      original: { id: 2, title: 'Second', body: { truncated: true, byteLength: 204800, sha256: sha } },
    });
  });

  it('shows non-editable notice and disables row mutations when a primary key column is truncated', async () => {
    const pkStub: TruncatedCellValue = {
      truncated: true,
      byteLength: 100000,
      sha256: 'c'.repeat(64),
      preview: 'giant-key',
    };
    await openTable({
      id: 'sq-pk',
      path: '/data/pk.sqlite3',
      table: 'blobs',
      columns: [
        { name: 'k', type: 'TEXT', nullable: false, primaryKey: true },
        { name: 'v', type: 'TEXT', nullable: true, primaryKey: false },
      ],
      rows: [{ k: pkStub, v: 'small' }],
    });

    expect(host.textContent).toContain(t('databases.rows.truncatedKeyReadOnly'));
    const editBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!;
    const deleteBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.delete')}"]`)!;
    expect(editBtn.getAttribute('aria-disabled')).toBe('true');
    expect(deleteBtn.getAttribute('aria-disabled')).toBe('true');
    await act(async () => editBtn.click());
    await flush();
    expect(document.querySelector('.db-row-editor')).toBeNull();
  });

  it('omits untouched loaded binary cells from changes and round-trips edited binary cells as BytesTag objects', async () => {
    const sha = 'd'.repeat(64);
    const stub: TruncatedCellValue = {
      truncated: true,
      byteLength: 100000,
      sha256: sha,
      preview: '[100000 bytes]',
    };
    const loadedBytes = { $type: 'bytes', base64: 'AQID' };
    const calls = await openTable({
      id: 'sq-bin',
      path: '/data/bin.sqlite3',
      table: 'blobs',
      columns: [...identityColumns, { name: 'payload', type: 'BLOB', nullable: true, primaryKey: false }],
      rows: [{ id: 1, title: 'Orig', payload: stub }],
      cell: async () => ({
        value: loadedBytes,
        byteLength: 3,
        sha256: sha,
        kind: 'bytes',
      }),
    });

    // Open editor, load the truncated BLOB cell, leave it untouched, edit only `title`, and save.
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();

    const titleInput = document.querySelector<HTMLInputElement>('#db-field-title')!;
    await fillInput(titleInput, 'Renamed');
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const patch1 = calls.find((c) => c.method === 'PATCH' && c.url.includes('/sqlite/rows'));
    expect(patch1?.body?.changes).toEqual({ title: 'Renamed' });
    expect(patch1?.body?.changes).not.toHaveProperty('payload');

    // Re-open, load full BLOB, intentionally edit it, and verify a BytesTag object is sent (not a JSON string).
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();

    const payloadInput = document.querySelector<HTMLInputElement>('#db-field-payload')!;
    await fillInput(payloadInput, JSON.stringify({ $type: 'bytes', base64: 'BAUG' }));
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const patches = calls.filter((c) => c.method === 'PATCH' && c.url.includes('/sqlite/rows'));
    expect(patches).toHaveLength(2);
    expect(patches[1]?.body?.changes).toEqual({ payload: { $type: 'bytes', base64: 'BAUG' } });
  });

  it('discards a late full-cell response and late failure from a previous row with distinct payload after switching rows', async () => {
    const sha1 = '1'.repeat(64);
    const sha2 = '2'.repeat(64);
    const stub1: TruncatedCellValue = { truncated: true, byteLength: 80000, sha256: sha1, preview: 'row1-preview' };
    const stub2: TruncatedCellValue = { truncated: true, byteLength: 90000, sha256: sha2, preview: 'row2-preview' };
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
    const deferredByKey = new Map<number, { resolve: (r: Response) => void; reject: (e: unknown) => void }>();

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ url, method, body });
      if (url.includes('/sqlite/schema')) {
        return Promise.resolve(
          Response.json({
            engine: 'sqlite',
            fileId: 'fid-switch',
            database: '/data/switch.sqlite3',
            readOnly: true,
            objects: [
              {
                name: 'docs',
                kind: 'table',
                columns: [...identityColumns, { name: 'body', type: 'TEXT', nullable: true, primaryKey: false }],
              },
            ],
          }),
        );
      }
      if (url.includes('/sqlite/rows') && method === 'GET') {
        return Promise.resolve(
          Response.json({
            fileId: 'fid-switch',
            columns: [...identityColumns, { name: 'body', type: 'TEXT', nullable: true, primaryKey: false }],
            rows: [
              { id: 1, title: 'Row One', body: stub1 },
              { id: 2, title: 'Row Two', body: stub2 },
            ],
            page: 1,
            pageSize: 50,
            total: 2,
            hasMore: false,
            primaryKeys: ['id'],
            readOnly: true,
          }),
        );
      }
      if (url.includes('/sqlite/cell') && method === 'POST') {
        // Deliberately ignore init?.signal to prove openId guards discard late responses even when transport races abort.
        const id = Number((body?.key as Record<string, unknown>)?.id);
        return new Promise<Response>((resolve, reject) => {
          deferredByKey.set(id, { resolve, reject });
        });
      }
      if (url.includes('/sqlite/rows') && method === 'PATCH') return Promise.resolve(Response.json({ updated: 1 }));
      return Promise.resolve(Response.json({}));
    });

    await act(async () =>
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:sq-switch',
          view: { id: 'sq-switch', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/data/switch.sqlite3' },
          focused: true,
        }),
      ),
    );
    await flush();
    const enableBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('databases.sqlite.enableEdit')),
    )!;
    await act(async () => enableBtn.click());
    await flush();

    // Start loading row 1's full cell, then cancel and open row 2.
    const editButtons = () => host.querySelectorAll<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`);
    await act(async () => editButtons()[0]!.click());
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();
    expect(deferredByKey.has(1)).toBe(true);

    const cancelBtn = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t('databases.cancel'))!;
    await act(async () => cancelBtn.click());
    await flush();

    await act(async () => editButtons()[1]!.click());
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();
    expect(deferredByKey.has(2)).toBe(true);

    // Row 2 resolves first with row 2's full body; then row 1's late response resolves with row 1's secret body.
    await act(async () =>
      deferredByKey.get(2)!.resolve(Response.json({ value: 'ROW2_ACTUAL_BODY', byteLength: 90000, sha256: sha2, kind: 'text' })),
    );
    await flush();
    await act(async () =>
      deferredByKey.get(1)!.resolve(Response.json({ value: 'ROW1_SECRET_BODY', byteLength: 80000, sha256: sha1, kind: 'text' })),
    );
    await flush();

    // Row 2 must keep its own value and never display or save row 1's late payload.
    expect(document.querySelector<HTMLInputElement>('#db-field-title')!.value).toBe('Row Two');
    expect(document.querySelector<HTMLInputElement>('#db-field-body')!.value).toBe('ROW2_ACTUAL_BODY');
    expect(useStore.getState().toasts).toHaveLength(0);

    await fillInput(document.querySelector<HTMLInputElement>('#db-field-title')!, 'Row Two Edited');
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    const patch = calls.find((c) => c.method === 'PATCH' && c.url.includes('/sqlite/rows'));
    expect(patch?.body).toMatchObject({ key: { id: 2 }, changes: { title: 'Row Two Edited' } });
    expect(patch?.body?.changes).not.toHaveProperty('body');

    // Late rejection from row 1 after switching to row 2 must not clear row 2's loading state or emit an error toast.
    deferredByKey.clear();
    await act(async () => editButtons()[0]!.click());
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();
    const cancel2 = [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t('databases.cancel'))!;
    await act(async () => cancel2.click());
    await flush();
    await act(async () => editButtons()[1]!.click());
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();
    await act(async () => deferredByKey.get(1)!.reject(new Error('stale boom')));
    await flush();
    expect(document.querySelector<HTMLButtonElement>('.db-load-full')!.disabled).toBe(true);
    expect(useStore.getState().toasts).toHaveLength(0);
  });

  it('aborts an in-flight full-cell fetch when disabling SQLite editing or reloading after a deleted-row conflict', async () => {
    const sha = 'f'.repeat(64);
    const stub: TruncatedCellValue = { truncated: true, byteLength: 90000, sha256: sha, preview: 'preview' };
    const signals: AbortSignal[] = [];

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/sqlite/schema')) {
        return Promise.resolve(
          Response.json({
            engine: 'sqlite',
            fileId: 'fid-abort',
            database: '/data/abort.sqlite3',
            readOnly: true,
            objects: [
              {
                name: 'docs',
                kind: 'table',
                columns: [...identityColumns, { name: 'body', type: 'TEXT', nullable: true, primaryKey: false }],
              },
            ],
          }),
        );
      }
      if (url.includes('/sqlite/rows') && method === 'GET') {
        return Promise.resolve(
          Response.json({
            fileId: 'fid-abort',
            columns: [...identityColumns, { name: 'body', type: 'TEXT', nullable: true, primaryKey: false }],
            rows: [{ id: 1, title: 'Orig', body: stub }],
            page: 1,
            pageSize: 50,
            total: 1,
            hasMore: false,
            primaryKeys: ['id'],
            readOnly: true,
          }),
        );
      }
      if (url.includes('/sqlite/rows') && method === 'PATCH') {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'conflict', message: 'deleted', current: null }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.includes('/sqlite/cell') && method === 'POST') {
        if (init?.signal) signals.push(init.signal);
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(Response.json({}));
    });

    await act(async () =>
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:sq-abort',
          view: { id: 'sq-abort', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/data/abort.sqlite3' },
          focused: true,
        }),
      ),
    );
    await flush();

    const toggleEdit = () =>
      [...host.querySelectorAll<HTMLButtonElement>('button')].find(
        (b) => b.textContent?.includes(t('databases.sqlite.enableEdit')) || b.textContent?.includes(t('databases.sqlite.disableEdit')),
      )!;
    await act(async () => toggleEdit().click());
    await flush();

    // 1. Disabling SQLite editing while fetchCell is in flight aborts the request.
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);

    await act(async () => toggleEdit().click());
    await flush();
    expect(signals[0]!.aborted).toBe(true);
    expect(document.querySelector('.db-row-editor')).toBeNull();

    // 2. Reloading after a deleted-row 409 conflict while fetchCell is in flight aborts the request.
    await act(async () => toggleEdit().click());
    await flush();
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();
    await fillInput(document.querySelector<HTMLInputElement>('#db-field-title')!, 'Draft');
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();
    expect(signals).toHaveLength(2);
    expect(signals[1]!.aborted).toBe(false);

    await act(async () => document.querySelector<HTMLButtonElement>('[data-action="reload"]')!.click());
    await flush();
    expect(signals[1]!.aborted).toBe(true);
    expect(document.querySelector('.db-row-editor')).toBeNull();
  });

  it('writes only the edited column when updating a multi-column row with int64, JSON, nullable, and truncated cells', async () => {
    const sha = 'a'.repeat(64);
    const stub: TruncatedCellValue = { truncated: true, byteLength: 100000, sha256: sha, preview: 'long...' };
    const calls = await openTable({
      id: 'sq-only-edited',
      path: '/data/multi.sqlite3',
      table: 'records',
      columns: [
        { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
        { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
        { name: 'big_id', type: 'BIGINT', nullable: false, primaryKey: false },
        { name: 'meta', type: 'JSON', nullable: true, primaryKey: false },
        { name: 'note', type: 'TEXT', nullable: true, primaryKey: false },
        { name: 'body', type: 'TEXT', nullable: true, primaryKey: false },
      ],
      rows: [
        {
          id: '9007199254740993',
          title: 'Initial',
          big_id: '9007199254740995',
          meta: { k: 1 },
          note: null,
          body: stub,
        },
      ],
    });

    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();
    await fillInput(document.querySelector<HTMLInputElement>('#db-field-title')!, 'Only Title Changed');
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const patch = calls.find((c) => c.method === 'PATCH' && c.url.includes('/sqlite/rows'));
    expect(patch?.body?.key).toEqual({ id: '9007199254740993' });
    expect(patch?.body?.changes).toEqual({ title: 'Only Title Changed' });
    expect(Object.keys(patch?.body?.changes as Record<string, unknown>)).toEqual(['title']);
  });

  it('restores a truncated field to retryable without error toast when saving another column aborts its fetch and fails', async () => {
    const sha = '9'.repeat(64);
    const stub: TruncatedCellValue = { truncated: true, byteLength: 90000, sha256: sha, preview: 'preview-retry' };
    const fullText = 'full-value-after-retry';
    let cellAttempt = 0;

    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      if (url.includes('/sqlite/schema')) {
        return Promise.resolve(
          Response.json({
            engine: 'sqlite',
            fileId: 'fid-retry',
            database: '/data/retry.sqlite3',
            readOnly: true,
            objects: [
              {
                name: 'docs',
                kind: 'table',
                columns: [...identityColumns, { name: 'body', type: 'TEXT', nullable: true, primaryKey: false }],
              },
            ],
          }),
        );
      }
      if (url.includes('/sqlite/rows') && method === 'GET') {
        return Promise.resolve(
          Response.json({
            fileId: 'fid-retry',
            columns: [...identityColumns, { name: 'body', type: 'TEXT', nullable: true, primaryKey: false }],
            rows: [{ id: 1, title: 'Orig', body: stub }],
            page: 1,
            pageSize: 50,
            total: 1,
            hasMore: false,
            primaryKeys: ['id'],
            readOnly: true,
          }),
        );
      }
      if (url.includes('/sqlite/rows') && method === 'PATCH') {
        return Promise.resolve(
          new Response(JSON.stringify({ error: 'conflict', message: 'conflict', current: { id: 1, title: 'Remote', body: stub } }), {
            status: 409,
            headers: { 'Content-Type': 'application/json' },
          }),
        );
      }
      if (url.includes('/sqlite/cell') && method === 'POST') {
        cellAttempt++;
        if (cellAttempt === 1) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
          });
        }
        return Promise.resolve(Response.json({ value: fullText, byteLength: fullText.length, sha256: sha, kind: 'text' }));
      }
      return Promise.resolve(Response.json({}));
    });

    await act(async () =>
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:sq-retry',
          view: { id: 'sq-retry', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/data/retry.sqlite3' },
          focused: true,
        }),
      ),
    );
    await flush();

    const enableBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('databases.sqlite.enableEdit')),
    )!;
    await act(async () => enableBtn.click());
    await flush();

    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();

    // Start loading full cell, then save an edit to `title` which aborts the cell load and fails with 409 conflict.
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();
    expect(document.querySelector<HTMLButtonElement>('.db-load-full')!.disabled).toBe(true);

    await fillInput(document.querySelector<HTMLInputElement>('#db-field-title')!, 'Local Draft');
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    // Editor stays open, no toast was emitted by the aborted fetch, and Load full value is retryable again.
    expect(document.querySelector('.db-row-editor')).not.toBeNull();
    expect(useStore.getState().toasts).toHaveLength(0);
    const loadBtn = document.querySelector<HTMLButtonElement>('.db-load-full')!;
    expect(loadBtn.disabled).toBe(false);
    expect(loadBtn.textContent).toBe(t('databases.rows.loadFullValue'));

    // Retrying without closing the editor succeeds and makes `body` editable.
    await act(async () => loadBtn.click());
    await flush();
    expect(cellAttempt).toBe(2);
    const bodyInput = document.querySelector<HTMLInputElement>('#db-field-body')!;
    expect(bodyInput.readOnly).toBe(false);
    expect(bodyInput.value).toBe(fullText);
    expect(document.querySelector('.db-load-full')).toBeNull();
  });
});
