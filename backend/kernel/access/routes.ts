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
//   GET    /api/access/pair-codes             list pairing codes, live and recently decided (admin)
//   POST   /api/access/pair-codes             issue a pairing code with its offer (admin, audited)
//   GET    /api/access/pair-codes/:cid        one pairing code (admin)
//   POST   /api/access/pair-codes/:cid/approve  approve a code's claim: pairs the device (admin, audited)
//   DELETE /api/access/pair-codes/:cid        cancel an unclaimed code, reject a claimed one (admin, audited)
//
// Every mutation takes effect immediately without restart and notifies open
// /ws pages via Pages.reconcileAccess so revocations and level changes apply live.
import { z } from 'zod';
import { normalizePairingCode, PairingErrorCode } from '#shared/proto/hublink/pairing.ts';
import {
  cleanHubName,
  encodePairingOffer,
  PAIRING_OFFER_TYPE,
  PAIRING_OFFER_VERSION,
  type PairingOffer,
} from '#shared/proto/pairing/offer.ts';
import type { HubIdentity } from '../devices/identity.ts';
import { Fail } from '../fail.ts';
import { hubName } from '../hublink/hubname.ts';
import type { OfferEndpoints } from '../hublink/remote-types.ts';
import { jsonBody, routeMeta, type Http } from '../http/app.ts';
import type { Machines } from '../machines/manager.ts';
import type { Pages } from '../pages.ts';
import {
  ANY,
  DEVICE_CLASSES,
  isResourceKind,
  LEVELS,
  MAX_LIVE_PAIR_CODES,
  MAX_PENDING_PAIR_REQUESTS,
  OWNER_USER,
  PAIR_CODE_APPROVAL_MS,
  PAIR_CODE_TTL_MS,
  PAIR_REQUEST_TTL_MS,
  requireAdmin,
  RESOURCE_KINDS,
  type Access,
  type CallerCapabilities,
  type DeviceClass,
  type PairCodeView,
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
  { method: 'GET', path: '/api/access/pair-codes', owner: ACCESS_ROUTE_OWNER },
  { method: 'POST', path: '/api/access/pair-codes', owner: ACCESS_ROUTE_OWNER },
  { method: 'GET', path: '/api/access/pair-codes/:cid', owner: ACCESS_ROUTE_OWNER },
  { method: 'POST', path: '/api/access/pair-codes/:cid/approve', owner: ACCESS_ROUTE_OWNER },
  { method: 'DELETE', path: '/api/access/pair-codes/:cid', owner: ACCESS_ROUTE_OWNER },
] as const;

export interface AccessRoutesDeps {
  access: Access;
  pages: Pages;
  machines?: Machines;
  pluginIds?: () => readonly string[];
  /** The hub's identity, which pairing offers name. */
  identity?: HubIdentity;
  /** Where pairing offers say the hub is reached (kernel/hublink/publisher.ts);
   * none: the hub is not published and issues no pairing codes. */
  offerEndpoints?: () => OfferEndpoints;
  /** The hub's name in pairing offers (default: the computer's,
   * kernel/hublink/hubname.ts). */
  hubName?: () => string;
}

/** offer in its text form, without what of its SSH target the offer's
 * format refuses (an account or host name it does not take), or without
 * the SSH target, before giving up. */
function encodeOffer(offer: PairingOffer): string {
  const tries: PairingOffer[] = [offer];
  if (offer.ssh) {
    const { user: _user, host: _host, ...rest } = offer.ssh;
    tries.push({ ...offer, ssh: rest });
    const { ssh: _ssh, ...noSsh } = offer;
    if (offer.wss) tries.push(noSsh);
  }
  let last: unknown;
  for (const t of tries) {
    try {
      return encodePairingOffer(t);
    } catch (e) {
      last = e;
    }
  }
  throw new Fail(PairingErrorCode.RemoteNotPublished, 409, `the hub's endpoints cannot be offered: ${(last as Error).message}`);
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

const issuePairCodeSchema = z.object({
  user: z.string().min(1).max(128).default(OWNER_USER),
  deviceClass: z.enum(DEVICE_CLASSES),
});

/** The capabilities as their caller may read them: of the machines it holds
 * a level on (the machines it may know of, as GET /api/machines lists them),
 * and of named, which it asked about by its id. */
export function knownCapabilities(caps: CallerCapabilities, named?: string): CallerCapabilities {
  const machines = Object.fromEntries(Object.entries(caps.machines).filter(([id, cap]) => cap.level !== null || id === named));
  return { ...caps, machines };
}

/** Registers /api/access/* routes on http and wires live change notifications
 * to pages. Returns a cleanup function that unsubscribes from access changes. */
export function accessRoutes(http: Http, deps: AccessRoutesDeps): () => void {
  const { app } = http;
  const { access, pages, machines, pluginIds, identity, offerEndpoints } = deps;
  const accessMeta = routeMeta({ owner: ACCESS_ROUTE_OWNER, operation: 'access' });

  // Caller capability query (available to any authenticated user).
  app.get('/api/access/capabilities', routeMeta({ owner: ACCESS_ROUTE_OWNER, operation: 'hub', isBootstrapRead: true }), (c) => {
    const machineParam = c.req.query('machine')?.trim();
    const tagsParam = c.req.query('tags')?.trim();
    const requestedTags = tagsParam
      ? tagsParam
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : undefined;
    const knownMachines = machines ? machines.states().map((m) => m.id) : [];
    const machineIds = machineParam ? [machineParam] : knownMachines;
    return c.json(
      knownCapabilities(
        access.capabilitiesFor(c.var.who, c.var.client, {
          deviceClass: c.var.deviceClass,
          machineIds,
          pluginIds: pluginIds?.() ?? [],
          requestedTags,
        }),
        machineParam,
      ),
    );
  });

  // Full management snapshot (admin-only).
  app.get('/api/access', accessMeta, (c) => {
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

  app.get('/api/access/users', accessMeta, (c) => {
    requireAdmin(c);
    return c.json({ rev: access.rev, users: access.listUsers() });
  });

  app.post(
    '/api/access/users',
    accessMeta,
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
    accessMeta,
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

  app.delete('/api/access/users/:uid', accessMeta, http.mutating('access.user_delete', {}, 'admin'), (c) => {
    const uid = c.req.param('uid') ?? '';
    const keepGrants = c.req.query('keepGrants') === '1';
    access.deleteUser(uid, { removeGrants: !keepGrants });
    Object.assign(c.var.audit, { target_user: uid, remove_grants: !keepGrants });
    return c.json({ rev: access.rev, deleted: uid });
  });

  // ---- Grants ----

  app.get('/api/access/grants', accessMeta, (c) => {
    requireAdmin(c);
    return c.json({ rev: access.rev, grants: access.listGrants() });
  });

  app.put(
    '/api/access/grants',
    accessMeta,
    http.mutating('access.grant_set', {}, 'admin'),
    jsonBody(setGrantSchema, { code: 'invalid', limit: 8 << 10 }),
    (c) => {
      const body = c.req.valid('json');
      const grant = access.setGrant(body);
      Object.assign(c.var.audit, { subject: grant.subject, tag: grant.tag, level: grant.level });
      return c.json({ rev: access.rev, grant, grants: access.listGrants() });
    },
  );

  app.delete('/api/access/grants', accessMeta, http.mutating('access.grant_delete', {}, 'admin'), (c) => {
    const subject = c.req.query('subject') ?? '';
    const tag = c.req.query('tag') ?? '';
    if (!subject || !tag) throw new Fail('invalid', 400, 'subject and tag query parameters are required');
    access.deleteGrant(subject, tag);
    Object.assign(c.var.audit, { subject, tag });
    return c.json({ rev: access.rev, deleted: { subject, tag }, grants: access.listGrants() });
  });

  // ---- Resource Tags ----

  app.get('/api/access/tags', accessMeta, (c) => {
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
    accessMeta,
    http.mutating('access.tags_set', {}, 'admin'),
    jsonBody(setTagsSchema, { code: 'invalid', limit: 16 << 10 }),
    (c) => {
      const body = c.req.valid('json');
      const tags = access.setResourceTags(body.kind, body.resourceId, body.tags);
      Object.assign(c.var.audit, { kind: body.kind, resource_id: body.resourceId, tags });
      return c.json({ rev: access.rev, kind: body.kind, resourceId: body.resourceId, tags });
    },
  );

  app.delete('/api/access/tags', accessMeta, http.mutating('access.tags_delete', {}, 'admin'), (c) => {
    const kind = c.req.query('kind')?.trim() ?? '';
    const resourceId = c.req.query('resourceId')?.trim() ?? '';
    const tag = c.req.query('tag')?.trim() || undefined;
    if (!isResourceKind(kind) || !resourceId) throw new Fail('invalid', 400, 'kind and resourceId query parameters are required');
    access.deleteResourceTags(kind, resourceId, tag);
    Object.assign(c.var.audit, { kind, resource_id: resourceId, ...(tag ? { tag } : {}) });
    return c.json({ rev: access.rev, kind, resourceId, ...(tag ? { tag } : {}) });
  });

  // ---- Pending Pairing Requests ----

  app.get('/api/access/pair-requests', accessMeta, (c) => {
    requireAdmin(c);
    return c.json({ rev: access.rev, requests: access.listPendingPairRequests() });
  });

  app.post(
    '/api/access/pair-requests/:rid/approve',
    accessMeta,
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

  app.delete('/api/access/pair-requests/:rid', accessMeta, http.mutating('access.pair_reject', {}, 'admin'), (c) => {
    const rid = c.req.param('rid') ?? '';
    access.rejectPairRequest(rid);
    Object.assign(c.var.audit, { request_id: rid });
    return c.json({ rev: access.rev, rejected: rid });
  });

  // ---- One-time pairing codes ----

  const codeLimits = () => {
    const lockedUntil = access.pairCodes.lockedUntil();
    return {
      max: MAX_LIVE_PAIR_CODES,
      ttlMs: PAIR_CODE_TTL_MS,
      approvalMs: PAIR_CODE_APPROVAL_MS,
      ...(lockedUntil !== undefined ? { lockedUntil } : {}),
    };
  };

  /** Pairing code cid, or not_found. */
  const codeOf = (cid: string): PairCodeView => {
    const code = access.pairCodes.get(cid);
    if (!code) throw new Fail('not_found', 404, `pairing code ${cid} not found`);
    return code;
  };

  app.get('/api/access/pair-codes', accessMeta, (c) => {
    requireAdmin(c);
    return c.json({ rev: access.rev, codes: access.pairCodes.list(), limits: codeLimits() });
  });

  app.post(
    '/api/access/pair-codes',
    accessMeta,
    http.mutating('access.pair_code_issue', {}, 'admin'),
    jsonBody(issuePairCodeSchema, { code: 'invalid', limit: 4 << 10 }),
    (c) => {
      const { user, deviceClass } = c.req.valid('json');
      const cls: DeviceClass = deviceClass;
      // A phone reaches the hub over WSS only; a desktop app over WSS or SSH.
      const endpoints = offerEndpoints?.() ?? {};
      const wss = endpoints.wss?.length ? endpoints.wss : undefined;
      const ssh = cls === 'desktop' ? endpoints.ssh : undefined;
      if (!identity || (!wss && !ssh)) {
        throw new Fail(
          PairingErrorCode.RemoteNotPublished,
          409,
          cls === 'mobile' ? 'a phone pairs over the WSS endpoint, which is off' : 'neither SSH nor the WSS endpoint is on',
        );
      }
      const issuer = c.var.who.user ?? c.var.client;
      const { view, secret } = access.issuePairCode({ user, deviceClass: cls, issuer });
      let offer: string;
      try {
        const name = deps.hubName ? cleanHubName(deps.hubName()) : hubName('');
        offer = encodeOffer({
          v: PAIRING_OFFER_VERSION,
          t: PAIRING_OFFER_TYPE,
          hub: identity.hubId,
          key: Buffer.from(identity.staticKeyPair.publicKey).toString('base64url'),
          ...(name ? { name } : {}),
          code: normalizePairingCode(secret),
          exp: view.expiresAt,
          cls,
          ...(wss ? { wss } : {}),
          ...(ssh ? { ssh } : {}),
        });
      } catch (e) {
        access.cancelPairCode(view.id);
        throw e;
      }
      // What the device will be allowed: its user's level on the hub, and
      // whether that is admin by the grant of every user (`*` on `*`).
      const level = access.levelOf({ user: view.user }, 'remote', []) ?? null;
      const defaultGrant = access.listGrants().some((g) => g.subject === ANY && g.tag === ANY && g.level === 'admin');
      Object.assign(c.var.audit, { code_id: view.id, target_user: view.user, device_class: view.deviceClass });
      return c.json(
        {
          rev: access.rev,
          code: view,
          secret,
          offer,
          level,
          defaultGrant,
        },
        201,
      );
    },
  );

  app.get('/api/access/pair-codes/:cid', accessMeta, (c) => {
    requireAdmin(c);
    return c.json({ rev: access.rev, code: codeOf(c.req.param('cid') ?? '') });
  });

  app.post('/api/access/pair-codes/:cid/approve', accessMeta, http.mutating('access.pair_code_approve', {}, 'admin'), async (c) => {
    const cid = c.req.param('cid') ?? '';
    const { approved, code } = await access.approvePairCode(cid);
    Object.assign(c.var.audit, {
      code_id: cid,
      target_user: approved.userId,
      device: approved.deviceId,
      device_class: approved.deviceClass,
      fingerprint: code.claim?.fingerprint,
    });
    return c.json({ rev: access.rev, approved, code });
  });

  app.delete('/api/access/pair-codes/:cid', accessMeta, http.mutating('access.pair_code_cancel', {}, 'admin'), (c) => {
    const cid = c.req.param('cid') ?? '';
    const code = access.cancelPairCode(cid);
    Object.assign(c.var.audit, { code_id: cid, state: code.state });
    return c.json({ rev: access.rev, code });
  });

  return access.onChange((ev) => {
    pages.reconcileAccess(access, ev);
  });
}
