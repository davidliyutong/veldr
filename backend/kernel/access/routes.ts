// Authorization HTTP routes (backend-owned; docs/reference.md, docs/features/08):
//
//   GET    /api/access/capabilities            effective per-resource capabilities for the caller
//   GET    /api/access                         full management snapshot (admin)
//   GET    /api/access/users                   list users (admin)
//   POST   /api/access/users                   create user (admin, audited)
//   PATCH  /api/access/users/:uid              update user (admin, audited)
//   DELETE /api/access/users/:uid              delete user (admin, audited)
//   GET    /api/access/grants                  list grants (admin)
//   PUT    /api/access/grants                  set grant rule (admin, audited)
//   DELETE /api/access/grants                  delete grant rule (?subject=&tag=, admin, audited)
//   GET    /api/access/tags                    list resource tags (admin)
//   PUT    /api/access/tags                    replace tags on a resource (admin, audited)
//   DELETE /api/access/tags                    remove tags from a resource (admin, audited)
//   GET    /api/access/pair-requests           list pending pairing requests (admin)
//   POST   /api/access/pair-requests/:rid/approve  approve pairing request for a user (admin, audited)
//   DELETE /api/access/pair-requests/:rid      reject pending pairing request (admin, audited)
//
// Every mutation takes effect immediately without restart and notifies open
// /ws pages via Pages.reconcileAccess so revocations and level changes apply live.
import { z } from 'zod';
import { Fail, forbidden } from '../fail.ts';
import { jsonBody, type Http } from '../http/app.ts';
import type { Ctx } from '../http/env.ts';
import type { Machines } from '../machines/manager.ts';
import type { Pages } from '../pages.ts';
import {
  atLeast,
  isResourceKind,
  LEVELS,
  MAX_PENDING_PAIR_REQUESTS,
  PAIR_REQUEST_TTL_MS,
  RESOURCE_KINDS,
  type Access,
  type ResourceKind,
} from './index.ts';

/** Route ownership metadata for Hub UI/Backend split (PLAN.md §4.2, §7). */
export const ACCESS_ROUTE_OWNER = 'backend' as const;

export const ACCESS_ROUTES_META = [
  { method: 'GET', path: '/api/access/capabilities', owner: ACCESS_ROUTE_OWNER },
  { method: 'GET', path: '/api/access', owner: ACCESS_ROUTE_OWNER },
  { method: 'GET', path: '/api/access/users', owner: ACCESS_ROUTE_OWNER },
  { method: 'POST', path: '/api/access/users', owner: ACCESS_ROUTE_OWNER },
  { method: 'PATCH', path: '/api/access/users/:uid', owner: ACCESS_ROUTE_OWNER },
  { method: 'DELETE', path: '/api/access/users/:uid', owner: ACCESS_ROUTE_OWNER },
  { method: 'GET', path: '/api/access/grants', owner: ACCESS_ROUTE_OWNER },
  { method: 'PUT', path: '/api/access/grants', owner: ACCESS_ROUTE_OWNER },
  { method: 'DELETE', path: '/api/access/grants', owner: ACCESS_ROUTE_OWNER },
  { method: 'GET', path: '/api/access/tags', owner: ACCESS_ROUTE_OWNER },
  { method: 'PUT', path: '/api/access/tags', owner: ACCESS_ROUTE_OWNER },
  { method: 'DELETE', path: '/api/access/tags', owner: ACCESS_ROUTE_OWNER },
  { method: 'GET', path: '/api/access/pair-requests', owner: ACCESS_ROUTE_OWNER },
  { method: 'POST', path: '/api/access/pair-requests/:rid/approve', owner: ACCESS_ROUTE_OWNER },
  { method: 'DELETE', path: '/api/access/pair-requests/:rid', owner: ACCESS_ROUTE_OWNER },
] as const;

export interface AccessRoutesDeps {
  access: Access;
  pages: Pages;
  machines?: Machines;
  pluginIds?: () => readonly string[];
}

const levelEnum = z.enum(LEVELS);
const resourceKindEnum = z.enum(RESOURCE_KINDS);

const createUserSchema = z.object({
  id: z.string().min(1).max(128),
  name: z.string().max(128).optional(),
  defaultLevel: levelEnum.nullable().optional(),
  disabled: z.boolean().optional(),
});

const updateUserSchema = z.object({
  name: z.string().min(1).max(128).optional(),
  defaultLevel: levelEnum.nullable().optional(),
  disabled: z.boolean().optional(),
});

const setGrantSchema = z.object({
  subject: z.string().min(1).max(128),
  tag: z.string().min(1).max(512),
  level: levelEnum,
});

const setTagsSchema = z.object({
  kind: resourceKindEnum,
  resourceId: z.string().min(1).max(256),
  tags: z.array(z.string().min(1).max(64)).max(32),
});

const approvePairSchema = z.object({
  user: z.string().min(1).max(128),
});

function requireAdmin(c: Ctx): void {
  if (!atLeast(c.var.hubLevel, 'admin')) throw forbidden();
}

/** Registers /api/access/* routes on http and wires live change notifications
 * to pages. Returns a cleanup function that unsubscribes from access changes. */
export function accessRoutes(http: Http, deps: AccessRoutesDeps): () => void {
  const { app } = http;
  const { access, pages, machines, pluginIds } = deps;

  // Caller capability query (available to any authenticated user).
  app.get('/api/access/capabilities', (c) => {
    const machineParam = c.req.query('machine')?.trim();
    const tagsParam = c.req.query('tags')?.trim();
    const requestedTags = tagsParam
      ? tagsParam
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined;
    const knownMachines = machines ? machines.states().map((m) => m.id) : [];
    const machineIds = machineParam ? (knownMachines.includes(machineParam) ? [machineParam] : [machineParam]) : knownMachines;
    return c.json(
      access.capabilitiesFor(c.var.who, c.var.client, {
        deviceClass: c.var.deviceClass,
        machineIds,
        pluginIds: pluginIds?.() ?? [],
        requestedTags,
      }),
    );
  });

  // Full management snapshot (admin-only).
  app.get('/api/access', (c) => {
    requireAdmin(c);
    return c.json({
      rev: access.rev,
      readOnly: access.readOnly,
      users: access.listUsers(),
      grants: access.listGrants(),
      resourceTags: access.listResourceTags(),
      pendingPairRequests: access.listPendingPairRequests(),
      limits: {
        maxPendingPairRequests: MAX_PENDING_PAIR_REQUESTS,
        pairRequestTtlMs: PAIR_REQUEST_TTL_MS,
      },
    });
  });

  // ---- Users ----

  app.get('/api/access/users', (c) => {
    requireAdmin(c);
    return c.json({ rev: access.rev, users: access.listUsers() });
  });

  app.post(
    '/api/access/users',
    http.mutating('access.user_create', {}, 'admin'),
    jsonBody(createUserSchema, { code: 'invalid', limit: 8 << 10 }),
    (c) => {
      const body = c.req.valid('json');
      const user = access.createUser(body);
      Object.assign(c.var.audit, { target_user: user.id, default_level: user.defaultLevel, disabled: user.disabled });
      return c.json({ rev: access.rev, user }, 201);
    },
  );

  app.patch(
    '/api/access/users/:uid',
    http.mutating('access.user_update', {}, 'admin'),
    jsonBody(updateUserSchema, { code: 'invalid', limit: 8 << 10 }),
    (c) => {
      const uid = c.req.param('uid') ?? '';
      const body = c.req.valid('json');
      const user = access.updateUser(uid, body);
      Object.assign(c.var.audit, { target_user: user.id, default_level: user.defaultLevel, disabled: user.disabled });
      return c.json({ rev: access.rev, user });
    },
  );

  app.delete('/api/access/users/:uid', http.mutating('access.user_delete', {}, 'admin'), (c) => {
    const uid = c.req.param('uid') ?? '';
    const keepGrants = c.req.query('keepGrants') === '1';
    access.deleteUser(uid, { removeGrants: !keepGrants });
    Object.assign(c.var.audit, { target_user: uid, remove_grants: !keepGrants });
    return c.json({ rev: access.rev, deleted: uid });
  });

  // ---- Grants ----

  app.get('/api/access/grants', (c) => {
    requireAdmin(c);
    return c.json({ rev: access.rev, grants: access.listGrants() });
  });

  app.put(
    '/api/access/grants',
    http.mutating('access.grant_set', {}, 'admin'),
    jsonBody(setGrantSchema, { code: 'invalid', limit: 8 << 10 }),
    (c) => {
      const body = c.req.valid('json');
      const grant = access.setGrant(body);
      Object.assign(c.var.audit, { subject: grant.subject, tag: grant.tag, level: grant.level });
      return c.json({ rev: access.rev, grant, grants: access.listGrants() });
    },
  );

  app.delete('/api/access/grants', http.mutating('access.grant_delete', {}, 'admin'), (c) => {
    const subject = c.req.query('subject') ?? '';
    const tag = c.req.query('tag') ?? '';
    if (!subject || !tag) throw new Fail('invalid', 400, 'subject and tag query parameters are required');
    access.deleteGrant(subject, tag);
    Object.assign(c.var.audit, { subject, tag });
    return c.json({ rev: access.rev, deleted: { subject, tag }, grants: access.listGrants() });
  });

  // ---- Resource Tags ----

  app.get('/api/access/tags', (c) => {
    requireAdmin(c);
    const kindParam = c.req.query('kind')?.trim();
    const resourceId = c.req.query('resourceId')?.trim() || undefined;
    let kind: ResourceKind | undefined;
    if (kindParam) {
      if (!isResourceKind(kindParam)) throw new Fail('invalid', 400, 'invalid resource kind');
      kind = kindParam;
    }
    return c.json({ rev: access.rev, resourceTags: access.listResourceTags({ kind, resourceId }) });
  });

  app.put(
    '/api/access/tags',
    http.mutating('access.tags_set', {}, 'admin'),
    jsonBody(setTagsSchema, { code: 'invalid', limit: 16 << 10 }),
    (c) => {
      const body = c.req.valid('json');
      const tags = access.setResourceTags(body.kind, body.resourceId, body.tags);
      Object.assign(c.var.audit, { kind: body.kind, resource_id: body.resourceId, tags });
      return c.json({ rev: access.rev, kind: body.kind, resourceId: body.resourceId, tags });
    },
  );

  app.delete('/api/access/tags', http.mutating('access.tags_delete', {}, 'admin'), (c) => {
    const kind = c.req.query('kind')?.trim() ?? '';
    const resourceId = c.req.query('resourceId')?.trim() ?? '';
    const tag = c.req.query('tag')?.trim() || undefined;
    if (!isResourceKind(kind) || !resourceId) throw new Fail('invalid', 400, 'kind and resourceId query parameters are required');
    access.deleteResourceTags(kind, resourceId, tag);
    Object.assign(c.var.audit, { kind, resource_id: resourceId, ...(tag ? { tag } : {}) });
    return c.json({ rev: access.rev, kind, resourceId, ...(tag ? { tag } : {}) });
  });

  // ---- Pending Pairing Requests ----

  app.get('/api/access/pair-requests', (c) => {
    requireAdmin(c);
    return c.json({ rev: access.rev, requests: access.listPendingPairRequests() });
  });

  app.post(
    '/api/access/pair-requests/:rid/approve',
    http.mutating('access.pair_approve', {}, 'admin'),
    jsonBody(approvePairSchema, { code: 'invalid', limit: 4 << 10 }),
    async (c) => {
      const rid = c.req.param('rid') ?? '';
      const { user } = c.req.valid('json');
      const approved = await access.approvePairRequest(rid, user);
      Object.assign(c.var.audit, {
        request_id: approved.requestId,
        target_user: approved.userId,
        device_class: approved.deviceClass,
      });
      return c.json({ rev: access.rev, approved });
    },
  );

  app.delete('/api/access/pair-requests/:rid', http.mutating('access.pair_reject', {}, 'admin'), (c) => {
    const rid = c.req.param('rid') ?? '';
    access.rejectPairRequest(rid);
    Object.assign(c.var.audit, { request_id: rid });
    return c.json({ rev: access.rev, rejected: rid });
  });

  return access.onChange((ev) => {
    pages.reconcileAccess(access, ev);
  });
}
