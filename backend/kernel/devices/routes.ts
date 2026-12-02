// Paired device management HTTP routes (backend-owned; PLAN.md §6.3, §6.5):
//
//   GET    /api/devices         list paired devices, the ones online, and the hub identity public key (admin)
//   DELETE /api/devices/:did    revoke & delete paired device and close active sessions (admin, audited)
import { atLeast } from '../access/index.ts';
import { forbidden } from '../fail.ts';
import type { Http } from '../http/app.ts';
import type { Ctx } from '../http/env.ts';
import { MAX_PAIRED_DEVICES, type HubIdentity, type PairedDevices } from './index.ts';

export const DEVICES_ROUTE_OWNER = 'backend' as const;

export const DEVICES_ROUTES_META = [
  { method: 'GET', path: '/api/devices', owner: DEVICES_ROUTE_OWNER },
  { method: 'DELETE', path: '/api/devices/:did', owner: DEVICES_ROUTE_OWNER },
] as const;

export interface DeviceRoutesDeps {
  identity: HubIdentity;
  devices: PairedDevices;
  /** The ids of the paired devices with an open hublink session. */
  online?: () => readonly string[];
}

function requireAdmin(c: Ctx): void {
  if (!atLeast(c.var.hubLevel, 'admin')) throw forbidden();
}

/** Registers /api/devices routes on http. */
export function deviceRoutes(http: Http, deps: DeviceRoutesDeps): void {
  const { app } = http;
  const { identity, devices, online } = deps;

  app.get('/api/devices', (c) => {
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

  app.delete('/api/devices/:did', http.mutating('device.revoke', {}, 'admin'), (c) => {
    const did = c.req.param('did') ?? '';
    const { device, disconnected } = devices.revoke(did);
    Object.assign(c.var.audit, {
      device: device.id,
      subject: device.user,
      device_class: device.deviceClass,
      disconnected,
      via: 'http',
    });
    return c.json({
      rev: devices.rev,
      revoked: device.id,
      disconnected,
    });
  });
}
