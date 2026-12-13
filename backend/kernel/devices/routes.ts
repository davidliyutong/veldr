// Paired device management HTTP routes (backend-owned; PLAN.md §6.3, §6.5):
//
//   GET    /api/devices         list paired devices, the ones online, and the hub identity public key (admin)
//   DELETE /api/devices/:did    revoke & delete paired device and close active sessions (admin, audited)
//   PUT    /api/push/target     the calling phone's own push target: its Cloud routing id (mobile, audited when it changes)
//   DELETE /api/push/target     clears the calling phone's routing id (mobile, audited when it changes)
//   PUT    /api/push/presence   whether the calling phone shows its app, for the session it came over (mobile, not audited)
//
// The push routes act on the device of the hublink session the request came
// over (Peer.deviceId, from its Noise handshake), never on one a request
// names (docs/features/53-mobile-pwa.md#notifications); the presence, on that
// session itself (Peer.presence).
import { z } from 'zod';
import { requireAdmin, type Access } from '../access/index.ts';
import { Fail, forbidden } from '../fail.ts';
import { jsonBody, routeMeta, type Http } from '../http/app.ts';
import type { Ctx } from '../http/env.ts';
import {
  MAX_PAIRED_DEVICES,
  normalizePushPubkey,
  PUSH_ROUTING_ID_RE,
  type HubIdentity,
  type PairedDevice,
  type PairedDevices,
} from './index.ts';

export const DEVICES_ROUTE_OWNER = 'backend' as const;

export const DEVICES_ROUTES_META = [
  { method: 'GET', path: '/api/devices', owner: DEVICES_ROUTE_OWNER },
  { method: 'DELETE', path: '/api/devices/:did', owner: DEVICES_ROUTE_OWNER },
  { method: 'PUT', path: '/api/push/target', owner: DEVICES_ROUTE_OWNER },
  { method: 'DELETE', path: '/api/push/target', owner: DEVICES_ROUTE_OWNER },
  { method: 'PUT', path: '/api/push/presence', owner: DEVICES_ROUTE_OWNER },
] as const;

export interface DeviceRoutesDeps {
  identity: HubIdentity;
  devices: PairedDevices;
  access?: Access;
  /** The ids of the paired devices with an open hublink session. */
  online?: () => readonly string[];
}

const pushTargetSchema = z
  .object({
    routingId: z.string().regex(PUSH_ROUTING_ID_RE),
    /** The push key the phone holds for this hub: it must be the one its Cloud pairing carried. */
    pushPubkey: z.string().min(1).max(256),
  })
  .strict();

const presenceSchema = z.object({ foreground: z.boolean() }).strict();

/** The paired mobile device of the hublink session a request came over. */
function callingPhone(c: Ctx, devices: PairedDevices): PairedDevice {
  const id = c.env.desktop ? undefined : c.env.deviceId;
  const device = id ? devices.get(id) : undefined;
  if (!device) throw forbidden();
  if (c.var.deviceClass !== 'mobile' || device.deviceClass !== 'mobile') {
    throw new Fail('device_class_denied', 403, 'push targets are for mobile devices');
  }
  return device;
}

/** Registers /api/devices and /api/push/target routes on http. */
export function deviceRoutes(http: Http, deps: DeviceRoutesDeps): void {
  const { app } = http;
  const { identity, devices, access, online } = deps;
  const devicesMeta = routeMeta({ owner: DEVICES_ROUTE_OWNER, operation: 'access' });
  const pushMeta = routeMeta({ owner: DEVICES_ROUTE_OWNER, operation: 'attention', isBootstrapRead: true });

  app.get('/api/devices', devicesMeta, (c) => {
    requireAdmin(c);
    return c.json({
      hubId: identity.hubId,
      pubkey: identity.publicKeyHex,
      rev: devices.rev,
      readOnly: devices.readOnly,
      maxDevices: MAX_PAIRED_DEVICES,
      devices: devices.list(),
      online: [...(online?.() ?? [])],
    });
  });

  app.delete('/api/devices/:did', devicesMeta, http.mutating('device.revoke', {}, 'admin'), (c) => {
    const did = c.req.param('did') ?? '';
    const { device, disconnected } = devices.revoke(did);
    Object.assign(c.var.audit, {
      device: device.id,
      subject: device.user,
      device_class: device.deviceClass,
      disconnected,
      via: 'http',
    });
    access?.notify('devices');
    return c.json({
      rev: devices.rev,
      revoked: device.id,
      disconnected,
    });
  });

  // Any paired phone that may read the hub sets its own target: what it is
  // told of is still only what its user may view (kernel/devices/push.ts).
  app.put(
    '/api/push/target',
    pushMeta,
    http.mutating('device.push', { state: 'set' }, 'view'),
    jsonBody(pushTargetSchema, { limit: 4096 }),
    (c) => {
      const device = callingPhone(c, devices);
      c.var.audit.device = device.id;
      const { routingId, pushPubkey } = c.req.valid('json');
      const held = devices.pushOf(device.id);
      if (!held) throw new Fail('push_unavailable', 409, 'this device has no push key: pair it through the Cloud');
      // The key comes over the device's own Noise session here and from the
      // Cloud at pairing: both must agree, so a Cloud cannot substitute its own.
      if (normalizePushPubkey(pushPubkey) !== held.pushPubkey) {
        throw new Fail('push_key_mismatch', 409, 'the push key differs from the one this device paired with');
      }
      const push = devices.setPushRoute(device.id, routingId);
      // The phone reports its target on every connection: only a change is audited.
      if (push.routingId === held.routingId && push.enabled === held.enabled) c.set('unchanged', true);
      return c.json({ enabled: push.enabled });
    },
  );

  app.delete('/api/push/target', pushMeta, http.mutating('device.push', { state: 'cleared' }, 'view'), (c) => {
    const device = callingPhone(c, devices);
    c.var.audit.device = device.id;
    const held = devices.pushOf(device.id);
    if (held && (held.routingId !== null || held.enabled)) devices.setPushRoute(device.id, null);
    else c.set('unchanged', true);
    return c.json({ enabled: false });
  });

  // The phone's page shown or hidden (another app in front, the phone
  // locked): a state of the session it came over, in memory and gone with
  // it, which decides whether the phone's notifications are held back
  // (kernel/devices/push.ts). Reported at every change, it writes nothing
  // that stays and is not audited.
  app.put('/api/push/presence', pushMeta, jsonBody(presenceSchema, { limit: 256 }), (c) => {
    callingPhone(c, devices);
    const set = c.env.presence;
    if (!set) throw forbidden();
    const { foreground } = c.req.valid('json');
    set(foreground);
    return c.json({ foreground });
  });
}
