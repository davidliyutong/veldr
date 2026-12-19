// Only the private, unrelayed client socket accepts local pairing commands.
import { join } from 'node:path';
import { z } from 'zod';
import { dirsFor, dirsOf } from '#shared/host/hostdirs.ts';
import { canUseSocketOwner } from '#shared/proto/hublink/socket.ts';
import type { Access } from '../access/index.ts';
import { DEVICE_CLASSES } from '../access/types.ts';
import type { SocketOwnerResponse } from './socket-client.ts';
import type { Audit } from '../audit.ts';
import type { HubIdentity } from '../devices/index.ts';
import type { CloudPairingWindow, RemoteCloudStatus } from '../../../packages/hub-contract/src/remote.ts';
import { Fail, failOf } from '../fail.ts';

export { callSocketOwner, type SocketOwnerResponse } from './socket-client.ts';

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

const pairReqSchema = z.object({
  op: z.literal('pair'),
  pubkey: z.string().min(1).max(256),
  name: z.string().min(1).max(128),
  deviceClass: z.enum(DEVICE_CLASSES).optional(),
});

const devicesReqSchema = z.discriminatedUnion('action', [
  z.object({ op: z.literal('devices'), action: z.literal('list') }),
  z.object({ op: z.literal('devices'), action: z.literal('revoke'), id: z.string().min(1).max(128) }),
]);

const windowId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const cloudReqSchema = z.object({
  op: z.literal('cloud'),
  command: z.discriminatedUnion('action', [
    z.strictObject({ action: z.enum(['status', 'publish', 'unpublish', 'logout', 'open']) }),
    z.strictObject({ action: z.literal('login'), url: z.string().max(512).optional() }),
    z.strictObject({ action: z.literal('cancelLogin'), userCode: z.string().max(64) }),
    z.strictObject({ action: z.enum(['read', 'close']), windowId }),
    z.strictObject({
      action: z.literal('decide'),
      windowId,
      sessionId: windowId,
      devicePubkey: z.string().min(1).max(256),
      approve: z.boolean(),
    }),
  ]),
});
export type CloudOwnerCommand = z.output<typeof cloudReqSchema>['command'];
export interface CloudOwnerResult {
  cloud: RemoteCloudStatus;
  name: string;
  window?: CloudPairingWindow;
}
export type CloudOwnerHandler = (command: CloudOwnerCommand) => Promise<CloudOwnerResult>;
const requestSchema = z.union([pairReqSchema, devicesReqSchema, cloudReqSchema]);
export type SocketOwnerRequest = z.infer<typeof requestSchema>;

export interface SocketOwnerHandlerDeps {
  cloud?: CloudOwnerHandler;
  identity: HubIdentity;
  access: Access;
  audit: Audit;
  /** Must be false for any valid socket-owner request (defense-in-depth check). */
  relayed: boolean;
}

/** Executes a single `socket-owner` control command on a direct (non-relayed)
 * `client.sock` connection. Only explicit management operations are accepted. */
export async function handleSocketOwnerCommand(rawBytes: Uint8Array, deps: SocketOwnerHandlerDeps): Promise<SocketOwnerResponse> {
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

  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success)
    return {
      ok: false,
      error: 'invalid',
      message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
    };
  const req = parsed.data;
  const header = { ok: true, hubId: deps.identity.hubId, pubkey: deps.identity.publicKeyHex } as const;
  const { devices } = deps.access;
  try {
    if (req.op === 'cloud') {
      if (!deps.cloud) throw new Fail('unavailable', 503);
      return { ...header, ...(await deps.cloud(req.command)) };
    }
    if (req.op === 'devices' && req.action === 'list') return { ...header, devices: devices.list() };
    const pairing = req.op === 'pair';
    const { device, disconnected } = pairing ? { device: devices.register(req), disconnected: undefined } : devices.revoke(req.id);
    deps.audit.log({ user: 'socket-owner' }, pairing ? 'device.pair' : 'device.revoke', {
      subject: device.user,
      device: device.id,
      device_class: device.deviceClass,
      ...(pairing ? {} : { disconnected }),
      via: 'socket-owner',
    });
    deps.access.notify('devices');
    return disconnected === undefined ? { ...header, device } : { ...header, revoked: device.id, disconnected };
  } catch (err) {
    const f = failOf(err);
    return { ok: false, error: f.code, message: f.message };
  }
}
