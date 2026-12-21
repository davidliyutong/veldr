// A rename and a binding change the board's updatedAt but not its version,
// which only a scene write moves (docs/features/51-whiteboard.md). The scene
// itself changes only through the board's live session (live.ts): windows
// send strokes over /ws, and nothing else writes it.
import { manifest } from '../manifest.gen.ts';
import { declarations } from './declarations.ts';
import type { z } from '../../../backend/shared/vendor/zod.ts';
import { defineExtensionPlugin, type ExtensionPlugin } from '../../../backend/plugin-api/plugin.ts';
import type { Inbound, Page } from '../../../backend/plugin-api/channels.ts';
import { LiveRequestType, type LiveEvent, type LivePosition } from '../shared/contract.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { readBody } from '../../../backend/plugin-api/http.ts';
import { LiveBoards } from './live.ts';
import { WorkerWhiteboardStore } from './store-worker.ts';
import {
  bindWorkspacesBodySchema,
  boardFileSchema,
  createBoardBodySchema,
  isValidBoardId,
  isValidFileId,
  renameBoardBodySchema,
  WHITEBOARD_MAX_META_BODY_BYTES,
  WHITEBOARD_MAX_PAYLOAD_BYTES,
  type WhiteboardPersistence,
} from './types.ts';

export interface WhiteboardOptions {
  /** Override persistence (MemoryWhiteboardStore or custom store in tests). */
  store?: WhiteboardPersistence;
  /** Override max scene size in bytes (default 16 MiB; tests). */
  maxPayloadBytes?: number;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Least time between two writes of a board while someone draws (default 1 s; tests). */
  writeIntervalMs?: number;
  /** How long a drawing window has to let go for another device (default 2 s; tests). */
  handoverMs?: number;
  /** Waits between failed writes of a scene (tests). */
  retryMs?: readonly number[];
}

import { openBoard } from '../protocol.ts';

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function positionOf(v: unknown): LivePosition | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const { session, seq } = v as Record<string, unknown>;
  return typeof session === 'string' && Number.isSafeInteger(seq) && (seq as number) >= 0 ? { session, seq: seq as number } : undefined;
}

/** Reads and parses a bounded JSON body, rejecting payloads over maxBytes
 * with 413 payload_too_large before JSON parsing. */
async function parseBoundedJson<S extends z.ZodType>(req: Request, schema: S, maxBytes: number): Promise<z.output<S>> {
  let bytes: Uint8Array;
  try {
    bytes = await readBody(req, maxBytes);
  } catch (e) {
    if (e instanceof Fail && e.status === 413) {
      throw new Fail('payload_too_large', 413, `whiteboard payload exceeds ${maxBytes} bytes`);
    }
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch (e) {
    throw new Fail('bad_request', 400, `invalid JSON: ${(e as Error).message}`);
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Fail('bad_request', 400, parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  }
  return parsed.data;
}

function requireBoardId(raw: string | undefined): string {
  const id = raw ?? '';
  if (!isValidBoardId(id)) throw new Fail('bad_request', 400, 'invalid board id');
  return id;
}

function requireFileId(raw: string | undefined): string {
  const id = raw ?? '';
  if (!isValidFileId(id)) throw new Fail('bad_request', 400, 'invalid file id');
  return id;
}

export function whiteboardPlugin(o: WhiteboardOptions = {}): ExtensionPlugin {
  return defineExtensionPlugin(manifest, declarations, (ctx) => {
    const store: WhiteboardPersistence =
      o.store ?? new WorkerWhiteboardStore(ctx.storage?.database ?? '', ctx.logger, { spawn: ctx.worker, settingsFile: ctx.settings.path });
    ctx.dispose(async () => {
      await store.close?.();
    });
    const maxPayloadBytes = o.maxPayloadBytes ?? WHITEBOARD_MAX_PAYLOAD_BYTES;
    const now = o.now ?? (() => Date.now());
    const send = (page: Page, event: LiveEvent) => page.send({ t: 'plugin', plugin: ctx.id, m: '', data: event });
    const live = new LiveBoards({
      store,
      maxPayloadBytes,
      now,
      logger: ctx.logger,
      send,
      stored: (boardId, version, updatedAt) => ctx.broadcast({ t: 'changed', kind: 'updated', boardId, version, updatedAt }),
      drew: (page, boardId) => ctx.audit.log(page.who, 'whiteboard.draw', { plugin: ctx.id, boardId }),
      writeIntervalMs: o.writeIntervalMs ?? 1000,
      handoverMs: o.handoverMs ?? 2000,
      retryMs: o.retryMs ?? [1000, 5000, 15_000],
    });

    ctx.dispose(() => live.stop());

    const board = (m: Inbound, run: (id: string) => void) => {
      const id = str(m.board);
      if (!id || !isValidBoardId(id)) return;
      run(id);
    };
    ctx.pages.on(LiveRequestType.Open, (p, m) => {
      const request = openBoard.safeParse(m);
      if (request.success) board(m, (id) => live.open(p, id, request.data.window));
    });
    ctx.pages.on(LiveRequestType.Close, (p, m) => board(m, (id) => live.get(id)?.leave(p)));
    ctx.pages.on(LiveRequestType.Claim, (p, m) =>
      board(m, (id) => {
        const at = positionOf(m.at);
        const session = live.get(id);
        if (at && session) session.claim(p, at, Number.isSafeInteger(m.version) ? (m.version as number) : undefined);
        else send(p, { t: 'claim', board: id, granted: false });
      }),
    );
    ctx.pages.on(LiveRequestType.Take, (p, m) =>
      board(m, (id) => {
        const session = live.get(id);
        if (session) session.take(p);
        else send(p, { t: 'claim', board: id, granted: false });
      }),
    );
    ctx.pages.on(LiveRequestType.Stroke, (p, m) =>
      board(m, (id) => {
        const n = m.n;
        if (!Number.isSafeInteger(n) || (n as number) < 1 || !Array.isArray(m.elements)) return;
        const session = live.get(id);
        if (session) session.stroke(p, n as number, m.elements, m.appState);
        else send(p, { t: 'refused', board: id, n: n as number, code: 'not_drawing' });
      }),
    );
    ctx.pages.on(LiveRequestType.Release, (p, m) => board(m, (id) => live.get(id)?.release(p)));
    ctx.pages.onOpen((p) => () => live.pageClosed(p));
    ctx.http.api.get('/boards', async (c) => {
      const machine = c.req.query('machine')?.trim() || undefined;
      const workspace = c.req.query('workspace')?.trim() || undefined;
      if (workspace && !machine) {
        throw new Fail('bad_request', 400, 'workspace filter requires machine');
      }
      const boards = await store.list({ machine, workspace });
      c.header('Cache-Control', 'no-store');
      return c.json({ boards });
    });

    ctx.http.api.post('/boards', async (c) => {
      const write = ctx.machines.captureWrites();
      const body = await parseBoundedJson(c.req.raw, createBoardBodySchema, maxPayloadBytes);
      const res = await write(
        (body.workspaces ?? []).map((w) => w.machine),
        () =>
          store.create({
            title: body.title,
            data: body.data,
            workspaces: body.workspaces,
            nowMs: now(),
          }),
      );
      if (!res.ok) {
        if (res.reason === 'payload_too_large') {
          throw new Fail('payload_too_large', 413, `whiteboard payload exceeds ${res.maxBytes} bytes`);
        }
        if (res.reason === 'limit_exceeded') {
          throw new Fail('limit_exceeded', 409, `whiteboard limit reached (${res.maxBoards})`);
        }
        throw new Fail('read_only', 403, 'whiteboard database is read-only');
      }
      c.var.audit.boardId = res.board.id;
      c.var.audit.bytes = res.board.bytes;
      ctx.broadcast({ t: 'changed', kind: 'created', boardId: res.board.id, version: res.board.version });
      c.header('Cache-Control', 'no-store');
      return c.json(res.board, 201);
    });

    // An open board is read from its session, with the place in it the
    // scene is at: the strokes after it reach the reader over /ws.
    ctx.http.api.get('/boards/:boardId', async (c) => {
      const boardId = requireBoardId(c.req.param('boardId'));
      const scene = await live.get(boardId)?.read();
      const board = scene ? await store.summary(boardId) : await store.get(boardId);
      if (!board) throw new Fail('not_found', 404, 'whiteboard not found');
      c.header('Cache-Control', 'no-store');
      return c.json(scene ? { ...board, data: scene.data, bytes: scene.bytes, live: scene.at } : board);
    });

    // Images go apart from strokes, so a stroke never carries one again.
    // An image is kept for an open board and stored with the elements
    // that reference it.
    ctx.http.api.put('/boards/:boardId/files/:fileId', async (c) => {
      const boardId = requireBoardId(c.req.param('boardId'));
      const fileId = requireFileId(c.req.param('fileId'));
      const file = await parseBoundedJson(c.req.raw, boardFileSchema, maxPayloadBytes);
      if (file.id !== fileId) throw new Fail('bad_request', 400, 'file id mismatch');
      const session = live.get(boardId);
      const res = session ? session.putFile(file) : 'not_open';
      if (res === 'not_open') throw new Fail('not_open', 409, 'whiteboard not open');
      if (res === 'too_large') throw new Fail('payload_too_large', 413, `whiteboard payload exceeds ${maxPayloadBytes} bytes`);
      c.var.audit.boardId = boardId;
      return c.json({ ok: true });
    });

    ctx.http.api.get('/boards/:boardId/files/:fileId', async (c) => {
      const boardId = requireBoardId(c.req.param('boardId'));
      const fileId = requireFileId(c.req.param('fileId'));
      const session = live.get(boardId);
      const files = session ? undefined : (await store.get(boardId))?.data.files;
      const file = session
        ? (await session.read(), session.file(fileId))
        : files && Object.hasOwn(files, fileId)
          ? files[fileId]
          : undefined;
      if (!file) throw new Fail('not_found', 404, 'whiteboard file not found');
      c.header('Cache-Control', 'no-store');
      return c.json(file);
    });

    ctx.http.api.put('/boards/:boardId/title', async (c) => {
      const boardId = requireBoardId(c.req.param('boardId'));
      const body = await parseBoundedJson(c.req.raw, renameBoardBodySchema, WHITEBOARD_MAX_META_BODY_BYTES);
      const res = await store.rename(boardId, body.title, now());
      if (!res.ok) {
        if (res.reason === 'not_found') throw new Fail('not_found', 404, 'whiteboard not found');
        throw new Fail('read_only', 403, 'whiteboard database is read-only');
      }
      if (res.changed) {
        ctx.broadcast({
          t: 'changed',
          kind: 'renamed',
          boardId: res.board.id,
          version: res.board.version,
          updatedAt: res.board.updatedAt,
        });
      }
      c.header('Cache-Control', 'no-store');
      return c.json(res.board);
    });

    ctx.http.api.put('/boards/:boardId/workspaces', async (c) => {
      const boardId = requireBoardId(c.req.param('boardId'));
      const write = ctx.machines.captureWrites();
      const body = await parseBoundedJson(c.req.raw, bindWorkspacesBodySchema, WHITEBOARD_MAX_META_BODY_BYTES);
      const res = await write(
        body.workspaces.map((w) => w.machine),
        () => store.setWorkspaces(boardId, { ...body, nowMs: now() }),
      );
      if (!res.ok) {
        if (res.reason === 'bindings_conflict') throw new Fail('bindings_conflict', 409, 'whiteboard bindings changed');
        if (res.reason === 'not_found') throw new Fail('not_found', 404, 'whiteboard not found');
        throw new Fail('read_only', 403, 'whiteboard database is read-only');
      }
      c.var.audit.workspaces = res.workspaces.length;
      ctx.broadcast({ t: 'changed', kind: 'bindings', boardId: res.id, version: res.version });
      c.header('Cache-Control', 'no-store');
      const { ok: _ok, ...summary } = res;
      return c.json(summary);
    });

    ctx.http.api.delete('/boards/:boardId', async (c) => {
      const boardId = requireBoardId(c.req.param('boardId'));
      const res = await store.delete(boardId);
      if (!res.ok) {
        if (res.reason === 'not_found') throw new Fail('not_found', 404, 'whiteboard not found');
        throw new Fail('read_only', 403, 'whiteboard database is read-only');
      }
      live.deleted(res.id);
      ctx.broadcast({ t: 'changed', kind: 'deleted', boardId: res.id });
      c.header('Cache-Control', 'no-store');
      return c.json({ ok: true, id: res.id });
    });

    if (!ctx.settings.path)
      ctx.machines.onForget(async (machine) => {
        await store.forgetMachine(machine);
      });
    ctx.machines.subscribe({
      forgotten: () => ctx.broadcast({ t: 'changed', kind: 'bindings', boardId: '' }),
    });
  });
}

export { whiteboardPlugin as createPlugin };
export { operations } from './state-worker.ts';
