// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}) } }));

import { actions } from '../actions';
import { t } from '../i18n';
import { builtinDefaults, useSettings } from '../settings';
import { useStore } from '../state/store';
import { terms } from '../state/terms';
import { fileMenuEntries, isSqliteFile } from '../plugins/files/ops';
import { DatabasePane } from '../plugins/databases/DatabasePane';
import { formatCellValue, openDatabaseTab, parseCellInput } from '../plugins/databases/api';
import '../plugins';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setPluginEnabled(id: string, on: boolean) {
  useSettings.setState((s) => ({
    values: { ...s.values, [`plugins.${id}.enabled`]: { value: on, source: 'global' } },
  }));
}

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

describe('databases plugin integration & utilities', () => {
  afterEach(() => {
    useSettings.setState({ values: {} });
    useStore.setState({ viewOnly: false, toasts: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('defaults to OFF in settings registry', () => {
    expect(builtinDefaults['plugins.databases.enabled']).toBe(false);
    expect(builtinDefaults['databases.sessionIdle']).toBe(10);
    expect(builtinDefaults['databases.maxSessions']).toBe(16);
  });

  it('detects SQLite extensions and exposes Open as Database in File Explorer only when enabled', () => {
    expect(isSqliteFile('/data/app.db')).toBe(true);
    expect(isSqliteFile('/data/app.sqlite')).toBe(true);
    expect(isSqliteFile('/data/APP.SQLITE3')).toBe(true);
    expect(isSqliteFile('/data/readme.md')).toBe(false);
    expect(isSqliteFile('/data/archive.db.bak')).toBe(false);

    const openSpy = vi.spyOn(actions, 'openView').mockResolvedValue('view:db1');

    // Hidden while plugin is off.
    setPluginEnabled('databases', false);
    const offMenu = fileMenuEntries('m1', ['/proj/dev.sqlite3']);
    expect(offMenu.some((e) => typeof e === 'object' && e.label === t('files.openAsDatabase'))).toBe(false);

    // Visible when enabled for SQLite files, hidden for non-SQLite files and folders.
    setPluginEnabled('databases', true);
    const txtMenu = fileMenuEntries('m1', ['/proj/notes.txt']);
    expect(txtMenu.some((e) => typeof e === 'object' && e.label === t('files.openAsDatabase'))).toBe(false);

    const dirMenu = fileMenuEntries('m1', ['/proj/dir.db'], { isDir: () => true });
    expect(dirMenu.some((e) => typeof e === 'object' && e.label === t('files.openAsDatabase'))).toBe(false);

    const dbMenu = fileMenuEntries('m1', ['/proj/dev.sqlite3']);
    const item = dbMenu.find((e) => typeof e === 'object' && e.label === t('files.openAsDatabase'));
    expect(item && typeof item === 'object').toBe(true);
    if (item && typeof item === 'object' && 'run' in item) item.run?.();
    expect(openSpy).toHaveBeenCalledWith(
      'm1',
      { plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/proj/dev.sqlite3' },
      { tab: true },
    );
  });

  it('stores only connId in workspace layout when opening a saved database connection', async () => {
    const openSpy = vi.spyOn(actions, 'openView').mockResolvedValue('view:db2');
    await openDatabaseTab('m1', { connId: 'db_0123456789abcdef' });
    expect(openSpy).toHaveBeenCalledWith('m1', { plugin: 'databases', kind: 'explorer', connId: 'db_0123456789abcdef' }, { tab: true });
  });

  it('formats and parses cell values cleanly across types', () => {
    expect(formatCellValue(null)).toEqual({ text: t('databases.rows.null'), isNull: true });
    expect(formatCellValue({ $oid: '507f1f77bcf86cd799439011' })).toEqual({
      text: '507f1f77bcf86cd799439011',
      isNull: false,
    });
    expect(formatCellValue({ $type: 'bytes', base64: 'aGVsbG8=' }).text).toContain('5');
    expect(parseCellInput('42', 'integer', false, 'postgres')).toBe(42);
    expect(parseCellInput('true', 'boolean', false, 'postgres')).toBe(true);
    expect(parseCellInput('anything', 'text', true, 'sqlite')).toBeNull();
    expect(parseCellInput('{"a":1}', 'jsonb', false, 'postgres')).toEqual({ a: 1 });
  });
});

describe('DatabasePane UI', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    useStore.setState({ viewOnly: false, toasts: [] });
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('browses connections, filters, sorts, edits and displays 409 conflict warnings', async () => {
    const mutateSpy = vi.spyOn(terms, 'mutate').mockImplementation(() => true);
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });

      if (url === '/api/p/databases/connections' && method === 'GET') {
        return new Response(
          JSON.stringify({
            connections: [
              {
                id: 'db_0123456789abcdef',
                name: 'Analytics PG',
                engine: 'postgres',
                host: '127.0.0.1',
                port: 5432,
                database: 'analytics',
                username: 'app',
                ssl: false,
                hasPassword: true,
                readOnly: false,
                createdAt: '2026-01-01T00:00:00Z',
                updatedAt: '2026-01-01T00:00:00Z',
              },
            ],
            sessions: [],
            maxSessions: 16,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/schema')) {
        return new Response(
          JSON.stringify({
            engine: 'postgres',
            database: 'analytics',
            readOnly: false,
            objects: [
              {
                schema: 'public',
                name: 'users',
                kind: 'table',
                columns: [
                  { name: 'id', type: 'integer', nullable: false, primaryKey: true },
                  { name: 'name', type: 'text', nullable: false, primaryKey: false },
                ],
              },
            ],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/rows?') && method === 'GET') {
        return new Response(
          JSON.stringify({
            columns: [
              { name: 'id', type: 'integer', nullable: false, primaryKey: true },
              { name: 'name', type: 'text', nullable: false, primaryKey: false },
            ],
            rows: [{ id: 1, name: 'Alice' }],
            page: 1,
            pageSize: 50,
            total: 1,
            hasMore: false,
            primaryKeys: ['id'],
            readOnly: false,
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/rows') && method === 'PATCH') {
        return new Response(
          JSON.stringify({
            error: 'conflict',
            message: 'row was modified concurrently',
            current: { id: 1, name: 'Alice Remote' },
          }),
          { status: 409 },
        );
      }
      return new Response('{}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    await act(async () => {
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:db1',
          view: { id: 'db1', plugin: 'databases', kind: 'explorer', connId: 'db_0123456789abcdef' },
          focused: true,
        }),
      );
    });
    await flush();

    expect(host.textContent).toContain('Analytics PG');
    expect(host.textContent).toContain('public.users');
    expect(host.textContent).toContain('Alice');

    // Click column header to sort.
    const nameSortBtn = [...host.querySelectorAll<HTMLButtonElement>('.db-th-btn')].find((b) => b.textContent?.includes('name'))!;
    await act(async () => nameSortBtn.click());
    await flush();
    expect(calls.some((c) => c.url.includes('sort=') && decodeURIComponent(c.url).includes('"dir":"asc"'))).toBe(true);

    // Edit row and trigger optimistic 409 conflict warning.
    const editBtn = host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!;
    await act(async () => editBtn.click());
    const nameInput = host.querySelector<HTMLInputElement>('#db-field-name')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(nameInput, 'Alice Local');
      nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const editorForm = host.querySelector<HTMLFormElement>('.db-row-editor')!;
    await act(async () => {
      editorForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const alert = host.querySelector('.db-conflict');
    expect(alert).not.toBeNull();
    expect(alert?.textContent).toContain(t('databases.conflict.title'));
    expect(alert?.textContent).toContain('Alice Remote');

    // Selecting connection updates layout with connId only.
    const connBtn = host.querySelector<HTMLButtonElement>('.db-conn-select')!;
    await act(async () => connBtn.click());
    expect(mutateSpy).toHaveBeenCalled();
  });

  it('opens SQLite files read-only by default and requires explicit toggle to enable editing', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        calls.push({ method, url, body });

        if (url.includes('/sqlite/schema')) {
          return new Response(
            JSON.stringify({
              engine: 'sqlite',
              database: 'app.sqlite3',
              readOnly: true,
              objects: [
                {
                  name: 'items',
                  kind: 'table',
                  columns: [
                    { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
                    { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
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
              ],
              rows: [{ id: 1, title: 'One' }],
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
        return new Response(JSON.stringify({ inserted: 1, row: { id: 2, title: 'Two' } }), { status: 201 });
      }),
    );

    await act(async () => {
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:sq1',
          view: { id: 'sq1', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/data/app.sqlite3' },
          focused: true,
        }),
      );
    });
    await flush();

    // Default read-only: no Add Row or row edit buttons rendered.
    expect(host.textContent).toContain('/data/app.sqlite3');
    expect(host.textContent).toContain(t('databases.sqlite.readOnly'));
    expect(host.querySelector(`button[aria-label="${t('databases.rows.edit')}"]`)).toBeNull();

    // Explicitly toggle editing on.
    const toggleBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('databases.sqlite.enableEdit')),
    )!;
    await act(async () => toggleBtn.click());
    await flush();

    expect(host.textContent).toContain(t('databases.sqlite.editable'));
    expect(host.querySelector(`button[aria-label="${t('databases.rows.edit')}"]`)).not.toBeNull();

    // Insert a row and confirm allowWrite: true is sent.
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(t('databases.rows.add')))!;
    await act(async () => addBtn.click());
    const idInput = host.querySelector<HTMLInputElement>('#db-field-id')!;
    const titleInput = host.querySelector<HTMLInputElement>('#db-field-title')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(idInput, '2');
      idInput.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(titleInput, 'Two');
      titleInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = host.querySelector<HTMLFormElement>('.db-row-editor')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const postCall = calls.find((c) => c.method === 'POST' && c.url.includes('/sqlite/rows'));
    expect(postCall).toBeDefined();
    expect(postCall?.body).toMatchObject({ path: '/data/app.sqlite3', table: 'items', allowWrite: true });
  });
});
