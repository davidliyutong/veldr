// The hub's remote publishing over HTTP (backend-owned; docs/reference.md,
// docs/features/46-remote-mode.md):
//
//   GET    /api/remote                       RemoteStatus: SSH, WSS, pairing, Cloud (admin)
//   POST   /api/remote/cloud/login           start Cloud device-code login (admin, audited)
//   DELETE /api/remote/cloud/login           cancel pending device-code login (admin, audited)
//   POST   /api/remote/cloud/logout          sign out of Cloud & stop publishing (admin, audited)
//   POST   /api/remote/cloud/pair            start Cloud QR pairing session (admin, audited)
//   GET    /api/remote/cloud/pair/:sid       poll Cloud QR pairing session & device fingerprint (admin)
//   POST   /api/remote/cloud/pair/:sid/confirm  confirm claimed Cloud QR pairing (admin, audited)
//
// Its settings are the `remote.*` ones (/api/backend/settings, admin only);
// a change is pushed on /ws as {t: 'access', kind: 'remote'}.
import { z } from 'zod';
import { DEVICE_CLASSES, requireAdmin } from '../access/index.ts';
import { Fail } from '../fail.ts';
import { readBody, routeMeta, type Http } from '../http/app.ts';
import type { Ctx } from '../http/env.ts';
import type { HubCloudActions } from './cloud.ts';
import type { RemoteStatus } from './remote-types.ts';

export interface RemoteRoutesDeps {
  /** The publisher's status; a hub that publishes nothing has none. */
  status?: () => RemoteStatus;
  /** Cloud connectivity & QR pairing actions. */
  cloud?: HubCloudActions;
}

const cloudPairStartSchema = z.object({
  user: z.string().min(1).max(128).optional(),
  deviceClass: z.enum(DEVICE_CLASSES).optional(),
});

const cloudPairConfirmSchema = z.object({
  user: z.string().min(1).max(128).optional(),
  deviceClass: z.enum(DEVICE_CLASSES).optional(),
  expectedDevicePubkey: z.string().min(1).max(256).optional(),
});

function requireCloud(deps: RemoteRoutesDeps): HubCloudActions {
  if (!deps.cloud) throw new Fail('not_found', 404, 'this hub publishes no remote endpoints');
  return deps.cloud;
}

/** Parses an optional JSON object body (empty body -> `{}`) and validates against schema. */
async function parseOptionalJson<S extends z.ZodType>(c: Ctx, schema: S, limit = 8 << 10): Promise<z.output<S>> {
  const bytes = await readBody(c.req.raw, limit);
  let raw: unknown = {};
  if (bytes.byteLength > 0) {
    const text = Buffer.from(bytes).toString('utf8').trim();
    if (text.length > 0) {
      try {
        raw = JSON.parse(text);
      } catch (e) {
        throw new Fail('invalid', 400, `invalid JSON: ${(e as Error).message}`);
      }
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new Fail('invalid', 400, parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
  }
  return parsed.data;
}

/** Registers /api/remote and /api/remote/cloud/* on http. */
export function remoteRoutes(http: Http, deps: RemoteRoutesDeps): void {
  const { app } = http;
  const meta = routeMeta({ owner: 'backend', operation: 'access' });

  app.get('/api/remote', meta, (c) => {
    requireAdmin(c);
    if (!deps.status) throw new Fail('not_found', 404, 'this hub publishes no remote endpoints');
    return c.json(deps.status());
  });

  app.post('/api/remote/cloud/login', meta, http.mutating('remote.cloud_login', {}, 'admin'), async (c) => {
    const pending = await requireCloud(deps).startLogin();
    return c.json(pending);
  });

  app.delete('/api/remote/cloud/login', meta, http.mutating('remote.cloud_login_cancel', {}, 'admin'), (c) => {
    requireCloud(deps).cancelLogin();
    return c.json({ ok: true });
  });

  app.post('/api/remote/cloud/logout', meta, http.mutating('remote.cloud_logout', {}, 'admin'), async (c) => {
    await requireCloud(deps).logout();
    return c.json({ ok: true });
  });

  app.post('/api/remote/cloud/pair', meta, http.mutating('remote.cloud_pair_start', {}, 'admin'), async (c) => {
    const body = await parseOptionalJson(c, cloudPairStartSchema);
    const created = await requireCloud(deps).startCloudPair(body);
    Object.assign(c.var.audit, {
      session_id: created.sessionId,
      ...(body.user ? { target_user: body.user } : {}),
      ...(body.deviceClass ? { device_class: body.deviceClass } : {}),
    });
    return c.json(created, 201);
  });

  app.get('/api/remote/cloud/pair/:sid', meta, async (c) => {
    requireAdmin(c);
    const sid = c.req.param('sid') ?? '';
    return c.json(await requireCloud(deps).getCloudPair(sid));
  });

  app.post('/api/remote/cloud/pair/:sid/confirm', meta, http.mutating('remote.cloud_pair_confirm', {}, 'admin'), async (c) => {
    const sid = c.req.param('sid') ?? '';
    const body = await parseOptionalJson(c, cloudPairConfirmSchema);
    const confirmed = await requireCloud(deps).confirmCloudPair(sid, {
      ...body,
      confirmedBy: c.var.who.user ?? c.var.client,
    });
    Object.assign(c.var.audit, {
      session_id: sid,
      device: confirmed.device.id,
      target_user: confirmed.device.user,
      device_class: confirmed.device.deviceClass,
    });
    return c.json(confirmed);
  });
}
