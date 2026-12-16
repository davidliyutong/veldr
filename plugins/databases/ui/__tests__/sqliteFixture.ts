import { vi } from 'vitest';
export const identityColumns = [
  { name: 'id', type: 'INTEGER', nullable: false, primaryKey: true },
  { name: 'title', type: 'TEXT', nullable: false, primaryKey: false },
];

export interface SqliteFixture {
  path: string;
  fileId?: () => string | undefined;
  table: string;
  columns: typeof identityColumns;
  rows: Record<string, unknown>[];
  cell?: () => Promise<unknown>;
}
export function stubSqlite({ path, fileId = () => 'db-1', table, columns, rows, cell }: SqliteFixture) {
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown> }> = [];
  const primaryKeys = columns.filter((c) => c.primaryKey).map((c) => c.name);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.includes('/sqlite/schema') && method === 'GET')
      return Response.json({
        engine: 'sqlite',
        fileId: fileId(),
        database: path,
        readOnly: true,
        objects: [{ name: table, kind: 'table', columns }],
      });
    if (url.includes('/sqlite/rows') && method === 'GET')
      return Response.json({
        fileId: fileId(),
        columns,
        rows,
        page: 1,
        pageSize: 50,
        total: rows.length,
        hasMore: false,
        primaryKeys,
        readOnly: true,
      });
    if (url.includes('/sqlite/cell') && method === 'POST' && cell) return Response.json(await cell());
    if (url.includes('/sqlite/rows') && method === 'PATCH') return Response.json({ updated: 1 });
    if (url.includes('/sqlite/rows') && method === 'POST')
      return Response.json({ inserted: 1, row: { id: 2, title: 'Two' } }, { status: 201 });
    return Response.json({});
  });
  return calls;
}
