// Local `client.sock` paths (Doc 40 runtime directory) and `socket-owner`
// command handling strictly scoped to `pair` and `devices` (PLAN.md §6.3, §6.5, §7).
import { join } from 'node:path';
import { z } from 'zod';
import { dirsFor, dirsOf } from '#shared/host/hostdirs.ts';
import { canUseSocketOwner, connectSocket } from '#shared/proto/hublink/socket.ts';
import { DEVICE_CLASSES, type Access, type DeviceClass } from '../access/index.ts';
import type { Audit } from '../audit.ts';
import { ensureOwnerRecovery, type HubIdentity, type PairedDevice, type PairedDevices } from '../devices/index.ts';
import { failOf } from '../fail.ts';

/** Socket filename inside the Doc 40 runtime directory (11 bytes, matching SOCKET_NAME_BYTES). */
export const CLIENT_SOCK = 'client.sock';

export const MAX_SOCKET_OWNER_BYTES = 16 * 1024;

/** Path to `client.sock` for instance in this host's Doc 40 runtime directory. */
export function clientSocketPath(instance = ''): string {
  return join(dirsFor(instance).run, CLIENT_SOCK);
}

/** Path to `client.sock` for an explicit namespace base directory. */
export function clientSocketPathForBase(baseDir: string): string {
  return join(dirsOf(baseDir).run, CLIENT_SOCK);
}

export type SocketOwnerRequest =
  | {
      op: 'pair';
      pubkey: string;
      name: string;
      user?: string;
      deviceClass?: DeviceClass;
    }
  | {
      op: 'devices';
      action: 'list';
    }
  | {
      op: 'devices';
      action: 'revoke';
      id: string;
    };

export type SocketOwnerResponse =
  | {
      ok: true;
      hubId: string;
      pubkey: string;
      device?: PairedDevice;
      devices?: PairedDevice[];
      revoked?: string;
      disconnected?: number;
    }
  | {
      ok: false;
      error: string;
      message: string;
    };

const pairReqSchema = z.object({
  op: z.literal('pair'),
  pubkey: z.string().min(1).max(256),
  name: z.string().min(1).max(128),
  user: z.string().min(1).max(128).optional(),
  deviceClass: z.enum(DEVICE_CLASSES).optional(),
});

const devicesReqSchema = z.discriminatedUnion('action', [
  z.object({ op: z.literal('devices'), action: z.literal('list') }),
  z.object({ op: z.literal('devices'), action: z.literal('revoke'), id: z.string().min(1).max(128) }),
]);

export interface SocketOwnerHandlerDeps {
  identity: HubIdentity;
  devices: PairedDevices;
  access: Access;
  audit: Audit;
  /** Must be false for any valid socket-owner request (defense-in-depth check). */
  relayed: boolean;
}

/** Executes a single `socket-owner` control command on a direct (non-relayed)
 * `client.sock` connection. Strictly limited to `pair` and `devices`. */
export function handleSocketOwnerCommand(rawBytes: Uint8Array, deps: SocketOwnerHandlerDeps): SocketOwnerResponse {
  if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_SOCKET_OWNER_BYTES) {
    return { ok: false, error: 'bad_request', message: 'command payload out of bounds' };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength).toString('utf8'));
  } catch {
    return { ok: false, error: 'bad_request', message: 'invalid JSON command' };
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: 'bad_request', message: 'expected JSON object' };
  }
  const op = (raw as { op?: unknown }).op;
  if (typeof op !== 'string') {
    return { ok: false, error: 'bad_request', message: 'missing op' };
  }
  if (!canUseSocketOwner({ kind: 'socket', relayed: deps.relayed, encrypted: false }, op)) {
    deps.audit.log({ user: 'socket-owner' }, 'denied.socket_owner', { op, relayed: deps.relayed });
    return { ok: false, error: 'forbidden', message: `socket-owner does not permit operation ${op}` };
  }

  try {
    if (op === 'pair') {
      const parsed = pairReqSchema.safeParse(raw);
      if (!parsed.success) {
        return {
          ok: false,
          error: 'invalid',
          message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
        };
      }
      const user = parsed.data.user?.trim() || 'owner';
      const deviceClass: DeviceClass = parsed.data.deviceClass ?? 'desktop';
      // Owner recovery (PLAN.md §7): local OS account owner running `pair`
      // restores owner's enabled admin access if grants/users were locked out.
      if (user === 'owner') {
        ensureOwnerRecovery(deps.access);
      }
      const device = deps.devices.register({
        pubkey: parsed.data.pubkey,
        name: parsed.data.name,
        user,
        deviceClass,
      });
      deps.audit.log({ user: 'socket-owner' }, 'device.pair', {
        subject: device.user,
        device: device.id,
        device_class: device.deviceClass,
        via: 'socket-owner',
      });
      deps.access.notify('devices');
      return {
        ok: true,
        hubId: deps.identity.hubId,
        pubkey: deps.identity.publicKeyHex,
        device,
      };
    }

    // op === 'devices'
    const parsed = devicesReqSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        error: 'invalid',
        message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      };
    }
    if (parsed.data.action === 'list') {
      return {
        ok: true,
        hubId: deps.identity.hubId,
        pubkey: deps.identity.publicKeyHex,
        devices: deps.devices.list(),
      };
    }
    const { device, disconnected } = deps.devices.revoke(parsed.data.id);
    deps.audit.log({ user: 'socket-owner' }, 'device.revoke', {
      subject: device.user,
      device: device.id,
      device_class: device.deviceClass,
      disconnected,
      via: 'socket-owner',
    });
    deps.access.notify('devices');
    return {
      ok: true,
      hubId: deps.identity.hubId,
      pubkey: deps.identity.publicKeyHex,
      revoked: device.id,
      disconnected,
    };
  } catch (err) {
    const f = failOf(err);
    return { ok: false, error: f.code, message: f.message };
  }
}

/** Sends a single `socket-owner` JSON command directly to `client.sock`
 * (without DIAL_RELAY_MAGIC) and returns the parsed JSON response. */
export async function callSocketOwner(
  socketPath: string,
  req: SocketOwnerRequest | Record<string, unknown>,
  opts: { timeoutMs?: number } = {},
): Promise<SocketOwnerResponse> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const transport = await connectSocket(socketPath, { relayed: false, timeoutMs });
  return new Promise<SocketOwnerResponse>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      transport.close('timeout');
      reject(new Error(`socket-owner command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const done = (err: Error | null, res?: SocketOwnerResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      transport.close('done');
      if (err) reject(err);
      else resolve(res!);
    };

    transport.onClose((reason) => {
      done(new Error(`client.sock closed before reply: ${reason}`));
    });
    transport.lanes.control.onMessage((msg) => {
      try {
        const parsed = JSON.parse(Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength).toString('utf8')) as SocketOwnerResponse;
        if (typeof parsed !== 'object' || parsed === null || typeof parsed.ok !== 'boolean') {
          done(new Error('invalid socket-owner reply'));
          return;
        }
        done(null, parsed);
      } catch (e) {
        done(e instanceof Error ? e : new Error(String(e)));
      }
    });

    const bytes = Buffer.from(JSON.stringify(req), 'utf8');
    transport.lanes.control.send(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
}
