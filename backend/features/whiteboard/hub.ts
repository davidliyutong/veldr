// Whiteboard feature (PLAN.md §11.3): backend-owned Excalidraw scene storage
// in the hub's SQLite database (hub-<host>[-<id>].db), with many-to-many
// workspace bindings, a hard 16 MiB per-save payload limit (413
// payload_too_large), and optimistic concurrency version checks (409
// version_conflict returning the current version).
//
// Routes under /api/p/whiteboard (all owner: 'backend'):
//   GET    /api/p/whiteboard/boards                    (view)
//   POST   /api/p/whiteboard/boards                    (operate, audited)
//   GET    /api/p/whiteboard/boards/:boardId           (view)
//   PUT    /api/p/whiteboard/boards/:boardId           (operate, audited)
//   PUT    /api/p/whiteboard/boards/:boardId/title     (operate, audited)
//   PUT    /api/p/whiteboard/boards/:boardId/workspaces (operate, audited)
//   DELETE /api/p/whiteboard/boards/:boardId           (operate, audited)
//
// A rename and a binding change the board's updatedAt but not its version,
// which only a scene save moves: an open pane neither reloads nor meets a
// conflict for them (docs/features/51-whiteboard.md).
import type { z } from 'zod';
import { defineFeature, type FeatureDef } from '#kernel/feature.ts';
import { ERROR_CODES } from './protocol.ts';
import { Fail } from '#kernel/fail.ts';
import { readBody } from '#kernel/http/app.ts';
import { whiteboardHubDBFile } from './store.ts';
import { WorkerWhiteboardStore } from './store-worker.ts';
import {
  bindWorkspacesBodySchema,
  createBoardBodySchema,
  isValidBoardId,
  renameBoardBodySchema,
  saveBoardBodySchema,
  VersionConflictFail,
  WHITEBOARD_MAX_META_BODY_BYTES,
  WHITEBOARD_MAX_PAYLOAD_BYTES,
  type WhiteboardPersistence,
} from './types.ts';

export interface WhiteboardOptions {
  /** Override persistence (MemoryWhiteboardStore or custom store in tests). */
  store?: WhiteboardPersistence;
  /** Override max save payload size in bytes (default 16 MiB; tests). */
  maxPayloadBytes?: number;
  /** Clock in ms (tests). */
  now?: () => number;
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

export function whiteboardFeature(o: WhiteboardOptions = {}): FeatureDef {
  return defineFeature({
    id: 'whiteboard',
    operation: 'whiteboard',
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const store: WhiteboardPersistence = o.store ?? new WorkerWhiteboardStore(whiteboardHubDBFile(ctx.settings.path), ctx.logger);
      const maxPayloadBytes = o.maxPayloadBytes ?? WHITEBOARD_MAX_PAYLOAD_BYTES;
      const now = o.now ?? (() => Date.now());

      ctx.api.get('/boards', async (c) => {
        const machine = c.req.query('machine')?.trim() || undefined;
        const workspace = c.req.query('workspace')?.trim() || undefined;
        if (workspace && !machine) {
          throw new Fail('bad_request', 400, 'workspace filter requires machine');
        }
        const boards = await store.list({ machine, workspace });
        c.header('Cache-Control', 'no-store');
        return c.json({ boards });
      });

      ctx.api.post('/boards', ctx.mutating('create'), async (c) => {
        const body = await parseBoundedJson(c.req.raw, createBoardBodySchema, maxPayloadBytes);
        const res = await store.create({
          title: body.title,
          data: body.data,
          workspaces: body.workspaces,
          nowMs: now(),
        });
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

      ctx.api.get('/boards/:boardId', async (c) => {
        const boardId = requireBoardId(c.req.param('boardId'));
        const board = await store.get(boardId);
        if (!board) throw new Fail('not_found', 404, 'whiteboard not found');
        c.header('Cache-Control', 'no-store');
        return c.json(board);
      });

      ctx.api.put('/boards/:boardId', ctx.mutating('save'), async (c) => {
        const boardId = requireBoardId(c.req.param('boardId'));
        const body = await parseBoundedJson(c.req.raw, saveBoardBodySchema, maxPayloadBytes);
        const res = await store.save(boardId, {
          version: body.version,
          title: body.title,
          data: body.data,
          nowMs: now(),
        });
        if (!res.ok) {
          if (res.reason === 'not_found') throw new Fail('not_found', 404, 'whiteboard not found');
          if (res.reason === 'version_conflict') throw new VersionConflictFail(res.currentVersion, res.updatedAt);
          if (res.reason === 'payload_too_large') {
            throw new Fail('payload_too_large', 413, `whiteboard payload exceeds ${res.maxBytes} bytes`);
          }
          throw new Fail('read_only', 403, 'whiteboard database is read-only');
        }
        c.var.audit.version = res.board.version;
        c.var.audit.bytes = res.board.bytes;
        ctx.broadcast({ t: 'changed', kind: 'updated', boardId: res.board.id, version: res.board.version });
        c.header('Cache-Control', 'no-store');
        return c.json(res.board);
      });

      ctx.api.put('/boards/:boardId/title', ctx.mutating('rename'), async (c) => {
        const boardId = requireBoardId(c.req.param('boardId'));
        const body = await parseBoundedJson(c.req.raw, renameBoardBodySchema, WHITEBOARD_MAX_META_BODY_BYTES);
        const res = await store.rename(boardId, body.title, now());
        if (!res.ok) {
          if (res.reason === 'not_found') throw new Fail('not_found', 404, 'whiteboard not found');
          throw new Fail('read_only', 403, 'whiteboard database is read-only');
        }
        // Every page hears it, whatever its grants: the title is not in it,
        // pages that may read the board ask for it again.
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

      ctx.api.put('/boards/:boardId/workspaces', ctx.mutating('bind'), async (c) => {
        const boardId = requireBoardId(c.req.param('boardId'));
        const body = await parseBoundedJson(c.req.raw, bindWorkspacesBodySchema, WHITEBOARD_MAX_META_BODY_BYTES);
        const res = await store.setWorkspaces(boardId, body.workspaces, now());
        if (!res.ok) {
          if (res.reason === 'not_found') throw new Fail('not_found', 404, 'whiteboard not found');
          throw new Fail('read_only', 403, 'whiteboard database is read-only');
        }
        c.var.audit.workspaces = res.workspaces.length;
        ctx.broadcast({ t: 'changed', kind: 'bindings', boardId: res.id, version: res.version });
        c.header('Cache-Control', 'no-store');
        return c.json({ id: res.id, version: res.version, workspaces: res.workspaces, updatedAt: res.updatedAt });
      });

      ctx.api.delete('/boards/:boardId', ctx.mutating('delete'), async (c) => {
        const boardId = requireBoardId(c.req.param('boardId'));
        const res = await store.delete(boardId);
        if (!res.ok) {
          if (res.reason === 'not_found') throw new Fail('not_found', 404, 'whiteboard not found');
          throw new Fail('read_only', 403, 'whiteboard database is read-only');
        }
        ctx.broadcast({ t: 'changed', kind: 'deleted', boardId: res.id });
        c.header('Cache-Control', 'no-store');
        return c.json({ ok: true, id: res.id });
      });

      ctx.onForget((machine) => {
        void store
          .forgetMachine(machine)
          .then((removed) => {
            if (removed > 0) ctx.broadcast({ t: 'changed', kind: 'bindings', boardId: '' });
          })
          .catch((e) => ctx.logger(`whiteboard forget ${machine}: ${(e as Error).message}`));
      });

      ctx.service('store', async (signal) => {
        await new Promise<void>((resolve) => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        await store.close?.();
      });
    },
  });
}
