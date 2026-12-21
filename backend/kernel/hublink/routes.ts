// The hub's remote publishing over HTTP (backend-owned; docs/reference.md,
// docs/features/46-remote-mode.md):
// Its settings are the `remote.*` ones (/api/backend/settings);
// a change is pushed on /ws as {t: 'access', kind: 'remote'}.
import { z } from 'zod';
import { DEVICE_CLASSES } from '../access/index.ts';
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
  deviceClass: z.enum(DEVICE_CLASSES).optional(),
});

const cloudPairConfirmSchema = z.object({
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
  const managed = () => deps.status?.().headless === false;
  const shell = (c: Ctx) => c.env.desktop && !c.req.raw.headers.has('origin');
  const meta = routeMeta({ owner: 'backend', operation: 'access' });

  app.get('/api/remote', meta, (c) => {
    if (!deps.status) throw new Fail('not_found', 404, 'this hub publishes no remote endpoints');
    return c.json(deps.status());
  });

  app.post('/api/remote/cloud/bind', meta, http.mutating('remote.cloud_login'), async (c) => {
    if (!shell(c) || !managed()) throw new Fail('forbidden', 403);
    const grant = await parseOptionalJson(
      c,
      z.strictObject({
        url: z.string().min(1),
        user: z.strictObject({
          id: z.string().min(1),
          username: z.string().min(1),
          email: z.string().nullable(),
          displayName: z.string().nullable(),
        }),
        registration: z.string().min(1),
        registrationId: z.string().min(1),
        savedAt: z.number(),
      }),
    );
    await requireCloud(deps).bindDesktop(grant, c.req.raw.signal);
    return c.json({ ok: true });
  });

  app.post('/api/remote/cloud/login', meta, http.mutating('remote.cloud_login'), async (c) => {
    if (managed()) throw new Fail('forbidden', 403);
    const pending = await requireCloud(deps).startLogin();
    return c.json(pending);
  });

  app.delete('/api/remote/cloud/login', meta, http.mutating('remote.cloud_login_cancel'), (c) => {
    requireCloud(deps).cancelLogin();
    return c.json({ ok: true });
  });

  app.post('/api/remote/cloud/logout', meta, http.mutating('remote.cloud_logout'), async (c) => {
    if (managed() && !shell(c)) throw new Fail('forbidden', 403);
    await requireCloud(deps).logout();
    return c.json({ ok: true });
  });

  app.delete('/api/remote/cloud/pairing', meta, http.mutating('device.revoke'), async (c) => {
    if (c.env.desktop || !c.env.deviceId) throw new Fail('forbidden', 403);
    const { deviceId, pairingId } = await parseOptionalJson(
      c,
      z.strictObject({ deviceId: z.string().min(1).max(128), pairingId: z.string().min(1).max(128) }),
    );
    c.var.audit.device = c.env.deviceId;
    await requireCloud(deps).revokeSelf(c.env.deviceId, deviceId, pairingId);
    return c.json({ ok: true });
  });

  app.post('/api/remote/cloud/window', meta, http.mutating('remote.cloud_pair_start'), async (c) =>
    c.json(await requireCloud(deps).openWindow(), 201),
  );
  app.get('/api/remote/cloud/window/:id', meta, async (c) => c.json(await requireCloud(deps).readWindow(c.req.param('id')!)));
  app.delete('/api/remote/cloud/window/:id', meta, http.mutating('remote.cloud_pair_cancel'), async (c) => {
    await requireCloud(deps).closeWindow(c.req.param('id')!);
    return c.json({ ok: true });
  });
  app.post('/api/remote/cloud/window/:id', meta, http.mutating('remote.cloud_pair_confirm'), async (c) => {
    const input = await parseOptionalJson(
      c,
      z.strictObject({ sessionId: z.string().min(1).max(128), devicePubkey: z.string().min(1).max(256), approve: z.boolean() }),
    );
    await requireCloud(deps).decideWindow(c.req.param('id')!, input.sessionId, input.devicePubkey, input.approve);
    return c.json({ ok: true });
  });

  app.post('/api/remote/cloud/pair', meta, http.mutating('remote.cloud_pair_start'), async (c) => {
    const body = await parseOptionalJson(c, cloudPairStartSchema);
    const created = await requireCloud(deps).startCloudPair(body);
    Object.assign(c.var.audit, {
      session_id: created.sessionId,
      ...(body.deviceClass ? { device_class: body.deviceClass } : {}),
    });
    return c.json(created, 201);
  });

  app.get('/api/remote/cloud/pair/:sid', meta, async (c) => {
    const sid = c.req.param('sid') ?? '';
    return c.json(await requireCloud(deps).getCloudPair(sid));
  });

  app.post('/api/remote/cloud/pair/:sid/confirm', meta, http.mutating('remote.cloud_pair_confirm'), async (c) => {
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
