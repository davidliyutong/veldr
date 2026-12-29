// @vitest-environment jsdom
import { emitReconnect } from '@host/reconnect';
import { dispatchInput, fillInput } from '@workspace/ui/testing/input';
import { identityColumns, stubSqlite } from './sqliteFixture';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';

vi.mock('../../../../renderer/src/lib/conn', () => ({ conn: { setTheme: () => {}, api: () => Promise.resolve({}) } }));

import { actions } from '../../../../renderer/src/actions';
import { writePersistent } from '@workspace/ui/persistentState';
import { useDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { builtinDefaults, useSettings } from '@host/settings';
import { useStore } from '../../../../renderer/src/state/store';
import { terms } from '../../../../renderer/src/state/terms';
import * as L from '@host/layout';
import { fileMenuEntries } from '../../../files/ui/ops';
import { useMenu, isItem } from '@workspace/ui/contextMenu';
import { formatCellCopy, formatRowCsv, formatRowJson, formatRowsInsert, formatRowsJson, formatRowsTsv, rowCellMenu } from '../RowsGrid';
import { isMac } from '@workspace/input/keys';
import { DatabasePane } from '../DatabasePane';
import { chipsShown, FilterBar } from '../FilterBar';
import { TOOLTIP_TIMING } from '@workspace/ui';
import {
  DatabaseError,
  databasesApi,
  dbErrorText,
  formatCellValue,
  openDatabaseTab,
  parseCellInput,
  showSqliteInPane,
  valueToInput,
  type DbObject,
} from '../api';
import { hasSqliteExtension, hasSqliteHeader, sniffSqliteFile, SQLITE_HEADER } from '@host/sqliteSniff';
import { connectionViewFields, connIdOf, DATABASES_PLUGIN, databaseViewTitle, sqlitePathOf, sqliteViewFields } from '../view';
import {
  cellKind,
  createBody,
  emptyForm,
  formFromSummary,
  groupObjects,
  isNumericType,
  matchRanges,
  pageCount,
  rowRange,
  updateBody,
} from '../model';
import { loadPref, savePref } from '../../../../renderer/src/state/store';
import { withPlugins } from '@test/plugins';
import { databasesMessage, loadDatabaseConnections, useDatabases } from '../state';
import { databasesPlugin } from '..';
import { filesPlugin } from '../../../files/ui';

withPlugins([databasesPlugin, filesPlugin]);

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

describe('databases failures', () => {
  it('translates database errors and falls back to shared messages', () => {
    for (const code of ['forbidden', 'stale', 'credential_corrupt', 'credential_key_invalid', 'fs_unsupported'] as const) {
      expect(dbErrorText(new DatabaseError(code, 'internal reason', 500))).toBe(t(`databases.error.${code}`));
    }
    expect(dbErrorText(new DatabaseError('credential_key_unsafe', 'unsafe key', 500))).toBe(t('error.credential_key_unsafe'));
  });

  it('keep what the database engine said, its own words', async () => {
    const detail = 'UNIQUE constraint failed: users.email';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'constraint', message: 'the hub’s log', detail }), { status: 409 })),
    );
    const e = await databasesApi.insertRow('db_0123456789abcdef', { table: 'users', values: { id: 1 } }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DatabaseError);
    expect((e as DatabaseError).detail).toBe(detail);
    expect((e as DatabaseError).status).toBe(409);
    const text = dbErrorText(e);
    expect(text).toContain(t('databases.error.constraint'));
    expect(text).not.toContain('the hub’s log');
    vi.unstubAllGlobals();
  });

  it('say a hub that cannot be reached in the common words', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }),
    );
    const e = await databasesApi.listConnections().catch((x: unknown) => x);
    expect(dbErrorText(e)).toBe(t('error.network'));
    vi.unstubAllGlobals();
  });
});

const analytics = {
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
} as const;

describe('databases plugin integration & utilities', () => {
  afterEach(() => {
    useSettings.setState({ values: {} });
    useStore.setState({ toasts: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('refreshes a connection list overtaken by a change and resets it on reconnect', async () => {
    setPluginEnabled(DATABASES_PLUGIN, true);
    const empty = { connections: [], sessions: [], maxSessions: 16 };
    const read = vi
      .spyOn(databasesApi, 'listConnections')
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ ...empty, connections: [analytics] })
      .mockResolvedValue(empty);
    const loading = loadDatabaseConnections();
    databasesMessage('', { t: 'changed', kind: 'connections' });
    expect(await loading).toEqual([analytics]);
    expect(read).toHaveBeenCalledTimes(2);
    emitReconnect();
    expect(read).toHaveBeenCalledTimes(3);
    await loadDatabaseConnections();
    expect(useDatabases.getState()).toMatchObject({ connections: [], connectionsLoaded: true, lastEvent: { kind: 'reconnect' } });
  });

  it('defaults to OFF in settings registry', () => {
    expect(builtinDefaults['plugins.databases.enabled']).toBe(false);
    expect(builtinDefaults['databases.sessionIdle']).toBe(10);
    expect(builtinDefaults['databases.maxSessions']).toBe(16);
  });

  it('takes a file for a SQLite database by its header, its name being a hint only', () => {
    const header = new TextEncoder().encode('SQLite format 3\0');
    expect(SQLITE_HEADER).toEqual(header);
    expect(hasSqliteHeader(new Uint8Array([...header, 0x10, 0x00, 0x01]))).toBe(true);
    expect(hasSqliteHeader(header.subarray(0, 15))).toBe(false);
    expect(hasSqliteHeader(new TextEncoder().encode('SQLite format 2\0'))).toBe(false);
    expect(hasSqliteHeader(new Uint8Array(0))).toBe(false);

    expect(hasSqliteExtension('/data/app.db')).toBe(true);
    expect(hasSqliteExtension('/data/app.sqlite')).toBe(true);
    expect(hasSqliteExtension('/data/APP.SQLITE3')).toBe(true);
    expect(hasSqliteExtension('/data/readme.md')).toBe(false);
    expect(hasSqliteExtension('/data/archive.db.bak')).toBe(false);
  });

  it('reads no more of a file than SQLite’s header, as a range, to tell a database', async () => {
    const asked: Array<{ url: string; range: string | null }> = [];
    let cancelled = false;
    let body: () => ReadableStream<Uint8Array>;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        asked.push({ url: String(input), range: new Headers(init?.headers).get('Range') });
        return new Response(body(), { status: 206 });
      }),
    );
    // A server that ignores the range and sends the header in pieces, then more.
    body = () => {
      const chunks = [SQLITE_HEADER.subarray(0, 6), SQLITE_HEADER.subarray(6), new Uint8Array(1 << 16)];
      return new ReadableStream({
        pull(c) {
          const next = chunks.shift();
          if (next) c.enqueue(next);
        },
        cancel() {
          cancelled = true;
        },
      });
    };
    expect(await sniffSqliteFile('m1', '/data/History')).toBe(true);
    expect(asked).toEqual([{ url: '/api/m/m1/file?path=%2Fdata%2FHistory', range: `bytes=0-${SQLITE_HEADER.length - 1}` }]);
    expect(cancelled).toBe(true);

    body = () => new Blob([new TextEncoder().encode('PK\x03\x04 not a database')]).stream();
    expect(await sniffSqliteFile('m1', '/data/app.db')).toBe(false);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('forbidden', { status: 403 })),
    );
    expect(await sniffSqliteFile('m1', '/data/app.db')).toBe(false);
  });

  it('offers Open in Database Viewer in the File Explorer for files named as SQLite databases while the plugin is on', () => {
    const openSpy = vi.spyOn(actions, 'openView').mockResolvedValue('view:db1');
    const offered = (menu: ReturnType<typeof fileMenuEntries>) =>
      menu.find((e) => typeof e === 'object' && e.label === t('files.openInDatabaseViewer'));

    // Hidden while plugin is off.
    setPluginEnabled(DATABASES_PLUGIN, false);
    expect(offered(fileMenuEntries('m1', ['/proj/dev.sqlite3']))).toBeUndefined();

    // Visible when enabled for SQLite files, hidden for non-SQLite files and folders.
    setPluginEnabled(DATABASES_PLUGIN, true);
    expect(offered(fileMenuEntries('m1', ['/proj/notes.txt']))).toBeUndefined();
    expect(offered(fileMenuEntries('m1', ['/proj/dir.db'], { isDir: () => true }))).toBeUndefined();

    const item = offered(fileMenuEntries('m1', ['/proj/dev.sqlite3']));
    expect(item && typeof item === 'object').toBe(true);
    if (item && typeof item === 'object' && 'run' in item) item.run?.();
    expect(openSpy).toHaveBeenCalledWith(
      'm1',
      { plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/proj/dev.sqlite3' },
      { tab: true, reuse: expect.any(Function) },
    );
    // The tab of the same file is shown again rather than another opened.
    const reuse = openSpy.mock.calls[0][2]!.reuse!;
    expect(reuse({ id: 'a', ...sqliteViewFields('/proj/dev.sqlite3') })).toBe(true);
    expect(reuse({ id: 'b', ...sqliteViewFields('/proj/other.sqlite3') })).toBe(false);
    expect(reuse({ id: 'c', ...connectionViewFields('db_0123456789abcdef') })).toBe(false);
  });

  it('stores only connId in workspace layout when opening a saved database connection', async () => {
    const openSpy = vi.spyOn(actions, 'openView').mockResolvedValue('view:db2');
    await openDatabaseTab('m1', { connId: 'db_0123456789abcdef' });
    expect(openSpy).toHaveBeenCalledWith('m1', { plugin: 'databases', kind: 'explorer', connId: 'db_0123456789abcdef' }, { tab: true });
  });

  it('turns an editor pane into the database viewer of its SQLite file, in its place', () => {
    let layout = L.createWorkspace(L.emptyLayout, 'w', 'site', '/srv');
    layout = L.openPane(layout, { view: { id: 'e1', plugin: 'files', kind: 'editor', path: '/srv/app.db', preview: true } }, 'w');
    const mutate = vi.spyOn(terms, 'mutate').mockImplementation((_m, change) => {
      layout = change(layout);
      return true;
    });
    const source = { plugin: 'files', kind: 'editor', path: '/srv/app.db' };
    const original = layout;
    showSqliteInPane('m1', L.viewKey('e1'), { ...source, path: '/srv/other.db' });
    expect(layout).toBe(original);
    showSqliteInPane('m1', L.viewKey('e1'), { ...source, kind: 'scratch' });
    expect(layout).toBe(original);
    mutate.mockClear();
    showSqliteInPane('m1', L.viewKey('e1'), source);
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(L.findLeaf(layout, L.viewKey('e1'))).toMatchObject({
      view: { id: 'e1', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/srv/app.db' },
    });
    const view = (L.findLeaf(layout, L.viewKey('e1')) as L.PluginLeaf).view;
    expect(view.preview).toBeUndefined();
    expect(sqlitePathOf(view)).toBe('/srv/app.db');
    expect(connIdOf(view)).toBe('');
    expect(databaseViewTitle(view)).toBe('app.db');
  });

  it('reads a pane’s source from its leaf, trusting only what has the right shape', () => {
    expect(sqlitePathOf({ id: 'a', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: 42 })).toBeUndefined();
    expect(sqlitePathOf({ id: 'a', plugin: 'databases', kind: 'explorer', path: '/x.db' })).toBeUndefined();
    expect(connIdOf({ id: 'a', ...connectionViewFields('db_0123456789abcdef') })).toBe('db_0123456789abcdef');
    expect(connIdOf({ id: 'a', plugin: 'databases', kind: 'explorer', connId: 7 })).toBe('');
    expect(databaseViewTitle({ id: 'a', ...connectionViewFields() })).toBe(t('databases.title'));
    expect(databaseViewTitle({ id: 'a', ...connectionViewFields('db_0123456789abcdef') }, 'Prod')).toBe('Prod');
    expect(databaseViewTitle({ id: 'a', ...sqliteViewFields('/data/dir/') })).toBe('dir');
  });

  it('formats and parses cell values cleanly across types', () => {
    expect(formatCellValue(null)).toEqual({ text: t('databases.rows.null'), isNull: true });
    expect(formatCellValue({ $oid: '507f1f77bcf86cd799439011' })).toEqual({
      text: '507f1f77bcf86cd799439011',
      isNull: false,
    });
    expect(formatCellValue({ $type: 'bytes', base64: 'aGVsbG8=' }).text).toContain('5');
    expect(parseCellInput('42', 'integer', false, 'postgres')).toBe(42);
    expect(parseCellInput('007', 'mixed', false, 'mongodb')).toBe('007');
    expect(parseCellInput('true', 'string | boolean', false, 'mongodb', 'false')).toBe('true');
    expect(parseCellInput('007', 'string', true, 'mongodb', '008')).toBeNull();
    expect(parseCellInput('0.00000010', 'number', false, 'mongodb')).toBe(1e-7);
    for (const value of ['9007199254740993', '1.0000000000000001', '[9007199254740993]']) {
      expect(() => parseCellInput(value, 'mixed', false, 'mongodb')).toThrow(DatabaseError);
    }
    expect(parseCellInput('true', 'boolean', false, 'postgres')).toBe(true);
    expect(parseCellInput('anything', 'text', true, 'sqlite')).toBeNull();
    expect(parseCellInput('{"a":1}', 'jsonb', false, 'postgres')).toEqual({ a: 1 });
  });

  it('preserves 64-bit integer precision in parseCellInput without rounding unsafe integers or coercing non-numeric SQL types', () => {
    for (const engine of ['postgres', 'mysql', 'sqlite'] as const) {
      expect(parseCellInput('9007199254740991', 'bigint', false, engine)).toBe(9007199254740991);
      expect(parseCellInput('9007199254740992', 'bigint', false, engine)).toBe('9007199254740992');
      expect(parseCellInput('9007199254740993', 'bigint', false, engine)).toBe('9007199254740993');
      expect(parseCellInput('9223372036854775807', 'INTEGER', false, engine)).toBe('9223372036854775807');
      expect(parseCellInput('-9223372036854775808', 'bigserial', false, engine)).toBe('-9223372036854775808');
      // Fractional text near MAX_SAFE_INTEGER must not silently round to 9007199254740991.
      expect(parseCellInput('9007199254740990.9999999999999999', 'bigint', false, engine)).toBe('9007199254740990.9999999999999999');
    }
    // PostgreSQL types containing "int" as a substring must never be implicitly coerced to numbers.
    expect(parseCellInput('10', 'interval', false, 'postgres')).toBe('10');
    expect(parseCellInput('10', 'point', false, 'postgres')).toBe('10');
    // Long tags render as numeric strings in valueToInput and re-tag canonical 64-bit integer edits on SQLite & MongoDB.
    const longTag = { $type: 'long', value: '9007199254740993' } as const;
    const longJson = JSON.stringify(longTag);
    expect(valueToInput(longTag)).toBe('9007199254740993');
    expect(parseCellInput('9007199254740995', '', false, 'sqlite', longTag)).toEqual({
      $type: 'long',
      value: '9007199254740995',
    });
    expect(parseCellInput('-9223372036854775808', 'BLOB', false, 'sqlite', longTag)).toEqual({
      $type: 'long',
      value: '-9223372036854775808',
    });
    expect(parseCellInput('42', 'ANY', false, 'sqlite', longTag)).toEqual({ $type: 'long', value: '42' });
    expect(parseCellInput('9223372036854775808', '', false, 'sqlite', longTag)).toBe('9223372036854775808');
    expect(parseCellInput('007', '', false, 'sqlite', longTag)).toBe('007');
    expect(parseCellInput(longJson, 'TEXT', false, 'sqlite', 'old')).toBe(longJson);
    expect(parseCellInput(longJson, 'REAL', false, 'sqlite', 1.5)).toBe(longJson);
    expect(parseCellInput(longJson, 'ANY', false, 'sqlite')).toBe(longJson);
    expect(parseCellInput(longJson, '', false, 'sqlite', longTag)).toBe(longJson);
    expect(parseCellInput('9007199254740995', 'long', false, 'mongodb', longTag)).toEqual({
      $type: 'long',
      value: '9007199254740995',
    });
    expect(parseCellInput('42', 'long', false, 'mongodb', longTag)).toEqual({ $type: 'long', value: '42' });
    expect(() => parseCellInput('9223372036854775808', 'long', false, 'mongodb', longTag)).toThrow(DatabaseError);
    for (const engine of ['postgres', 'mysql'] as const) {
      expect(parseCellInput(longJson, 'ANY', false, engine)).toBe(longJson);
      expect(parseCellInput(longJson, 'ANY', false, engine, longTag)).toBe(longJson);
      expect(parseCellInput('9007199254740995', 'ANY', false, engine, longTag)).toBe('9007199254740995');
    }
    expect(parseCellInput('9007199254740993', 'ANY', false, 'sqlite')).toBe('9007199254740993');
  });

  it('interprets BytesTag JSON in parseCellInput only when original is BytesTag or on binary/affinity-less columns without a non-null original', () => {
    const bytesTag = { $type: 'bytes', base64: 'AQID' } as const;
    const bytesJson = JSON.stringify(bytesTag);
    const origBytes = { $type: 'bytes', base64: 'AA==' } as const;

    // Arbitrary non-binary columns keep literal JSON text on insert, from NULL, and when editing strings.
    for (const [type, engine] of [
      ['TEXT', 'sqlite'],
      ['VARCHAR(255)', 'sqlite'],
      ['INTEGER', 'sqlite'],
      ['REAL', 'sqlite'],
      ['text', 'postgres'],
      ['character varying', 'postgres'],
      ['text', 'mysql'],
      ['varchar(255)', 'mysql'],
    ] as const) {
      expect(parseCellInput(bytesJson, type, false, engine)).toBe(bytesJson);
      expect(parseCellInput(bytesJson, type, false, engine, null)).toBe(bytesJson);
      expect(parseCellInput(bytesJson, type, false, engine, 'old')).toBe(bytesJson);
    }
    // Affinity-less SQLite column with an existing non-bytes value keeps literal JSON text.
    expect(parseCellInput(bytesJson, 'ANY', false, 'sqlite', 'hello')).toBe(bytesJson);

    // Binary / SQLite affinity-less columns accept BytesTag on new inserts and NULL edits.
    for (const [type, engine] of [
      ['BLOB', 'sqlite'],
      ['ANY', 'sqlite'],
      ['', 'sqlite'],
      ['bytea', 'postgres'],
      ['blob', 'mysql'],
      ['varbinary(64)', 'mysql'],
      ['binary(16)', 'mysql'],
    ] as const) {
      expect(parseCellInput(bytesJson, type, false, engine)).toEqual(bytesTag);
      expect(parseCellInput(bytesJson, type, false, engine, null)).toEqual(bytesTag);
    }

    // Editing an existing BytesTag value keeps binary interpretation even on typed columns.
    expect(parseCellInput(bytesJson, 'TEXT', false, 'sqlite', origBytes)).toEqual(bytesTag);
    expect(parseCellInput(bytesJson, 'BLOB', false, 'sqlite', origBytes)).toEqual(bytesTag);
    expect(parseCellInput('{"$type":"bytes","base64":"AQID","extra":1}', 'BLOB', false, 'sqlite', origBytes)).toBe(
      '{"$type":"bytes","base64":"AQID","extra":1}',
    );
  });

  it('offers Filter by This Value and Filter Out for Long and other BSON scalar tagged cells', () => {
    const cols = [{ name: 'v', type: 'ANY', nullable: true, primaryKey: false }];
    const labelsFor = (cellValue: unknown) =>
      rowCellMenu({
        row: { v: cellValue },
        columns: cols,
        hasCell: true,
        cellValue,
        canMutate: false,
        mutating: false,
        onEdit: () => {},
        onDelete: () => {},
        onFilter: () => {},
      })
        .filter(isItem)
        .map((e) => e.label);

    for (const scalar of [
      { $type: 'long', value: '9007199254740993' },
      { $type: 'date', value: '2026-06-01T12:00:00.000Z' },
      { $type: 'decimal128', value: '19.99' },
    ]) {
      expect(labelsFor(scalar)).toContain(t('databases.rows.filterBy'));
      expect(labelsFor(scalar)).toContain(t('databases.rows.filterOut'));
    }
    for (const nonScalar of [{ $type: 'bytes', base64: 'AQID' }, { a: 1 }]) {
      expect(labelsFor(nonScalar)).not.toContain(t('databases.rows.filterBy'));
      expect(labelsFor(nonScalar)).not.toContain(t('databases.rows.filterOut'));
    }
  });
});

describe('DatabasePane UI', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    setPluginEnabled(DATABASES_PLUGIN, true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    useStore.setState({ toasts: [] });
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
            connections: [analytics],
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
    // A connection's tools are named with it.
    for (const k of ['databases.testNamed', 'databases.editNamed', 'databases.deleteNamed'] as const) {
      expect(host.querySelector(`button[aria-label="${t(k, { name: 'Analytics PG' })}"]`)).not.toBeNull();
    }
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
    // The row's dialog is a portal to the body, over the whole window.
    const nameInput = document.querySelector<HTMLInputElement>('#db-field-name')!;
    await fillInput(nameInput, 'Alice Local');
    const editorForm = document.querySelector<HTMLFormElement>('.db-row-editor')!;
    await act(async () => {
      editorForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    // The conflict shows in the dialog, which stays open: the kit's one-line
    // notice (an alert) with Reload, and the row as it is now under it.
    const conflict = document.querySelector('.db-row-dialog .db-conflict')!;
    const notice = conflict.querySelector('.ui-notice[data-notice="conflict"]')!;
    expect(notice.getAttribute('role')).toBe('alert');
    expect(notice.textContent).toContain(t('databases.conflict.modified'));
    expect(notice.querySelector('button[data-action="reload"]')?.textContent).toBe(t('databases.conflict.reload'));
    expect(notice.querySelector(`button[aria-label="${t('databases.conflict.dismiss')}"]`)).not.toBeNull();
    expect(conflict.querySelector('.db-conflict-values')?.textContent).toContain('Alice Remote');
    // Dismissed, it goes; the dialog and the edit stay.
    await act(async () => notice.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.conflict.dismiss')}"]`)!.click());
    expect(document.querySelector('.db-row-dialog .db-conflict')).toBeNull();
    expect(document.querySelector<HTMLInputElement>('#db-field-name')?.value).toBe('Alice Local');

    // Selecting connection updates layout with connId only.
    const connBtn = host.querySelector<HTMLElement>('.db-conn-row')!;
    await act(async () => connBtn.click());
    expect(mutateSpy).toHaveBeenCalled();
  });

  it('opens SQLite files read-only by default and requires explicit toggle to enable editing', async () => {
    let fileId: string | undefined = 'first';
    const calls = stubSqlite({
      path: 'app.sqlite3',
      fileId: () => fileId,
      table: 'items',
      columns: identityColumns,
      rows: [{ id: 1, title: 'One' }],
    });
    async function enableEditing(machine: string, path: string) {
      await act(async () =>
        root.render(
          createElement(DatabasePane, {
            m: machine,
            pane: 'view:sq1',
            view: {
              id: 'sq1',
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
      expect(host.textContent).toContain(path);
      expect(host.textContent).toContain(t('databases.sqlite.readOnly'));
      const edit = () => host.querySelector(`button[aria-label="${t('databases.rows.edit')}"]`);
      expect(edit()).toBeNull();
      const toggleBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
        b.textContent?.includes(t('databases.sqlite.enableEdit')),
      )!;
      await act(async () => toggleBtn.click());
      await flush();
      expect(host.textContent).toContain(t('databases.sqlite.editable'));
      expect(edit()).not.toBeNull();
    }
    // A path-only preference from an earlier version has no machine owner.
    writePersistent(
      'databases.grid',
      {
        source: '/data/app.sqlite3',
        obj: { name: 'items' },
        page: 7,
        filters: [],
        sort: [],
      },
      { backing: 'session', scope: 'view:sq1' },
    );
    const lastRead = () => new URL(calls.filter((c) => c.url.includes('/sqlite/rows?')).at(-1)!.url, 'http://hub').searchParams;
    await enableEditing('m1', '/data/app.sqlite3');
    expect(lastRead().get('page')).toBe('1');

    // Insert a row and confirm allowWrite: true is sent.
    const addBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes(t('databases.rows.add')))!;
    await act(async () => addBtn.click());
    const idInput = document.querySelector<HTMLInputElement>('#db-field-id')!;
    const titleInput = document.querySelector<HTMLInputElement>('#db-field-title')!;
    await act(async () => {
      dispatchInput(idInput, '2');
      dispatchInput(titleInput, 'Two');
    });
    const form = document.querySelector<HTMLFormElement>('.db-row-editor')!;
    await act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const postCall = calls.find((c) => c.method === 'POST' && c.url.includes('/sqlite/rows'));
    expect(postCall).toBeDefined();
    expect(postCall?.body).toMatchObject({ path: '/data/app.sqlite3', fileId, table: 'items', allowWrite: true });

    // The query and path stay the same across a replacement.
    fileId = 'second';
    const refresh = () => host.querySelector<HTMLButtonElement>('[data-action="databases.refresh"]')!.click();
    await act(async () => refresh());
    await flush();
    await enableEditing('m1', '/data/app.sqlite3');

    // The same pane can later show another file, or the same path on another machine.
    await enableEditing('m1', '/data/other.sqlite3');
    await act(async () => host.querySelector<HTMLButtonElement>('.db-th-btn')!.click());
    await flush();
    await act(async () => root.render(null));
    await enableEditing('m1', '/data/other.sqlite3');
    expect(lastRead().get('sort')).toContain('"dir":"asc"');
    await enableEditing('m2', '/data/other.sqlite3');
    expect(lastRead().has('sort')).toBe(false);
    fileId = undefined;
    await act(async () => refresh());
    await flush();
    expect(host.textContent).toContain(t('databases.sqlite.readOnly'));
    expect(host.querySelector('[data-action="databases.editing"]')?.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('database viewer model', () => {
  const obj = (name: string, schema?: string): DbObject => ({ name, kind: 'table', ...(schema ? { schema } : {}) });

  it('groups tables under their schema only when the database has several, filtering by name or schema', () => {
    const one = [obj('users', 'public'), obj('orders', 'public')];
    expect(groupObjects(one, '')).toEqual([{ objects: one }]);
    expect(groupObjects([obj('a'), obj('b')], 'B')).toEqual([{ objects: [obj('b')] }]);
    const many = [obj('users', 'public'), obj('events', 'analytics'), obj('orders', 'public')];
    expect(groupObjects(many, '')).toEqual([
      { schema: 'public', objects: [obj('users', 'public'), obj('orders', 'public')] },
      { schema: 'analytics', objects: [obj('events', 'analytics')] },
    ]);
    expect(groupObjects(many, 'analy')).toEqual([{ schema: 'analytics', objects: [obj('events', 'analytics')] }]);
    expect(groupObjects(many, 'nothing')).toEqual([]);
  });

  it('marks where the filter is in a name', () => {
    expect(matchRanges('order_items', 'ITEM')).toEqual([[6, 10]]);
    expect(matchRanges('orders', ' ')).toBeUndefined();
    expect(matchRanges('orders', 'x')).toBeUndefined();
  });

  it('right-aligns the columns that hold numbers', () => {
    const numeric = [
      'integer',
      'bigint',
      'INT(11)',
      'int4',
      'smallserial',
      'numeric(12,2)',
      'double precision',
      'REAL',
      'float8',
      'money',
      'number',
    ];
    for (const type of numeric) expect(isNumericType(type), type).toBe(true);
    const other = ['interval', 'point', 'text', 'character varying(255)', 'number | string', 'timestamp with time zone', 'jsonb'];
    for (const type of other) expect(isNumericType(type), type).toBe(false);
  });

  it('marks NULL, binary values and documents', () => {
    expect(cellKind(null)).toBe('null');
    expect(cellKind(undefined)).toBe('null');
    expect(cellKind(0)).toBe('value');
    expect(cellKind('')).toBe('value');
    expect(cellKind({ $oid: '507f1f77bcf86cd799439011' })).toBe('value');
    expect(cellKind({ $type: 'bytes', base64: 'aGk=' })).toBe('bytes');
    expect(cellKind({ a: 1 })).toBe('object');
    expect(cellKind([1, 2])).toBe('object');
  });

  it('counts the rows a page shows and the pages', () => {
    const rows = (n: number) => Array.from({ length: n }, () => ({}));
    expect(rowRange({ page: 3, pageSize: 50, rows: rows(50), total: 1240 })).toEqual({ from: 101, to: 150, total: 1240 });
    expect(rowRange({ page: 25, pageSize: 50, rows: rows(40), total: 1240 })).toEqual({ from: 1201, to: 1240, total: 1240 });
    expect(rowRange({ page: 2, pageSize: 25, rows: rows(25), total: null })).toEqual({ from: 26, to: 50, total: null });
    expect(rowRange({ page: 1, pageSize: 50, rows: [], total: 0 })).toEqual({ from: 0, to: 0, total: 0 });
    expect(pageCount({ page: 1, pageSize: 50, total: 1240 })).toBe(25);
    expect(pageCount({ page: 1, pageSize: 50, total: 0 })).toBe(1);
    expect(pageCount({ page: 4, pageSize: 50, total: null })).toBe(4);
  });

  it('sends a new connection’s password once and keeps or clears an edited one', () => {
    const form = { ...emptyForm(), name: ' Analytics ', host: ' db ', port: 'x', password: 's3cret', authSource: ' admin ' };
    expect(createBody(form)).toEqual({
      name: 'Analytics',
      engine: 'postgres',
      host: 'db',
      port: 5432,
      database: '',
      username: '',
      ssl: false,
      readOnly: false,
      authSource: 'admin',
      password: 's3cret',
    });
    const saved = formFromSummary({
      id: 'db_1',
      name: 'A',
      engine: 'mysql',
      host: 'h',
      port: 3307,
      database: 'd',
      username: 'u',
      ssl: true,
      hasPassword: true,
      readOnly: true,
      createdAt: '',
      updatedAt: '',
    });
    expect(updateBody(saved)).not.toHaveProperty('password');
    expect(updateBody(saved)).toMatchObject({ engine: 'mysql', port: 3307, ssl: true, readOnly: true });
    expect(updateBody({ ...saved, password: 'new' })).toMatchObject({ password: 'new' });
    expect(updateBody({ ...saved, clearPassword: true })).toMatchObject({ password: null });
  });

  it('copies rows as tab-separated values, JSON and INSERT statements of the engine', () => {
    const cols = [
      { name: 'id', type: 'integer', nullable: false, primaryKey: true },
      { name: 'note', type: 'text', nullable: true, primaryKey: false },
      { name: 'raw', type: 'bytea', nullable: true, primaryKey: false },
    ];
    const rows = [
      { id: 1, note: 'it\'s\ta "tab"', raw: { $type: 'bytes', base64: 'AQI=' } },
      { id: 2, note: null, raw: null },
    ];
    expect(formatRowsTsv(rows, cols)).toBe('id\tnote\traw\n1\t"it\'s\ta ""tab"""\tAQI=\n2\t\t');
    expect(JSON.parse(formatRowsJson(rows, cols))).toEqual(rows);
    expect(formatRowsInsert(rows, cols, { table: 'notes', schema: 'public', engine: 'postgres' })).toBe(
      `INSERT INTO "public"."notes" ("id", "note", "raw") VALUES (1, 'it''s\ta "tab"', '\\x0102');\n` +
        `INSERT INTO "public"."notes" ("id", "note", "raw") VALUES (2, NULL, NULL);`,
    );
    expect(formatRowsInsert([{ id: 1, note: 'a\\b', raw: null }], cols, { table: 'notes', engine: 'mysql' })).toBe(
      "INSERT INTO `notes` (`id`, `note`, `raw`) VALUES (1, 'a\\\\b', NULL);",
    );
    // A SQLite table's synthetic rowid is no column an INSERT names.
    const rowid = [
      { name: '__rowid__', type: 'integer', nullable: false, primaryKey: true },
      { name: 'v', type: 'boolean', nullable: true, primaryKey: false },
    ];
    expect(formatRowsInsert([{ __rowid__: 7, v: true }], rowid, { table: 't', engine: 'sqlite' })).toBe(
      'INSERT INTO "t" ("v") VALUES (1);',
    );
    // Tagged SQLite Long values export as unquoted 64-bit integers; text digits stay quoted;
    // non-canonical or out-of-range long tags fall back to escaped string literals.
    const untypedCols = [
      { name: 'k', type: 'ANY', nullable: false, primaryKey: true },
      { name: 'n', type: 'TEXT', nullable: false, primaryKey: false },
    ];
    expect(
      formatRowsInsert(
        [
          { k: { $type: 'long', value: '9007199254740993' }, n: 'as-int' },
          { k: '9007199254740993', n: 'as-text' },
          { k: { $type: 'long', value: '-9223372036854775808' }, n: 'min-i64' },
          { k: { $type: 'long', value: '9223372036854775808' }, n: 'overflow' },
          { k: { $type: 'long', value: '007' }, n: 'non-canonical' },
        ],
        untypedCols,
        { table: 't', engine: 'sqlite' },
      ),
    ).toBe(
      [
        `INSERT INTO "t" ("k", "n") VALUES (9007199254740993, 'as-int');`,
        `INSERT INTO "t" ("k", "n") VALUES ('9007199254740993', 'as-text');`,
        `INSERT INTO "t" ("k", "n") VALUES (-9223372036854775808, 'min-i64');`,
        `INSERT INTO "t" ("k", "n") VALUES ('{"$type":"long","value":"9223372036854775808"}', 'overflow');`,
        `INSERT INTO "t" ("k", "n") VALUES ('{"$type":"long","value":"007"}', 'non-canonical');`,
      ].join('\n'),
    );
    expect(formatRowsInsert(rows, cols, { table: 'c', engine: 'mongodb' })).toBeUndefined();
  });
});

describe('DatabasePane navigation and editing', () => {
  let host: HTMLDivElement;
  let root: Root;
  const columns = [
    { name: 'id', type: 'integer', nullable: false, primaryKey: true },
    { name: 'name', type: 'text', nullable: true, primaryKey: false },
  ];

  type Failure = { status: number; body: Record<string, unknown> };
  const forbidden: Failure = { status: 403, body: { error: 'forbidden', message: 'permission denied for table users' } };

  /** A PostgreSQL connection with two tables, whose rows are users' unless
   * they fail (failRows), as the saved connections may (failConnections). */
  function stubHub(
    opts: {
      patch?: Promise<Response>;
      failRows?: Failure;
      failConnections?: Failure;
      rows?: Record<string, unknown>[];
    } = {},
  ) {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push({ method, url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
        const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
        if (url === '/api/p/databases/connections') {
          if (opts.failConnections) return json(opts.failConnections.body, opts.failConnections.status);
          return json({ connections: [], sessions: [], maxSessions: 16 });
        }
        if (url.endsWith('/schema'))
          return json({
            engine: 'postgres',
            database: 'app',
            readOnly: false,
            objects: [
              { schema: 'public', name: 'users', kind: 'table', columns },
              { schema: 'public', name: 'orders', kind: 'table', columns },
            ],
          });
        if (url.includes('/rows?')) {
          if (opts.failRows) return json(opts.failRows.body, opts.failRows.status);
          const rows = opts.rows ?? [{ id: 1, name: 'Alice' }];
          return json({ columns, rows, page: 1, pageSize: 50, total: 1, hasMore: false, primaryKeys: ['id'], readOnly: false });
        }
        if (method === 'PATCH' && opts.patch) return opts.patch;
        if (url.endsWith('/rows/delete-many'))
          return json({ deleted: (JSON.parse(String(init?.body)) as { rows: unknown[] }).rows.length });
        return json({ ok: true, updated: 1, deleted: 1 });
      }),
    );
    return calls;
  }

  async function render(connId = 'db_0123456789abcdef') {
    await act(async () => {
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:db1',
          view: { id: 'db1', plugin: 'databases', kind: 'explorer', ...(connId ? { connId } : {}) },
          focused: true,
        }),
      );
    });
    await flush();
  }

  const tablesRead = (calls: Array<{ url: string }>) =>
    calls.filter((c) => c.url.includes('/rows?')).map((c) => new URL(c.url, 'http://hub').searchParams.get('table'));

  beforeEach(() => {
    setPluginEnabled(DATABASES_PLUGIN, true);
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    useStore.setState({ toasts: [] });
    vi.spyOn(terms, 'mutate').mockImplementation(() => true);
    // What a pane kept of its table in its window (sessionStorage).
    sessionStorage.clear();
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    savePref('databases.sidebar', true);
    writePersistent('databases.pageSize', undefined);
    useDialog.setState({ current: undefined });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('puts the table and its actions in the pane’s header: the sidebar, Add Row, Refresh, Disconnect', async () => {
    stubHub();
    await render();
    // Under no header (as here) they are the pane's own line.
    const bar = host.querySelector<HTMLElement>('[data-pane-bar]')!;
    expect(bar.querySelector('.db-title')?.textContent).toBe('public.users');
    expect(
      [...bar.querySelectorAll<HTMLElement>('[data-action]')]
        .filter((b) => b.closest('.ui-action-measure') === null)
        .map((b) => b.dataset.action),
    ).toEqual(['databases.sidebar', 'databases.addRow', 'databases.refresh', 'databases.disconnect']);
    expect(host.querySelector('.db-toolbar')).toBeNull();
  });

  it('keeps its filters on one line, the ones that do not fit behind “+N conditions”, whose menu removes them', async () => {
    // What fits: all when they do, else as many as leave room for "+N".
    expect(chipsShown([50, 50, 50], 200, 40, 4)).toBe(3);
    expect(chipsShown([50, 50, 50], 150, 40, 4)).toBe(1);
    expect(chipsShown([200], 100, 40, 4)).toBe(0);

    const filters = ['a', 'b', 'c', 'd'].map((v) => ({ column: 'name', op: 'eq' as const, value: v }));
    const removed: number[] = [];
    let cleared = 0;
    // Each chip 60 px wide, "+N" 40, in a place 150 px wide: one chip, then "+3".
    const rect = (w: number) => ({ width: w, height: 20, top: 0, left: 0, right: w, bottom: 20, x: 0, y: 0, toJSON: () => ({}) });
    const original = HTMLElement.prototype.getBoundingClientRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains('db-chips')) return rect(150) as DOMRect;
      if (this.dataset.chip !== undefined) return rect(60) as DOMRect;
      if (this.dataset.chipMore !== undefined) return rect(40) as DOMRect;
      return original.call(this);
    });
    await act(async () =>
      root.render(
        createElement(FilterBar, {
          columns,
          engine: 'postgres',
          filters,
          onAdd: () => {},
          onInvalid: (e: unknown) => {
            throw e;
          },
          onRemove: (i: number) => removed.push(i),
          onClear: () => cleared++,
        }),
      ),
    );
    const chips = () => [...host.querySelectorAll('.db-chips > [role="listitem"]')].map((c) => c.textContent);
    expect(chips()).toEqual([expect.stringContaining('a')]);
    const more = host.querySelector<HTMLButtonElement>('[data-filters-more]')!;
    expect(more.textContent).toBe(t('databases.filter.more', { n: 3 }));
    await act(async () => more.click());
    const entries = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(entries.map((e) => e.label)).toEqual([
      t('databases.filter.removeNamed', { filter: 'name = b' }),
      t('databases.filter.removeNamed', { filter: 'name = c' }),
      t('databases.filter.removeNamed', { filter: 'name = d' }),
      t('databases.filter.clear'),
    ]);
    await act(async () => entries[1].run!());
    await act(async () => entries[3].run!());
    expect(removed).toEqual([2]);
    expect(cleared).toBe(1);
    useMenu.setState({ menu: undefined });
  });

  it('says which fields of a new connection must be filled when it is saved without them, and saves nothing', async () => {
    const calls = stubHub();
    await render('');
    await act(async () => host.querySelector<HTMLButtonElement>('.empty-note button')!.click());
    const form = document.querySelector<HTMLFormElement>('.db-conn-form')!;
    // The port is the kit's number field, the engine's own to start with.
    expect(form.querySelector<HTMLInputElement>(`input[aria-label="${t('databases.field.port')}"]`)?.value).toBe('5432');
    // The host is filled for a start; emptied and left, it says so at once.
    const host_ = [...form.querySelectorAll<HTMLInputElement>('input[aria-required="true"]')][1]!;
    await act(async () => {
      dispatchInput(host_, '');
      host_.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    });
    expect([...form.querySelectorAll('.db-field-error')].map((e) => e.textContent)).toEqual([t('ui.valid.required')]);
    // Saved with the name empty too: both say so, the first takes the keyboard, nothing is sent.
    await act(async () => void form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));
    expect([...form.querySelectorAll('.db-field-error')].map((e) => e.textContent)).toEqual([
      t('ui.valid.required'),
      t('ui.valid.required'),
    ]);
    expect(form.querySelector('input[aria-invalid="true"]')).toBe(document.activeElement);
    expect(calls.filter((c) => c.method === 'POST')).toEqual([]);
    // The switches are a column, each the kit's.
    expect([...form.querySelectorAll('.db-switches [role="switch"]')].length).toBe(2);
  });

  it('shows a value cut by its column whole in its hint, and none for one that fits', async () => {
    stubHub({ rows: [{ id: 1, name: 'A rather long name that does not fit its column' }] });
    await render();
    vi.useFakeTimers();
    try {
      const cells = host.querySelectorAll<HTMLElement>('.db-grid tbody .db-cell');
      // The name's cell is cut, the id's fits.
      Object.defineProperty(cells[1], 'scrollWidth', { value: 400 });
      Object.defineProperty(cells[1], 'clientWidth', { value: 100 });
      const over = (el: Element) =>
        act(() => void el.dispatchEvent(new PointerEvent('pointerover', { bubbles: true, pointerType: 'mouse', pointerId: 1 })));
      over(cells[0]);
      act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.delay));
      expect(document.querySelector('[role=tooltip]')).toBeNull();
      over(cells[1]);
      act(() => void vi.advanceTimersByTime(TOOLTIP_TIMING.delay));
      expect(document.querySelector('[role=tooltip]')?.textContent).toBe('A rather long name that does not fit its column');
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides the sidebar and remembers it', async () => {
    stubHub();
    await render();
    const side = host.querySelector<HTMLElement>('.db-side')!;
    expect(side.hidden).toBe(false);
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.sidebar.hide')}"]`)!.click());
    expect(side.hidden).toBe(true);
    expect(loadPref('databases.sidebar', true)).toBe(false);
    expect(host.querySelector(`button[aria-label="${t('databases.sidebar.show')}"]`)).not.toBeNull();
  });

  it('opens the next table from the keyboard, ignoring invalid saved expansions', async () => {
    writePersistent('databases.nav.expanded', { 'public.users': 'false' }, { backing: 'session', scope: 'db_0123456789abcdef' });
    const calls = stubHub();
    await render();
    expect(tablesRead(calls)).toEqual(['users']);
    const tree = host.querySelector<HTMLElement>(`[role="tree"][aria-label="${t('databases.tables')}"]`)!;
    const key = (k: string) => act(async () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true })));
    await act(async () => tree.focus());
    await key('ArrowDown');
    expect(tree.querySelector('.tree-row.cursor')?.getAttribute('data-id')).toBe('public.orders');
    await key('Enter');
    await flush();
    expect(tablesRead(calls)).toEqual(['users', 'orders']);
    expect(host.querySelector('.db-title')?.textContent).toBe('public.orders');
  });

  it('shows the table, page, filters and sort it showed when the pane comes back', async () => {
    const calls = stubHub();
    await render();
    const tree = host.querySelector<HTMLElement>(`[role="tree"][aria-label="${t('databases.tables')}"]`)!;
    await act(async () => tree.focus());
    await act(async () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true })));
    await act(async () => void tree.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })));
    await flush();
    const cell = host.querySelectorAll<HTMLElement>('.db-grid tbody td.db-td')[1]!;
    await act(async () => cell.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })));
    await act(async () =>
      (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === t('databases.rows.filterBy'))!.run!(),
    );
    await flush();
    await act(async () => host.querySelector<HTMLButtonElement>('.db-th-btn')!.click());
    await flush();
    act(() => root.unmount());
    root = createRoot(host);
    calls.length = 0;
    // A failed schema read must neither issue the old query nor clear it.
    vi.spyOn(databasesApi, 'schema').mockRejectedValueOnce(new DatabaseError('forbidden', '', 403));
    await render();
    expect(tablesRead(calls)).toEqual([]);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="databases.refresh"]')!.click());
    await flush();
    const read = calls.filter((c) => c.url.includes('/rows?')).map((c) => new URL(c.url, 'http://hub').searchParams);
    expect(read).toHaveLength(1);
    expect(read[0]?.get('table')).toBe('orders');
    expect(read[0]?.get('sort')).toContain('"dir":"asc"');
    expect(decodeURIComponent(read[0]!.toString())).toContain('"op":"eq","value":"Alice"');
    useMenu.setState({ menu: undefined });
  });

  it.each([
    { obj: { schema: 'public', name: 'removed' } },
    { page: 0 },
    { sort: [{ column: 'id', dir: 'bad' }] },
    { filters: [null] },
    { filters: [{ column: 'missing', op: 'is_null' }] },
  ])('rejects a stale or malformed saved query %j before fetching rows', async (invalid) => {
    const calls = stubHub();
    writePersistent('databases.pageSize', 0);
    writePersistent(
      'databases.grid',
      {
        source: 'db_0123456789abcdef',
        obj: { schema: 'public', name: 'orders' },
        page: 3,
        filters: [{ column: 'id', op: 'gt', value: 1 }],
        sort: [{ column: 'name', dir: 'asc' }],
        ...invalid,
      },
      { backing: 'session', scope: 'view:db1' },
    );
    await render();
    const reads = calls.filter((c) => c.url.includes('/rows?'));
    expect(reads.map((c) => Object.fromEntries(new URL(c.url, 'http://hub').searchParams))).toEqual([
      { table: 'users', schema: 'public', page: '1', pageSize: '50' },
    ]);
  });

  it('says why the rows could not be read instead of showing an empty table', async () => {
    stubHub({ failRows: forbidden });
    await render();
    const grid = host.querySelector('.db-grid-wrap')!;
    expect(grid.textContent).toContain(t('databases.error.forbidden'));
    // The hub's message is the log's.
    expect(grid.textContent).not.toContain('permission denied');
    expect(grid.textContent).not.toContain(t('databases.rows.none'));
    expect(grid.querySelector('[role="alert"] button')?.textContent).toBe(t('ui.retry'));
  });

  it('says a failure of the query by its code', async () => {
    const detail = 'no such column: nickname';
    stubHub({ failRows: { status: 400, body: { error: 'query_failed', message: `query_failed: ${detail}`, detail } } });
    await render();
    const text = host.querySelector('.db-grid-wrap')!.textContent;
    expect(text).toContain(t('databases.error.query_failed'));
    expect(text).not.toContain('query_failed:');
  });

  it('says why the saved connections could not be read, and reads them again', async () => {
    const calls = stubHub({
      failConnections: { status: 500, body: { error: 'corrupt', message: 'malformed connection file' } },
    });
    await render('');
    const main = host.querySelector('.db-main')!;
    expect(main.textContent).toContain(t('databases.error.corrupt'));
    expect(main.textContent).not.toContain('malformed');
    expect(host.querySelector('.db-side-error')?.textContent).toBe(t('databases.error.corrupt'));
    const reads = () => calls.filter((c) => c.url === '/api/p/databases/connections').length;
    const before = reads();
    await act(async () => main.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    await flush();
    expect(reads()).toBe(before + 1);
  });

  it('aligns numbers and sets a value to NULL in the row dialog', async () => {
    const calls = stubHub();
    await render();
    expect(host.querySelector('.db-grid tbody td.db-td')!.className).toContain('num');
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    // NULL is the kit's switch, named with its column.
    const toggle = document.querySelector<HTMLButtonElement>(
      `.db-row-dialog [role="switch"][aria-label="${t('databases.rows.setNullNamed', { column: 'name' })}"]`,
    )!;
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    await act(async () => toggle.click());
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(document.querySelector<HTMLInputElement>('#db-field-name')!.disabled).toBe(true);
    await act(async () => {
      document.querySelector('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    expect(calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({ table: 'users', key: { id: 1 }, changes: { name: null } });
    expect(document.querySelector('.db-row-dialog')).toBeNull();
  });

  it('asks before Escape or Close drops what was typed in the row dialog; its Cancel button does not', async () => {
    stubHub();
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    const dialog = () => document.querySelector<HTMLElement>('.db-row-dialog');
    const escape = () =>
      act(async () => dialog()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })));
    // Nothing typed: Escape closes it.
    await escape();
    expect(dialog()).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    const input = document.querySelector<HTMLInputElement>('#db-field-name')!;
    await fillInput(input, 'Bob');
    await escape();
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({ kind: 'confirm', title: t('databases.discardTitle') });
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(false);
    });
    expect(dialog()).not.toBeNull();
    // Cancel, said on purpose, closes it.
    await act(async () =>
      [...dialog()!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === t('databases.cancel'))!.click(),
    );
    expect(dialog()).toBeNull();
  });

  it.each([200, 409])('keeps a new editor independent of a late save (%s)', async (status) => {
    let release!: (r: Response) => void;
    const patch = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const calls = stubHub({ patch });
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await act(async () => document.querySelector<HTMLButtonElement>('.db-row-dialog [role="switch"]')!.click());
    await act(async () => {
      document.querySelector('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    await act(async () => document.querySelector<HTMLButtonElement>('.db-row-editor .dialog-actions button[type="button"]')!.click());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-action="databases.addRow"]')!.click());
    const input = document.querySelector<HTMLInputElement>('#db-field-name')!;
    expect(input).not.toBeNull();
    await act(async () => {
      release(
        new Response(JSON.stringify(status === 200 ? { updated: 1 } : { error: 'conflict', current: { id: 1, name: 'new' } }), { status }),
      );
    });
    await flush();
    expect(document.querySelector('#db-field-name')).toBe(input);
    expect(document.querySelector('.db-row-dialog .db-conflict')).toBeNull();
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
  });

  it.each(['unmount', 'connection', 'page'])('rejects a pending row deletion after %s, even on return', async (change) => {
    const calls = stubHub();
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.delete')}"]`)!.click());
    const ask = useDialog.getState().current;
    expect(ask?.kind).toBe('confirm');
    if (change === 'unmount') {
      await act(async () => root.render(null));
      await render();
    } else if (change === 'connection') {
      await render('db_0123456789abcdee');
      await render();
    } else {
      await act(async () => host.querySelector<HTMLButtonElement>('[data-action="databases.refresh"]')!.click());
      await flush();
      expect(tablesRead(calls).length).toBeGreaterThan(1);
    }
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await flush();
    expect(calls.filter((c) => c.url.endsWith('/rows/delete'))).toHaveLength(0);
  });

  it('asks with the app’s dialog before deleting a row', async () => {
    const calls = stubHub();
    await render();
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.delete')}"]`)!.click());
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({
      kind: 'confirm',
      title: t('databases.rows.delete'),
      danger: true,
      // Which row: by its key's values.
      message: t('databases.rows.deleteConfirmKey', { key: 'id = 1', table: 'public.users' }),
    });
    expect(calls.some((c) => c.url.endsWith('/rows/delete'))).toBe(false);
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(true);
    });
    await flush();
    const del = calls.find((c) => c.url.endsWith('/rows/delete'));
    expect(del?.body).toMatchObject({ table: 'users', key: { id: 1 }, original: { id: 1, name: 'Alice' } });
  });

  describe('rows selected together', () => {
    const three = [
      { id: 1, name: 'Alice' },
      { id: 2, name: 'Bob' },
      { id: 3, name: 'Carol' },
    ];
    const mod = isMac ? { metaKey: true } : { ctrlKey: true };
    const gutter = (i: number) => host.querySelectorAll<HTMLElement>('.db-grid tbody td.db-gutter')[i]!;
    const click = (el: HTMLElement, init: MouseEventInit = {}) =>
      act(async () => void el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init })));
    const picked = () => [...host.querySelectorAll('.db-grid tbody tr')].map((tr) => tr.getAttribute('aria-selected') === 'true');
    const items = () => (useMenu.getState().menu?.entries ?? []).filter(isItem);

    it('selects by the rows’ numbers: alone, a range with Shift, one more with ⌘/Ctrl; a cell’s plain click ends it', async () => {
      stubHub({ rows: three });
      await render();
      await click(gutter(0));
      expect(picked()).toEqual([true, false, false]);
      // One row alone shows no bar: its own buttons act on it.
      expect(host.querySelector('.db-selection')).toBeNull();
      await click(gutter(2), { shiftKey: true });
      expect(picked()).toEqual([true, true, true]);
      expect(host.querySelector('.db-selection')?.textContent).toContain(t('ui.selection.count', { n: 3 }));
      await click(gutter(1), mod);
      expect(picked()).toEqual([true, false, true]);
      // A cell's click with ⌘/Ctrl selects too; without, it ends the selection.
      await click(host.querySelectorAll<HTMLElement>('.db-grid tbody tr')[1]!.querySelector<HTMLElement>('td.db-td')!, mod);
      expect(picked()).toEqual([true, true, true]);
      await click(host.querySelector<HTMLElement>('.db-grid tbody td.db-td')!);
      expect(picked()).toEqual([false, false, false]);
    });

    it('keeps the row at the keyboard in view below the header that stays at the top', async () => {
      stubHub({ rows: three });
      await render();
      const wrap = host.querySelector<HTMLElement>('.db-grid-wrap')!;
      const rect = (top: number, height: number) =>
        ({ top, left: 0, right: 400, bottom: top + height, width: 400, height, x: 0, y: top, toJSON() {} }) as DOMRect;
      // A 70 px view: a 30 px header, rows 20 px high below it.
      Object.defineProperty(wrap, 'clientHeight', { value: 70 });
      wrap.getBoundingClientRect = () => rect(0, 70);
      host.querySelector<HTMLElement>('.db-grid thead')!.getBoundingClientRect = () => rect(0, 30);
      host.querySelectorAll<HTMLElement>('.db-grid tbody tr').forEach((tr, i) => {
        tr.getBoundingClientRect = () => rect(30 + i * 20 - wrap.scrollTop, 20);
      });
      const key = (k: string) =>
        act(async () => void wrap.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true })));
      await click(gutter(0));
      await key('ArrowDown');
      expect(wrap.scrollTop).toBe(0);
      await key('ArrowDown');
      expect(wrap.scrollTop).toBe(20);
      await key('ArrowUp');
      expect(wrap.scrollTop).toBe(20);
      // The first row is under the header at 20: not shown.
      await key('ArrowUp');
      expect(wrap.scrollTop).toBe(0);
    });

    it('takes every row of the page with ⌘/Ctrl+A and drops them with Escape', async () => {
      stubHub({ rows: three });
      await render();
      const wrap = host.querySelector<HTMLElement>('.db-grid-wrap')!;
      const key = (k: string, init: KeyboardEventInit = {}) =>
        act(async () => void wrap.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...init })));
      await key('a', mod);
      expect(picked()).toEqual([true, true, true]);
      await key('Escape');
      expect(picked()).toEqual([false, false, false]);
    });

    it('sweeps over the rows dragged down their numbers', async () => {
      stubHub({ rows: three });
      await render();
      vi.stubGlobal('requestAnimationFrame', () => 1);
      vi.stubGlobal('cancelAnimationFrame', () => {});
      const wrap = host.querySelector<HTMLElement>('.db-grid-wrap')!;
      Object.defineProperty(wrap, 'clientWidth', { value: 400 });
      Object.defineProperty(wrap, 'clientHeight', { value: 400 });
      wrap.getBoundingClientRect = () => ({ top: 0, left: 0, right: 400, bottom: 400, width: 400, height: 400, x: 0, y: 0, toJSON() {} });
      // Rows 20 px high below a 30 px header.
      host.querySelectorAll<HTMLElement>('.db-grid tbody tr').forEach((tr, i) => {
        const top = 30 + i * 20;
        tr.getBoundingClientRect = () => ({
          top,
          left: 0,
          right: 400,
          bottom: top + 20,
          width: 400,
          height: 20,
          x: 0,
          y: top,
          toJSON() {},
        });
      });
      const pointer = (el: EventTarget, type: string, y: number) =>
        act(
          async () => void el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: 5, clientY: y })),
        );
      await pointer(gutter(0), 'pointerdown', 35);
      await pointer(window, 'pointermove', 55);
      await pointer(window, 'pointermove', 60);
      await pointer(window, 'pointerup', 60);
      expect(picked()).toEqual([true, true, false]);
    });

    it('acts on all of them from a row’s menu, and deletes them after one question that names them', async () => {
      const writeText = vi.fn(() => Promise.resolve());
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
      useMenu.setState({ menu: undefined });
      const calls = stubHub({ rows: three });
      await render();
      await click(gutter(0));
      await click(gutter(1), { shiftKey: true });
      await act(async () =>
        host
          .querySelectorAll<HTMLElement>('.db-grid tbody td.db-td')[3]!
          .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
      );
      expect(items().map((e) => e.label)).toEqual([
        t('databases.rows.copyCell'),
        t('databases.rows.filterBy'),
        t('databases.rows.filterOut'),
        t('databases.rows.copyRowsTsv', { n: 2 }),
        t('databases.rows.copyRowsJson', { n: 2 }),
        t('databases.rows.copyRowsInsert', { n: 2 }),
        t('databases.rows.deleteN', { n: 2 }),
      ]);
      await act(async () => items().find((e) => e.label === t('databases.rows.copyRowsTsv', { n: 2 }))!.run!());
      expect(writeText).toHaveBeenLastCalledWith('id\tname\n1\tAlice\n2\tBob');
      // A right click on a row outside the selection is that row's menu.
      await act(async () =>
        gutter(2).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
      );
      expect(items().map((e) => e.label)).toContain(t('databases.rows.delete'));
      expect(picked()).toEqual([false, false, true]);

      await click(gutter(0), { shiftKey: true });
      await act(async () => host.querySelector<HTMLButtonElement>('.db-selection [data-action="databases.rows.delete"]')!.click());
      const ask = useDialog.getState().current;
      expect(ask).toMatchObject({
        kind: 'confirm',
        danger: true,
        title: t('databases.rows.deleteManyTitle', { n: 3, table: 'public.users' }),
        message: t('databases.rows.deleteManyMessage', { n: 3, table: 'public.users', keys: 'id = 1; id = 2; id = 3' }),
      });
      expect(calls.some((c) => c.url.endsWith('/rows/delete-many'))).toBe(false);
      await act(async () => {
        if (ask?.kind === 'confirm') ask.resolve(true);
      });
      await flush();
      const del = calls.filter((c) => c.url.endsWith('/rows/delete-many'));
      expect(del).toHaveLength(1);
      expect(del[0]!.body).toEqual({
        schema: 'public',
        table: 'users',
        rows: three.map((r) => ({ key: { id: r.id }, original: r })),
      });
      expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('databases.rows.deletedN', { n: 3 }));
      useMenu.setState({ menu: undefined });
    });

    it('keeps a double click on a row for its editor', async () => {
      stubHub({ rows: three });
      await render();
      await act(async () =>
        host
          .querySelectorAll('.db-grid tbody tr')[1]!
          .querySelector('td.db-td')!
          .dispatchEvent(new MouseEvent('dblclick', { bubbles: true })),
      );
      expect(document.querySelector<HTMLInputElement>('#db-field-name')?.value).toBe('Bob');
    });
  });

  it('opens a cell context menu with Copy Cell, Copy Row (JSON) and Copy Row (CSV)', async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    useMenu.setState({ menu: undefined });
    stubHub();
    await render();

    const cells = host.querySelectorAll<HTMLElement>('.db-grid tbody td.db-td');
    expect(cells.length).toBeGreaterThanOrEqual(2);
    // Right-click the "Alice" cell.
    await act(async () => {
      cells[1]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 20, clientY: 20 }));
    });
    const entries = (useMenu.getState().menu?.entries ?? []).filter(isItem);
    expect(entries.map((e) => e.label)).toEqual([
      t('databases.rows.copyCell'),
      t('databases.rows.filterBy'),
      t('databases.rows.filterOut'),
      t('databases.rows.copyRowJson'),
      t('databases.rows.copyRowCsv'),
      t('databases.rows.edit'),
      t('databases.rows.delete'),
    ]);
    const item = (label: string) => entries.find((e) => e.label === t(label as 'databases.rows.copyCell'))!;

    await act(async () => item('databases.rows.copyCell').run!());
    expect(writeText).toHaveBeenLastCalledWith('Alice');
    expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('databases.rows.copiedCell'));

    await act(async () => item('databases.rows.copyRowJson').run!());
    expect(writeText).toHaveBeenLastCalledWith(JSON.stringify({ id: 1, name: 'Alice' }, null, 2));
    expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('databases.rows.copiedRowJson'));

    await act(async () => item('databases.rows.copyRowCsv').run!());
    expect(writeText).toHaveBeenLastCalledWith('1,Alice');
    expect(useStore.getState().toasts.at(-1)?.msg).toBe(t('databases.rows.copiedRowCsv'));

    // Pure serialization helpers handle NULL, ObjectId, bytes, JSON objects, and RFC 4180 CSV escaping.
    const cols = [
      { name: 'id', type: 'integer', nullable: false, primaryKey: true },
      { name: 'note', type: 'text', nullable: true, primaryKey: false },
      { name: 'meta', type: 'jsonb', nullable: true, primaryKey: false },
      { name: 'raw', type: 'bytea', nullable: true, primaryKey: false },
      { name: 'oid', type: 'objectid', nullable: true, primaryKey: false },
    ];
    const row = {
      id: 7,
      note: 'Hello, "world"\nline2',
      meta: { ok: true },
      raw: { $type: 'bytes', base64: 'aGVsbG8=' },
      oid: { $oid: '507f1f77bcf86cd799439011' },
    };
    expect(formatCellCopy(null)).toBe(t('databases.rows.null'));
    expect(formatCellCopy(row.raw)).toBe('aGVsbG8=');
    expect(formatCellCopy(row.oid)).toBe('507f1f77bcf86cd799439011');
    expect(formatRowCsv(row, cols)).toBe('7,"Hello, ""world""\nline2","{""ok"":true}",aGVsbG8=,507f1f77bcf86cd799439011');
    expect(formatRowCsv({ id: 1, note: null, meta: undefined, raw: null, oid: null }, cols)).toBe('1,,,,');
    expect(JSON.parse(formatRowJson(row, cols))).toEqual(row);

    // Filter by This Value: the rows are read again with that filter.
    const calls = stubHub();
    await act(async () => item('databases.rows.filterBy').run!());
    await flush();
    const read = decodeURIComponent(calls.filter((c) => c.url.includes('/rows?')).at(-1)!.url);
    expect(read).toContain('"column":"name","op":"eq","value":"Alice"');
    useMenu.setState({ menu: undefined });
  });

  it('preserves 64-bit integer keys and edited values in DatabasePane without rounding 9007199254740993 to 9007199254740992', async () => {
    const id992 = '9007199254740992';
    const id993 = '9007199254740993';
    const nextBal = '9007199254740995';
    const bigCols = [
      { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
      { name: 'balance', type: 'bigint', nullable: false, primaryKey: false },
      { name: 'owner', type: 'text', nullable: false, primaryKey: false },
    ];
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        calls.push({ method, url, body });
        if (url === '/api/p/databases/connections') return Response.json({ connections: [], sessions: [], maxSessions: 16 });
        if (url.endsWith('/schema')) {
          return Response.json({
            engine: 'postgres',
            database: 'app',
            readOnly: false,
            objects: [{ schema: 'public', name: 'accounts', kind: 'table', columns: bigCols }],
          });
        }
        if (url.includes('/rows?')) {
          return Response.json({
            columns: bigCols,
            rows: [
              { id: id992, balance: id992, owner: 'Alice' },
              { id: id993, balance: id993, owner: 'Bob' },
            ],
            page: 1,
            pageSize: 50,
            total: 2,
            hasMore: false,
            primaryKeys: ['id'],
            readOnly: false,
          });
        }
        return Response.json({ updated: 1 });
      }),
    );

    await render();
    const editButtons = host.querySelectorAll<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`);
    await act(async () => editButtons[1]!.click());
    await flush();

    expect(document.querySelector<HTMLInputElement>('#db-field-id')!.value).toBe(id993);
    expect(document.querySelector<HTMLInputElement>('#db-field-balance')!.value).toBe(id993);
    await fillInput(document.querySelector<HTMLInputElement>('#db-field-balance')!, nextBal);
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.body).toEqual({
      schema: 'public',
      table: 'accounts',
      key: { id: id993 },
      original: { id: id993, balance: id993, owner: 'Bob' },
      changes: { balance: nextBal },
    });
  });

  it('surfaces a case-only 409 conflict, reloads the new casing, and submits a subsequent case-only edit', async () => {
    const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    const roleCols = [
      { name: 'id', type: 'integer', nullable: false, primaryKey: true },
      { name: 'name', type: 'text', nullable: false, primaryKey: false },
      { name: 'role', type: 'text', nullable: false, primaryKey: false },
    ];
    let patchAttempt = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        calls.push({ method, url, body });
        if (url === '/api/p/databases/connections') return Response.json({ connections: [], sessions: [], maxSessions: 16 });
        if (url.endsWith('/schema')) {
          return Response.json({
            engine: 'postgres',
            database: 'app',
            readOnly: false,
            objects: [{ schema: 'public', name: 'users', kind: 'table', columns: roleCols }],
          });
        }
        if (url.includes('/rows?')) {
          return Response.json({
            columns: roleCols,
            rows: [{ id: 1, name: patchAttempt === 0 ? 'Alice' : 'alice', role: 'user' }],
            page: 1,
            pageSize: 50,
            total: 1,
            hasMore: false,
            primaryKeys: ['id'],
            readOnly: false,
          });
        }
        if (method === 'PATCH') {
          patchAttempt++;
          if (patchAttempt === 1) {
            return new Response(
              JSON.stringify({
                error: 'conflict',
                message: 'row was modified concurrently',
                current: { id: 1, name: 'alice', role: 'user' },
              }),
              { status: 409, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return Response.json({ updated: 1 });
        }
        return Response.json({});
      }),
    );

    await render();
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();

    // Edit role while server concurrently changed `name` only in case ('Alice' -> 'alice').
    await fillInput(document.querySelector<HTMLInputElement>('#db-field-role')!, 'admin');
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    expect(document.querySelector('.db-conflict-values')?.textContent).toContain('"name": "alice"');
    await act(async () => document.querySelector<HTMLButtonElement>('[data-action="reload"]')!.click());
    await flush();
    expect(document.querySelector<HTMLInputElement>('#db-field-name')!.value).toBe('alice');

    // Now perform a case-only edit ('alice' -> 'Alice') and verify only `name` is sent with exact casing.
    await fillInput(document.querySelector<HTMLInputElement>('#db-field-name')!, 'Alice');
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();

    const patches = calls.filter((c) => c.method === 'PATCH');
    expect(patches).toHaveLength(2);
    expect(patches[1]?.body).toEqual({
      schema: 'public',
      table: 'users',
      key: { id: 1 },
      original: { id: 1, name: 'alice', role: 'user' },
      changes: { name: 'Alice' },
    });
  });

  it('displays Long cells as numeric strings in SQLite/MongoDB editors, filters, and delete confirmations, and re-tags canonical integer edits', async () => {
    const long992 = { $type: 'long', value: '9007199254740992' };
    const long993 = { $type: 'long', value: '9007199254740993' };
    const long995 = { $type: 'long', value: '9007199254740995' };
    const sqliteCols = [
      { name: 'k', type: 'ANY', nullable: false, primaryKey: true },
      { name: 'val', type: 'ANY', nullable: true, primaryKey: false },
      { name: 'note', type: 'TEXT', nullable: false, primaryKey: false },
    ];
    const sqliteCalls = stubSqlite({
      path: '/data/long.sqlite3',
      table: 'dyn',
      columns: sqliteCols,
      rows: [{ k: long993, val: long992, note: 'orig' }],
    });

    await act(async () =>
      root.render(
        createElement(DatabasePane, {
          m: 'm1',
          pane: 'view:sq-long',
          view: { id: 'sq-long', plugin: 'databases', kind: 'explorer', source: 'sqlite', path: '/data/long.sqlite3' },
          focused: true,
        }),
      ),
    );
    await flush();

    // Right-click Long cell -> Filter by This Value sends LongTag and renders numeric chip.
    useMenu.setState({ menu: undefined });
    const firstCell = host.querySelector<HTMLElement>('.db-grid tbody td.db-td')!;
    await act(async () =>
      firstCell.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 1, clientY: 1 })),
    );
    const filterItem = (useMenu.getState().menu?.entries ?? []).filter(isItem).find((e) => e.label === t('databases.rows.filterBy'));
    expect(filterItem).toBeDefined();
    await act(async () => filterItem!.run!());
    await flush();
    const filteredRead = decodeURIComponent(sqliteCalls.filter((c) => c.url.includes('/sqlite/rows?')).at(-1)!.url);
    expect(filteredRead).toContain('"column":"k","op":"eq","value":{"$type":"long","value":"9007199254740993"}');
    expect(host.querySelector('.db-chip-value')?.textContent).toBe('9007199254740993');
    useMenu.setState({ menu: undefined });

    // Enable editing, open Edit dialog -> PK and Long field display numeric strings, edit re-tags as Long.
    const enableBtn = [...host.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes(t('databases.sqlite.enableEdit')),
    )!;
    await act(async () => enableBtn.click());
    await flush();
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();
    expect(document.querySelector<HTMLInputElement>('#db-field-k')!.value).toBe('9007199254740993');
    expect(document.querySelector<HTMLInputElement>('#db-field-val')!.value).toBe('9007199254740992');

    await fillInput(document.querySelector<HTMLInputElement>('#db-field-val')!, '9007199254740995');
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    const sqPatch = sqliteCalls.find((c) => c.method === 'PATCH' && c.url.includes('/sqlite/rows'));
    expect(sqPatch?.body).toMatchObject({
      key: { k: long993 },
      changes: { val: long995 },
    });
    expect(sqPatch?.body?.changes).not.toHaveProperty('k');

    // Delete confirmation renders numeric key text instead of LongTag JSON.
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.delete')}"]`)!.click());
    const ask = useDialog.getState().current;
    expect(ask).toMatchObject({
      kind: 'confirm',
      message: t('databases.rows.deleteConfirmKey', { key: 'k = 9007199254740993', table: 'dyn' }),
    });
    await act(async () => {
      if (ask?.kind === 'confirm') ask.resolve(false);
    });

    // MongoDB Long cells also display numeric strings and re-tag canonical integer edits as Long.
    const mongoCols = [
      { name: '_id', type: 'long', nullable: false, primaryKey: true },
      { name: 'count', type: 'long', nullable: true, primaryKey: false },
    ];
    const mongoCalls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
        mongoCalls.push({ method, url, body });
        if (url === '/api/p/databases/connections') return Response.json({ connections: [], sessions: [], maxSessions: 16 });
        if (url.endsWith('/schema')) {
          return Response.json({
            engine: 'mongodb',
            database: 'app',
            readOnly: false,
            objects: [{ name: 'counters', kind: 'collection', columns: mongoCols }],
          });
        }
        if (url.includes('/rows?')) {
          return Response.json({
            columns: mongoCols,
            rows: [{ _id: long993, count: long992 }],
            page: 1,
            pageSize: 50,
            total: 1,
            hasMore: false,
            primaryKeys: ['_id'],
            readOnly: false,
          });
        }
        return Response.json({ updated: 1 });
      }),
    );
    await render('db_fedcba9876543210');
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.edit')}"]`)!.click());
    await flush();
    expect(document.querySelector<HTMLInputElement>('#db-field-_id')!.value).toBe('9007199254740993');
    expect(document.querySelector<HTMLInputElement>('#db-field-count')!.value).toBe('9007199254740992');

    await fillInput(document.querySelector<HTMLInputElement>('#db-field-count')!, '9007199254740995');
    await act(async () => {
      document.querySelector<HTMLFormElement>('.db-row-editor')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });
    await flush();
    const mongoPatch = mongoCalls.find((c) => c.method === 'PATCH');
    expect(mongoPatch?.body).toMatchObject({
      table: 'counters',
      key: { _id: long993 },
      changes: { count: long995 },
    });
  });

  it('toasts 409 CONFLICT from handleDeleteRow when DatabasePane is hidden (!paneShown) or unmounted, without duplicate toast when visible', async () => {
    const cols = [
      { name: 'id', type: 'integer', nullable: false, primaryKey: true },
      { name: 'name', type: 'text', nullable: false, primaryKey: false },
    ];
    let finishDelete!: (res: Response) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/p/databases/connections') return Response.json({ connections: [], sessions: [], maxSessions: 16 });
        if (url.endsWith('/schema')) {
          return Response.json({
            engine: 'postgres',
            database: 'app',
            readOnly: false,
            objects: [{ schema: 'public', name: 'users', kind: 'table', columns: cols }],
          });
        }
        if (url.includes('/rows?') && method === 'GET') {
          return Response.json({
            columns: cols,
            rows: [{ id: 1, name: 'Alice' }],
            page: 1,
            pageSize: 50,
            total: 1,
            hasMore: false,
            primaryKeys: ['id'],
            readOnly: false,
          });
        }
        if (method === 'POST' && (url.endsWith('/rows/delete') || url.endsWith('/rows/delete-many'))) {
          return new Promise<Response>((resolve) => {
            finishDelete = resolve;
          });
        }
        return Response.json({});
      }),
    );

    const mountPane = async (shown: boolean) => {
      await act(async () =>
        root.render(
          createElement(DatabasePane, {
            m: 'm1',
            pane: 'view:db-hide',
            view: { id: 'db-hide', plugin: 'databases', kind: 'explorer', connId: 'db_0123456789abcdef' },
            focused: shown,
            shown,
          }),
        ),
      );
      await flush();
    };

    const conflict409 = () =>
      new Response(JSON.stringify({ error: 'conflict', message: 'modified', current: { id: 1, name: 'Bob' } }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      });

    // 1. keepMounted hidden (!paneShown): 409 conflict MUST emit a global error toast.
    useStore.setState({ toasts: [] });
    await mountPane(true);
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.delete')}"]`)!.click());
    const ask1 = useDialog.getState().current;
    await act(async () => {
      if (ask1?.kind === 'confirm') ask1.resolve(true);
    });
    await mountPane(false);
    await act(async () => finishDelete(conflict409()));
    await flush();
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('databases.error.conflict'), kind: 'error' }));

    // 2. Unmounted (LRU-evicted) during delete: 409 conflict MUST emit a global error toast.
    useStore.setState({ toasts: [] });
    await mountPane(true);
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.delete')}"]`)!.click());
    const ask2 = useDialog.getState().current;
    await act(async () => {
      if (ask2?.kind === 'confirm') ask2.resolve(true);
    });
    await act(async () => root.render(null));
    await act(async () => finishDelete(conflict409()));
    await flush();
    expect(useStore.getState().toasts).toContainEqual(expect.objectContaining({ msg: t('databases.error.conflict'), kind: 'error' }));

    // 3. Visible pane: 409 shows inline ConflictNotice without a duplicate error toast.
    useStore.setState({ toasts: [] });
    await mountPane(true);
    await act(async () => host.querySelector<HTMLButtonElement>(`button[aria-label="${t('databases.rows.delete')}"]`)!.click());
    const ask3 = useDialog.getState().current;
    await act(async () => {
      if (ask3?.kind === 'confirm') ask3.resolve(true);
    });
    await act(async () => finishDelete(conflict409()));
    await flush();
    expect(host.querySelector('.db-conflict')).not.toBeNull();
    expect(useStore.getState().toasts).toEqual([]);
  });
});
