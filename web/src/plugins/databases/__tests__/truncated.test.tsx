// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}) } }));

import { t } from '../../../i18n';
import { useStore } from '../../../state/store';
import { DatabasePane } from '../DatabasePane';
import { formatCellValue, isTruncatedCell, toOriginalRef, type TruncatedCellValue } from '../api';
import { CellKind, cellKind, hasTruncatedKey } from '../model';
import { useDatabases } from '../state';
import { databasesPlugin } from '../index';
import { withPlugins } from '../../../__tests__/fixtures';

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
    useStore.setState({ viewOnly: false, toasts: [] });
    useDatabases.setState({ connections: [], connectionsError: null, lastEvent: undefined });
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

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
    const fullText = 'start of large text ' + 'x'.repeat(200);
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        calls.push({ url, method, body });

        if (url.includes('/sqlite/schema') && method === 'GET') {
          return new Response(
            JSON.stringify({
              engine: 'sqlite',
              database: '/data/large.sqlite3',
              readOnly: true,
              objects: [
                {
                  name: 'docs',
                  kind: 'table',
                  columns: [
                    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
                    { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
                    { name: 'body', type: 'TEXT', nullable: true, primaryKey: false },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes('/sqlite/rows') && method === 'GET') {
          return new Response(
            JSON.stringify({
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
            }),
            { status: 200 },
          );
        }
        if (url.includes('/sqlite/cell') && method === 'POST') {
          return new Response(
            JSON.stringify({
              value: fullText,
              byteLength: fullText.length,
              sha256: sha,
              kind: 'text',
            }),
            { status: 200 },
          );
        }
        if (url.includes('/sqlite/rows') && method === 'PATCH') {
          return new Response(JSON.stringify({ updated: 1 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    await act(async () => {
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:sq-trunc',
          view: { id: 'sq-trunc', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/data/large.sqlite3' },
          focused: true,
        }),
      );
    });
    await flush();

    // Enable editing on SQLite file
    const enableBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('databases.sqlite.enableEdit')),
    )!;
    await act(async () => enableBtn.click());
    await flush();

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
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(titleInput, 'Renamed');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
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
    expect(firstPatch?.body?.changes).not.toHaveProperty('body');
    expect((firstPatch?.body?.original as Record<string, Record<string, unknown>>).body).not.toHaveProperty('preview');

    // Re-open Edit dialog, click "Load full value", verify field becomes editable, edit it, and save
    const editBtn2 = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!;
    await act(async () => editBtn2.click());
    await flush();

    const loadBtn2 = document.querySelector<HTMLButtonElement>('.db-load-full')!;
    await act(async () => loadBtn2.click());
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

    await act(async () => {
      setter.call(bodyInputAfter, 'Edited full body');
      bodyInputAfter.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form2 = document.querySelector<HTMLFormElement>('.db-row-editor')!;
    await act(async () => {
      form2.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const patches = calls.filter((c) => c.method === 'PATCH' && c.url.includes('/sqlite/rows'));
    expect(patches).toHaveLength(2);
    expect(patches[1]?.body).toMatchObject({
      changes: { body: 'Edited full body' },
      original: { id: 1, title: 'Original', body: { truncated: true, byteLength: 204800, sha256: sha } },
    });
  });

  it('shows non-editable notice and disables row mutations when a primary key column is truncated', async () => {
    const pkStub: TruncatedCellValue = {
      truncated: true,
      byteLength: 100000,
      sha256: 'c'.repeat(64),
      preview: 'giant-key',
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/sqlite/schema')) {
          return new Response(
            JSON.stringify({
              engine: 'sqlite',
              database: '/data/pk.sqlite3',
              readOnly: true,
              objects: [
                {
                  name: 'blobs',
                  kind: 'table',
                  columns: [
                    { name: 'k', type: 'TEXT', nullable: false, primaryKey: true },
                    { name: 'v', type: 'TEXT', nullable: true, primaryKey: false },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            columns: [
              { name: 'k', type: 'TEXT', nullable: false, primaryKey: true },
              { name: 'v', type: 'TEXT', nullable: true, primaryKey: false },
            ],
            rows: [{ k: pkStub, v: 'small' }],
            page: 1,
            pageSize: 50,
            total: 1,
            hasMore: false,
            primaryKeys: ['k'],
            readOnly: true,
          }),
          { status: 200 },
        );
      }),
    );

    await act(async () => {
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:sq-pk',
          view: { id: 'sq-pk', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/data/pk.sqlite3' },
          focused: true,
        }),
      );
    });
    await flush();

    const enableBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('databases.sqlite.enableEdit')),
    )!;
    await act(async () => enableBtn.click());
    await flush();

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
    const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
        calls.push({ url, method, body });

        if (url.includes('/sqlite/schema') && method === 'GET') {
          return new Response(
            JSON.stringify({
              engine: 'sqlite',
              database: '/data/bin.sqlite3',
              readOnly: true,
              objects: [
                {
                  name: 'blobs',
                  kind: 'table',
                  columns: [
                    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
                    { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
                    { name: 'payload', type: 'BLOB', nullable: true, primaryKey: false },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes('/sqlite/rows') && method === 'GET') {
          return new Response(
            JSON.stringify({
              columns: [
                { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
                { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
                { name: 'payload', type: 'BLOB', nullable: true, primaryKey: false },
              ],
              rows: [{ id: 1, title: 'Orig', payload: stub }],
              page: 1,
              pageSize: 50,
              total: 1,
              hasMore: false,
              primaryKeys: ['id'],
              readOnly: true,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/sqlite/cell') && method === 'POST') {
          return new Response(JSON.stringify({ value: loadedBytes, byteLength: 3, sha256: sha, kind: 'bytes' }), { status: 200 });
        }
        if (url.includes('/sqlite/rows') && method === 'PATCH') {
          return new Response(JSON.stringify({ updated: 1 }), { status: 200 });
        }
        return new Response(JSON.stringify({}), { status: 200 });
      }),
    );

    await act(async () => {
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:sq-bin',
          view: { id: 'sq-bin', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/data/bin.sqlite3' },
          focused: true,
        }),
      );
    });
    await flush();

    const enableBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('databases.sqlite.enableEdit')),
    )!;
    await act(async () => enableBtn.click());
    await flush();

    // Open editor, load the truncated BLOB cell, leave it untouched, edit only `title`, and save.
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();
    await act(async () => document.querySelector<HTMLButtonElement>('.db-load-full')!.click());
    await flush();

    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    const titleInput = document.querySelector<HTMLInputElement>('#db-field-title')!;
    await act(async () => {
      setter.call(titleInput, 'Renamed');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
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
    await act(async () => {
      setter.call(payloadInput, JSON.stringify({ $type: 'bytes', base64: 'BAUG' }));
      payloadInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const patches = calls.filter((c) => c.method === 'PATCH' && c.url.includes('/sqlite/rows'));
    expect(patches).toHaveLength(2);
    expect(patches[1]?.body?.changes).toEqual({ payload: { $type: 'bytes', base64: 'BAUG' } });
  });
});
