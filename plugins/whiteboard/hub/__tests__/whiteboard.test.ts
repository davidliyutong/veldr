// Whiteboard feature tests: CRUD, multi-workspace bindings, 16 MiB cap (413),
// renames that leave the version and the scene alone, SQLite persistence
// across restart (direct and worker-backed) with the version check of scene
// writes, read-only newer schema handling, plugin switch, audit log, and
// origin checks. Live sessions are live.test.ts's.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { discard } from '../../../../backend/shared/lib/log.ts';
import { hubDBBeside, openShared, withShared } from '../../../../backend/shared/store/index.ts';
import {
  checkGuarded,
  localSpec,
  sshSpec,
  testHub,
  testMachines,
  testPeer,
  TEST_HOST,
  TEST_ORIGIN,
} from '../../../../backend/kernel/testing.ts';
import { whiteboardPlugin } from '../index.ts';
import { pluginPaths, forgetPluginMachine } from '../../../../backend/shared/plugins/storage.ts';
import { MemoryWhiteboardStore, WhiteboardStore, prepareBoardStorage } from '../store.ts';
import { WorkerWhiteboardStore } from '../store-worker.ts';
import {
  whiteboardDataSchema,
  WHITEBOARD_MAX_PAYLOAD_BYTES,
  WHITEBOARD_MAX_TITLE_CHARS,
  type WhiteboardRecord,
  type WhiteboardSummary,
} from '../types.ts';

const SWITCH = 'plugins.whiteboard.enabled';

function makeHub(
  o: {
    store?: MemoryWhiteboardStore | WorkerWhiteboardStore;
    enabled?: boolean;
    maxPayloadBytes?: number;
    now?: () => number;
  } = {},
) {
  const store = o.store ?? new MemoryWhiteboardStore();
  const h = testHub({
    machines: testMachines([localSpec(), sshSpec('gpu-box')]),
    catalog: [whiteboardPlugin({ store, maxPayloadBytes: o.maxPayloadBytes, now: o.now })],
    settings: { [SWITCH]: o.enabled ?? true },
  });
  return { ...h, store };
}

async function jsonOf<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'wb-test-'));
  dirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

test('a slow request cannot bind a workspace to a replacement machine with the same id', async () => {
  const { hub, store } = makeHub();
  await hub.ready;
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        started.resolve();
        await resume.promise;
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({
              title: 'late',
              workspaces: [{ machine: 'gpu-box', workspace: 'data' }],
            }),
          ),
        );
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  const result = hub.fetch(
    new Request(TEST_ORIGIN + '/api/p/whiteboard/boards', {
      method: 'POST',
      headers: { Host: TEST_HOST },
      body,
    }),
    testPeer(),
  );
  await started.promise;
  try {
    await hub.machines.remove('gpu-box');
    await hub.machines.add({ id: 'gpu-box', label: 'gpu-box', target: 'new' });
  } finally {
    resume.resolve();
  }
  expect((await result).status).toBe(404);
  expect(await store.list()).toEqual([]);
});

describe('whiteboard feature wiring and ownership', () => {
  test('returns 404 plugin_disabled while switched off', async () => {
    const h = makeHub({ enabled: false });
    const res = await h.request('GET', '/api/p/whiteboard/boards');
    expect(res.status).toBe(404);
    expect(await jsonOf(res)).toMatchObject({ error: 'plugin_disabled' });

    await h.setSetting(SWITCH, true);
    const ok = await h.request('GET', '/api/p/whiteboard/boards');
    expect(ok.status).toBe(200);
    expect(await jsonOf(ok)).toEqual({ boards: [] });
  });
});

describe('whiteboard HTTP CRUD, multi-workspace binding, version checks, and 16 MiB cap', () => {
  test('creates, lists, gets, updates, binds multiple workspaces, and deletes boards', async () => {
    let clock = 1_700_000_000_000;
    const h = makeHub({ now: () => ++clock });

    const createdRes = await h.request('POST', '/api/p/whiteboard/boards', {
      body: JSON.stringify({
        title: '  Architecture Diagram \n',
        data: { elements: [{ id: 'rect-1', type: 'rectangle' }], appState: { viewBackgroundColor: '#ffffff' }, files: {} },
        workspaces: [
          { machine: 'local', workspace: 'ws-a' },
          { machine: 'local', workspace: 'ws-a' }, // duplicate deduplicated
        ],
      }),
    });
    expect(createdRes.status).toBe(201);
    const created = await jsonOf<WhiteboardRecord>(createdRes);
    expect(created.id).toMatch(/^[0-9a-f]{24}$/);
    expect(created.title).toBe('Architecture Diagram');
    expect(created.version).toBe(1);
    expect(created.bytes).toBeGreaterThan(0);
    expect(created.workspaces).toEqual([{ machine: 'local', workspace: 'ws-a' }]);
    expect(created.data.elements).toEqual([{ id: 'rect-1', type: 'rectangle' }]);

    const bind = (workspaces: WhiteboardSummary['workspaces'], expectedBindingsVersion?: number) =>
      h.request('PUT', `/api/p/whiteboard/boards/${created.id}/workspaces`, {
        body: JSON.stringify({ workspaces, expectedBindingsVersion }),
      });
    const missing = await bind([]);
    expect(missing.status).toBe(400);
    expect(await jsonOf(missing)).toMatchObject({ error: 'bad_request' });

    const workspaces = [...created.workspaces, { machine: 'local', workspace: 'ws-b' }, { machine: 'gpu-box', workspace: 'ml-lab' }];
    const bindRes = await bind(workspaces, created.bindingsVersion);
    expect(bindRes.status).toBe(200);
    expect(await jsonOf(bindRes)).toMatchObject({ id: created.id, version: 1, revision: 2, bindingsVersion: 2, workspaces });

    const staleBindings = await bind([], created.bindingsVersion);
    expect(staleBindings.status).toBe(409);
    expect(await jsonOf(staleBindings)).toMatchObject({ error: 'bindings_conflict' });

    // Create a second board bound only to another workspace.
    const secondRes = await h.request('POST', '/api/p/whiteboard/boards', {
      body: JSON.stringify({
        title: 'Sprint Notes',
        workspaces: [{ machine: 'gpu-box', workspace: 'other' }],
      }),
    });
    expect(secondRes.status).toBe(201);
    const second = await jsonOf<WhiteboardRecord>(secondRes);

    // Filter list by machine+workspace returns only matching boards and omits heavy data field.
    const listWsA = await jsonOf<{ boards: WhiteboardSummary[] }>(
      await h.request('GET', '/api/p/whiteboard/boards?machine=local&workspace=ws-a'),
    );
    expect(listWsA.boards.map((b) => b.id)).toEqual([created.id]);
    expect('data' in listWsA.boards[0]).toBe(false);
    expect(listWsA.boards[0].workspaces).toHaveLength(3);

    const listWsB = await jsonOf<{ boards: WhiteboardSummary[] }>(
      await h.request('GET', '/api/p/whiteboard/boards?machine=local&workspace=ws-b'),
    );
    expect(listWsB.boards.map((b) => b.id)).toEqual([created.id]);

    const listGpu = await jsonOf<{ boards: WhiteboardSummary[] }>(await h.request('GET', '/api/p/whiteboard/boards?machine=gpu-box'));
    expect(listGpu.boards.map((b) => b.id)).toEqual([second.id, created.id]);

    // workspace without machine is a bad_request.
    const badFilter = await h.request('GET', '/api/p/whiteboard/boards?workspace=ws-a');
    expect(badFilter.status).toBe(400);

    // Forgetting a machine removes its bindings without deleting the board.
    await h.hub.machines.remove('gpu-box');
    const afterForget = await jsonOf<WhiteboardRecord>(await h.request('GET', `/api/p/whiteboard/boards/${created.id}`));
    expect(afterForget.workspaces).toEqual([
      { machine: 'local', workspace: 'ws-a' },
      { machine: 'local', workspace: 'ws-b' },
    ]);

    // Delete removes board and returns 404 thereafter.
    const delRes = await h.request('DELETE', `/api/p/whiteboard/boards/${created.id}`);
    expect(delRes.status).toBe(200);
    expect(await jsonOf(delRes)).toEqual({ ok: true, id: created.id });
    expect((await h.request('GET', `/api/p/whiteboard/boards/${created.id}`)).status).toBe(404);
    expect((await h.request('DELETE', `/api/p/whiteboard/boards/${created.id}`)).status).toBe(404);

    // Audit records exist for create, bind, delete.
    const events = h.audit.records().map((r) => r.event);
    expect(events).toContain('whiteboard.create');
    expect(events).toContain('whiteboard.bind');
    expect(events).toContain('whiteboard.delete');
  });

  test('renames without moving the version or the scene, and tells the pages without the title', async () => {
    let clock = 1_700_000_000_000;
    const h = makeHub({ now: () => ++clock });
    const sent = spyOn(h.hub.pages, 'broadcast');
    const created = await jsonOf<WhiteboardRecord>(
      await h.request('POST', '/api/p/whiteboard/boards', {
        body: JSON.stringify({ title: 'Old', data: { elements: [{ id: 'e1' }], appState: {}, files: {} } }),
      }),
    );
    const written = await h.store.save(created.id, {
      version: 1,
      data: { elements: [{ id: 'e1' }, { id: 'e2' }], appState: {}, files: {} },
      nowMs: ++clock,
    });
    if (!written.ok) throw Error('write failed');
    const saved = written.board;
    expect(saved.version).toBe(2);
    sent.mockClear();

    const res = await h.request('PUT', `/api/p/whiteboard/boards/${created.id}/title`, {
      body: JSON.stringify({ title: '  New\u0007 name \n' }),
    });
    expect(res.status).toBe(200);
    const renamed = await jsonOf<WhiteboardSummary>(res);
    expect(renamed).toMatchObject({ id: created.id, title: 'New name', version: 2 });
    expect(renamed.updatedAt).toBeGreaterThan(saved.updatedAt);
    expect('data' in renamed).toBe(false);
    expect(sent.mock.calls.map((c) => c[0])).toEqual([
      {
        t: 'plugin',
        plugin: 'whiteboard',
        m: '',
        data: { t: 'changed', kind: 'renamed', boardId: created.id, version: 2, updatedAt: renamed.updatedAt },
      },
    ]);
    expect(JSON.stringify(sent.mock.calls)).not.toContain('New name');

    // The scene and the version are as the last write left them, so a write based on it still goes through.
    const fetched = await jsonOf<WhiteboardRecord>(await h.request('GET', `/api/p/whiteboard/boards/${created.id}`));
    expect(fetched).toMatchObject({ title: 'New name', version: 2, data: { elements: [{ id: 'e1' }, { id: 'e2' }] } });
    // A scene write keeps the renamed title.
    expect(await h.store.save(created.id, { version: 2, data: { elements: [{ id: 'e3' }], appState: {}, files: {} } })).toMatchObject({
      ok: true,
      board: { title: 'New name', version: 3 },
    });

    // The same title again writes nothing and tells nobody.
    sent.mockClear();
    const same = await jsonOf<WhiteboardSummary>(
      await h.request('PUT', `/api/p/whiteboard/boards/${created.id}/title`, { body: JSON.stringify({ title: 'New name ' }) }),
    );
    expect(same).toMatchObject({ title: 'New name', version: 3 });
    const listed = await jsonOf<{ boards: WhiteboardSummary[] }>(await h.request('GET', '/api/p/whiteboard/boards'));
    expect(same.updatedAt).toBe(listed.boards[0].updatedAt);
    expect(sent).not.toHaveBeenCalled();

    // Titles are cut to the limit; a title too long for the body, a missing one and an unknown board are refused.
    const long = await jsonOf<WhiteboardSummary>(
      await h.request('PUT', `/api/p/whiteboard/boards/${created.id}/title`, { body: JSON.stringify({ title: 'x'.repeat(200) }) }),
    );
    expect(long.title).toHaveLength(WHITEBOARD_MAX_TITLE_CHARS);
    const tooLong = await h.request('PUT', `/api/p/whiteboard/boards/${created.id}/title`, {
      body: JSON.stringify({ title: 'x'.repeat(WHITEBOARD_MAX_TITLE_CHARS * 2 + 1) }),
    });
    expect(tooLong.status).toBe(400);
    expect((await h.request('PUT', `/api/p/whiteboard/boards/${created.id}/title`, { body: '{}' })).status).toBe(400);
    const missing = await h.request('PUT', '/api/p/whiteboard/boards/nope/title', { body: JSON.stringify({ title: 'x' }) });
    expect(missing.status).toBe(404);
    expect(await jsonOf(missing)).toMatchObject({ error: 'not_found' });

    expect(h.audit.records()).toContainEqual(expect.objectContaining({ event: 'whiteboard.rename', boardId: created.id, status: 200 }));
  });

  test('enforces hard 16 MiB payload cap with 413 payload_too_large', async () => {
    const h = makeHub();
    const created = await jsonOf<WhiteboardRecord>(
      await h.request('POST', '/api/p/whiteboard/boards', {
        body: JSON.stringify({ title: 'Big Board' }),
      }),
    );

    // Real 16 MiB + 1 byte request body is rejected with 413 payload_too_large.
    const oversizedBody = JSON.stringify({
      data: { elements: [{ id: 'big', text: 'a'.repeat(WHITEBOARD_MAX_PAYLOAD_BYTES) }], appState: {}, files: {} },
    });
    expect(Buffer.byteLength(oversizedBody, 'utf8')).toBeGreaterThan(WHITEBOARD_MAX_PAYLOAD_BYTES);

    const tooLargeCreate = await h.request('POST', '/api/p/whiteboard/boards', { body: oversizedBody });
    expect(tooLargeCreate.status).toBe(413);
    expect(await jsonOf(tooLargeCreate)).toMatchObject({ error: 'payload_too_large' });

    // Board version remains untouched at 1.
    const fetched = await jsonOf<WhiteboardRecord>(await h.request('GET', `/api/p/whiteboard/boards/${created.id}`));
    expect(fetched.version).toBe(1);

    // Store-level cap also enforces exact byte limit when data exceeds cap.
    const capped = new MemoryWhiteboardStore({ maxPayloadBytes: 256 });
    const small = await capped.create({ title: 'Small', data: { elements: [], appState: {}, files: {} } });
    expect(small.ok).toBe(true);
    if (!small.ok) throw new Error('expected create ok');
    const over = await capped.save(small.board.id, {
      version: 1,
      data: { elements: [{ text: 'x'.repeat(300) }], appState: {}, files: {} },
    });
    expect(over).toMatchObject({ ok: false, reason: 'payload_too_large', maxBytes: 256 });
  });

  test('guards board changes from foreign origins', async () => {
    const sharedStore = new MemoryWhiteboardStore();
    const seed = await sharedStore.create({
      title: 'Shared Board',
      data: { elements: [{ id: 'shape-1' }], appState: {}, files: {} },
      workspaces: [{ machine: 'local', workspace: 'default' }],
    });
    expect(seed.ok).toBe(true);
    if (!seed.ok) throw new Error('expected seed ok');

    const rw = makeHub({ store: sharedStore });
    const { problems, checked } = await checkGuarded(rw, { machine: 'local' });
    expect(checked).toContain('PUT /api/p/whiteboard/boards/:boardId/title');
    expect(problems).toEqual([]);

    const opList = await rw.request('GET', '/api/p/whiteboard/boards');
    expect(opList.status).toBe(200);
    expect((await jsonOf<{ boards: WhiteboardSummary[] }>(opList)).boards.map((b) => b.id)).toEqual([seed.board.id]);

    const opGet = await rw.request('GET', `/api/p/whiteboard/boards/${seed.board.id}`);
    expect(opGet.status).toBe(200);
    expect((await jsonOf<WhiteboardRecord>(opGet)).title).toBe('Shared Board');
  });
});

describe('whiteboard SQLite persistence across restarts', () => {
  test('moves existing scenes and bindings once, refuses a newer destination and forgets offline machines', async () => {
    const base = tempDir();
    const settingsFile = join(base, 'settings.json');
    const old = hubDBBeside(settingsFile, 'settings');
    const { database } = pluginPaths(base, 'whiteboard')!;
    const source = new WhiteboardStore(old, discard);
    const entry = source.create({
      title: 'Plan',
      workspaces: [
        { machine: 'before-first-open', workspace: 'prior' },
        { machine: 'gone', workspace: 'main' },
      ],
      nowMs: 1000,
      data: { elements: [{ id: 'one', type: 'rectangle' }] },
    });
    if (!entry.ok) throw Error('expected a board');
    const board = entry.board;
    forgetPluginMachine(base, 'whiteboard', 'before-first-open');
    withShared(database, (db) => db.run("INSERT INTO store_features VALUES ('whiteboard', 999)"));
    expect(() => prepareBoardStorage(settingsFile, database)).toThrow();
    expect(source.get(board.id)).toEqual(board);
    withShared(database, (db) => db.run("DELETE FROM store_features WHERE feature='whiteboard'"));
    prepareBoardStorage(settingsFile, database);
    const target = new WhiteboardStore(database, discard);
    expect(target.get(board.id)).toEqual({
      ...board,
      workspaces: [{ machine: 'gone', workspace: 'main' }],
      revision: board.revision + 1,
      bindingsVersion: board.bindingsVersion + 1,
    });
    withShared(old, (db) => expect(db.get("SELECT name FROM sqlite_master WHERE name='whiteboards'")).toBeUndefined());
    forgetPluginMachine(base, 'whiteboard', 'gone');
    expect(target.get(board.id)?.workspaces).toEqual([]);
    forgetPluginMachine(base, 'whiteboard', 'gone');
    prepareBoardStorage(settingsFile, database);
    expect(target.get(board.id)).toMatchObject({ title: board.title, data: board.data, workspaces: [], revision: board.revision + 2 });
  });

  test('persists boards, versions, and multi-workspace bindings in hub SQLite DB across restarts', () => {
    const dbPath = join(tempDir(), 'hub-test.db');

    // Session 1: create, save, bind multiple workspaces.
    const store1 = new WhiteboardStore(dbPath, discard);
    const created = store1.create({
      title: 'System Map',
      data: { elements: [{ id: 'n1', type: 'ellipse' }], appState: { viewBackgroundColor: '#fafafa' }, files: {} },
      workspaces: [
        { machine: 'local', workspace: 'ws1' },
        { machine: 'prod', workspace: 'ws2' },
      ],
      nowMs: 1000,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected create ok');

    const saved = store1.save(created.board.id, {
      version: 1,
      data: {
        elements: [
          { id: 'n1', type: 'ellipse' },
          { id: 'n2', type: 'arrow' },
        ],
        appState: {},
        files: {},
      },
      nowMs: 2000,
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) throw new Error('expected save ok');
    expect(saved.board.version).toBe(2);

    // Session 2 (simulated restart with fresh WhiteboardStore on same DB file).
    const store2 = new WhiteboardStore(dbPath, discard);
    const loaded = store2.get(created.board.id);
    expect(loaded).toBeDefined();
    expect(loaded?.title).toBe('System Map');
    expect(loaded?.version).toBe(2);
    expect(loaded?.data.elements).toHaveLength(2);
    expect(loaded?.workspaces).toEqual([
      { machine: 'local', workspace: 'ws1' },
      { machine: 'prod', workspace: 'ws2' },
    ]);

    // Filtering works after restart.
    expect(store2.list({ machine: 'prod', workspace: 'ws2' }).map((b) => b.id)).toEqual([created.board.id]);
    expect(store2.list({ machine: 'local', workspace: 'ws1' }).map((b) => b.id)).toEqual([created.board.id]);

    // A write based on a version not current is refused (a session's assertion).
    const conflict = store2.save(created.board.id, { version: 1, data: { elements: [] } });
    expect(conflict).toEqual({ ok: false, reason: 'version_conflict', currentVersion: 2, updatedAt: 2000 });

    // A rename is kept with the version and the scene as they were.
    expect(store2.rename(created.board.id, 'System Map v3', 3000)).toMatchObject({
      ok: true,
      changed: true,
      board: { title: 'System Map v3', version: 2, updatedAt: 3000 },
    });
    expect(store2.rename(created.board.id, 'System Map v3', 4000)).toMatchObject({ ok: true, changed: false, board: { updatedAt: 3000 } });
    expect(store2.rename('missing', 'x')).toEqual({ ok: false, reason: 'not_found' });
    const reopened = new WhiteboardStore(dbPath, discard).get(created.board.id);
    expect(reopened).toMatchObject({ title: 'System Map v3', version: 2, updatedAt: 3000 });
    expect(reopened?.data.elements).toHaveLength(2);
    // The rename did not invalidate a binding edit. Forgetting a machine does.
    expect(reopened).toMatchObject({ revision: 3, bindingsVersion: 1 });
    const links = { workspaces: [{ machine: 'local', workspace: 'new' }], nowMs: 3000 };
    expect(store2.setWorkspaces(created.board.id, { ...links, expectedBindingsVersion: created.board.bindingsVersion })).toMatchObject({
      ok: true,
      revision: 4,
      bindingsVersion: 2,
      version: 2,
      title: 'System Map v3',
    });
    expect(store2.forgetMachine('local')).toBe(1);
    expect(store2.setWorkspaces(created.board.id, { ...links, expectedBindingsVersion: 2 })).toEqual({
      ok: false,
      reason: 'bindings_conflict',
    });
    expect(store2.get(created.board.id)).toMatchObject({ revision: 5, bindingsVersion: 3, version: 2, workspaces: [] });
  });

  test('WorkerWhiteboardStore persists across worker restart over SQLite', async () => {
    const dbPath = join(tempDir(), 'hub-worker.db');
    const w1 = new WorkerWhiteboardStore(dbPath, discard);
    try {
      const created = await w1.create({
        title: 'Worker Board',
        data: { elements: [{ id: 'w1' }], appState: {}, files: {} },
        workspaces: [{ machine: 'local', workspace: 'alpha' }],
      });
      expect(created.ok).toBe(true);
      if (!created.ok) throw new Error('expected create ok');

      const saved = await w1.save(created.board.id, {
        version: 1,
        data: { elements: [{ id: 'w1' }, { id: 'w2' }], appState: {}, files: {} },
      });
      expect(saved.ok).toBe(true);
      await w1.close();

      // Reopen a brand new worker against the same database file.
      const w2 = new WorkerWhiteboardStore(dbPath, discard);
      try {
        const loaded = await w2.get(created.board.id);
        expect(loaded?.title).toBe('Worker Board');
        expect(loaded?.version).toBe(2);
        expect(loaded?.data.elements).toEqual([{ id: 'w1' }, { id: 'w2' }]);
        expect(loaded?.workspaces).toEqual([{ machine: 'local', workspace: 'alpha' }]);

        const conflict = await w2.save(created.board.id, { version: 1, data: { elements: [] } });
        expect(conflict).toMatchObject({ ok: false, reason: 'version_conflict', currentVersion: 2 });

        expect(await w2.rename(created.board.id, 'Renamed')).toMatchObject({ ok: true, changed: true, board: { version: 2 } });
        expect((await w2.get(created.board.id))?.title).toBe('Renamed');
      } finally {
        await w2.close();
      }
    } finally {
      await w1.close();
    }
  });

  test('retains an unreadable scene until it is repaired, even with a matching save version', () => {
    const path = join(tempDir(), 'hub.db');
    const store = new WhiteboardStore(path, discard);
    const made = store.create({ title: 'Map', data: { elements: [{ id: 'one' }] } });
    if (!made.ok) throw Error('create failed');
    const { id, version, data } = made.board;
    const db = openShared(path);
    try {
      const replace = (text: string, bytes = Buffer.byteLength(text)) =>
        db.run('UPDATE whiteboards SET data=?, bytes=? WHERE id=?', text, bytes, id);
      for (const [text, bytes] of [['{'], ['{"elements":null}'], ['{"elements":[]}', 91]] as const) {
        replace(text, bytes);
        expect(() => store.get(id)).toThrow('invalid stored whiteboard scene');
        expect(() => store.save(id, { version, data: { elements: [] } })).toThrow('invalid stored whiteboard scene');
        expect(db.get('SELECT data, version FROM whiteboards WHERE id=?', id)).toEqual({ data: text, version });
        expect(store.list()).toMatchObject([{ id, title: 'Map' }]);
      }
      replace(JSON.stringify(data));
      expect(store.get(id)?.data).toEqual(data);
      expect(store.save(id, { version, data })).toMatchObject({ ok: true, board: { version: version + 1 } });
    } finally {
      db.close();
    }
  });

  test('verified digest fast-path skips full schema re-parse on repeat saves while still blocking same-length 1-byte corruption', () => {
    const path = join(tempDir(), 'hub-verified.db');
    const store = new WhiteboardStore(path, discard);
    const parseSpy = spyOn(whiteboardDataSchema, 'safeParse');
    const db = openShared(path);
    try {
      const made = store.create({ title: 'Fast', data: { elements: [{ id: 'e1' }], appState: {}, files: {} } });
      if (!made.ok) throw Error('create failed');
      const { id } = made.board;
      expect(parseSpy).toHaveBeenCalledTimes(0);

      // Repeated saves on the same store hit the verified digest fast-path (no full parseData).
      const s2 = store.save(id, { version: 1, data: { elements: [{ id: 'e1' }, { id: 'e2' }], appState: {}, files: {} } });
      expect(s2).toMatchObject({ ok: true, board: { version: 2 } });
      const s3 = store.save(id, { version: 2, data: { elements: [{ id: 'e3' }], appState: {}, files: {} } });
      expect(s3).toMatchObject({ ok: true, board: { version: 3 } });
      expect(parseSpy).toHaveBeenCalledTimes(0);

      // Cold store misses the digest cache once, verifies via parseData, then hits fast-path on next save.
      const cold = new WhiteboardStore(path, discard);
      const s4 = cold.save(id, { version: 3, data: { elements: [{ id: 'e4' }], appState: {}, files: {} } });
      expect(s4).toMatchObject({ ok: true, board: { version: 4 } });
      expect(parseSpy).toHaveBeenCalledTimes(1);
      const s5 = cold.save(id, { version: 4, data: { elements: [{ id: 'e5' }], appState: {}, files: {} } });
      expect(s5).toMatchObject({ ok: true, board: { version: 5 } });
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Same-length 1-byte external corruption keeping identical version AND bytes MUST miss digest
      // and throw 'invalid stored whiteboard scene' without overwriting the corrupted row.
      const before = db.get<{ data: string; bytes: number; version: number }>(
        'SELECT data, bytes, version FROM whiteboards WHERE id = ?',
        id,
      )!;
      expect(before.version).toBe(5);
      // 1-byte semantic corruption ("elements" -> "xlements"): valid JSON, identical byte length and version.
      const semanticCorrupt = before.data.replace('"elements"', '"xlements"');
      expect(semanticCorrupt).not.toBe(before.data);
      expect(Buffer.byteLength(semanticCorrupt, 'utf8')).toBe(before.bytes);
      db.run('UPDATE whiteboards SET data = ? WHERE id = ?', semanticCorrupt, id);
      expect(() => cold.save(id, { version: 5, data: { elements: [] } })).toThrow('invalid stored whiteboard scene');
      expect(parseSpy).toHaveBeenCalledTimes(2);
      expect(db.get<{ data: string; version: number }>('SELECT data, version FROM whiteboards WHERE id = ?', id)).toEqual({
        data: semanticCorrupt,
        version: 5,
      });

      // 1-byte syntax corruption (flip opening '{' to '['): identical byte length and version.
      const syntaxCorrupt = '[' + before.data.slice(1);
      expect(Buffer.byteLength(syntaxCorrupt, 'utf8')).toBe(before.bytes);
      db.run('UPDATE whiteboards SET data = ? WHERE id = ?', syntaxCorrupt, id);
      expect(() => cold.save(id, { version: 5, data: { elements: [] } })).toThrow('invalid stored whiteboard scene');
      expect(db.get<{ data: string; version: number }>('SELECT data, version FROM whiteboards WHERE id = ?', id)).toEqual({
        data: syntaxCorrupt,
        version: 5,
      });

      // Repairing back to valid scene allows save to resume cleanly.
      db.run('UPDATE whiteboards SET data = ? WHERE id = ?', before.data, id);
      expect(cold.save(id, { version: 5, data: { elements: [{ id: 'repaired' }] } })).toMatchObject({
        ok: true,
        board: { version: 6 },
      });
    } finally {
      parseSpy.mockRestore();
      db.close();
    }
  });

  test('opens a database with a newer whiteboard schema version read-only', () => {
    const dbPath = join(tempDir(), 'hub-newer.db');
    const store1 = new WhiteboardStore(dbPath, discard);
    const created = store1.create({ title: 'Existing', workspaces: [{ machine: 'local', workspace: 'default' }] });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error('expected create ok');

    // Simulate a newer build having bumped the whiteboard feature schema version.
    const db = openShared(dbPath);
    db.run("UPDATE store_features SET version = 99 WHERE feature = 'whiteboard'");
    db.close();

    const store2 = new WhiteboardStore(dbPath, discard);
    expect(store2.get(created.board.id)?.title).toBe('Existing');
    expect(store2.create({ title: 'Blocked' })).toEqual({ ok: false, reason: 'read_only' });
    expect(store2.save(created.board.id, { version: 1, data: { elements: [] } })).toEqual({ ok: false, reason: 'read_only' });
    expect(store2.setWorkspaces(created.board.id, { workspaces: [], expectedBindingsVersion: created.board.bindingsVersion })).toEqual({
      ok: false,
      reason: 'read_only',
    });
    expect(store2.rename(created.board.id, 'Blocked')).toEqual({ ok: false, reason: 'read_only' });
    expect(store2.delete(created.board.id)).toEqual({ ok: false, reason: 'read_only' });
  });
});
