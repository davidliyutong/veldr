// SSH pairing, restricted-SSH pairing requests, one-time code pairing, and self-revocation helpers.
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import {
  HublinkHandshakeError,
  openClientSession,
  type Hello,
  type HublinkSession,
  type Transport,
} from '../../../backend/shared/proto/hublink/index';
import {
  CONTRACT_LIMITS,
  type KnownHubAddress,
  type PairedHubSummary,
  type PairOfferArgs,
  type PairOfferResult,
  type PairSshArgs,
  type PairSshResult,
} from '../../../web/src/host/contract';
import { runOfferPairing } from '../hubPairing';
import { isValidHubId } from '../policy';
import { sendHublinkRequest, submitHublinkPairRequest } from '../remoteRouter';
import type { DeviceIdentity, DeviceKeyStore } from './deviceKey';
import { lookupHubIdOver, runSystemSshPair } from './dial';
import type { HubsStore } from './persistence';
import {
  HubKeyMismatchError,
  normalizePubkeyHex,
  pubkeyHexToBytes,
  type HubRuntime,
  type RemoteHubManagerOptions,
  type StoredHubRecord,
} from './types';

export interface HubPairingContext {
  readonly opts: RemoteHubManagerOptions;
  readonly deviceKeys: DeviceKeyStore;
  readonly store: HubsStore;
  readonly clientHello: () => Hello;
  readonly ensureRuntime: (hubId: string) => HubRuntime;
  readonly emitStatus: (hubId: string, activeHubId?: string) => void;
  readonly summaryOf: (rec: StoredHubRecord) => PairedHubSummary;
  readonly dialAddress: (
    address: KnownHubAddress,
    hubId: string,
    onStderr: (line: string) => void,
    opts?: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<Transport>;
  readonly connect: (hubId: string) => Promise<unknown>;
}

let cachedMacComputerName: string | undefined;

function readMacComputerName(): string {
  if (process.platform !== 'darwin') return '';
  if (cachedMacComputerName !== undefined) return cachedMacComputerName;
  try {
    cachedMacComputerName = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    cachedMacComputerName = '';
  }
  return cachedMacComputerName;
}

export function resolveDefaultDeviceName(sys?: {
  platform?: NodeJS.Platform;
  computerName?: () => string;
  hostname?: () => string;
}): string {
  const plat = sys?.platform ?? process.platform;
  const mac = plat === 'darwin';
  if (mac) {
    let name = '';
    try {
      name = (sys?.computerName ?? readMacComputerName)()
        .replace(/\s*\(\d+\)\s*$/, '')
        .trim();
    } catch {
      name = '';
    }
    if (name) return name;
  }
  let host = '';
  try {
    host = (sys?.hostname ?? hostname)()
      .trim()
      .replace(/\.local\.?$/i, '');
  } catch {
    host = '';
  }
  if (mac) host = host.replace(/(.)-\d+$/, '$1');
  return host || 'Desktop';
}

/** Pairs with a remote Hub over SSH (`<slug> pair --instance X`), or submits a
 * P6 non-owner pairing request over restricted dial-only SSH when `serverPubkey`
 * is supplied. Locks the returned `{hubId, pubkey}` permanently in `hubs.json`. */
export async function runSshPairing(ctx: HubPairingContext, args: PairSshArgs): Promise<PairSshResult> {
  const deviceIdentity = await ctx.deviceKeys.loadOrCreate();
  if (!deviceIdentity) {
    return {
      ok: false,
      error: 'keychain_unavailable',
      message: 'System keychain (safeStorage) is unavailable; cannot generate device key.',
    };
  }
  const deviceName = (args.deviceName || ctx.opts.defaultDeviceName || resolveDefaultDeviceName()).trim().slice(0, 128);
  const displayName = (args.name || args.target).trim().slice(0, CONTRACT_LIMITS.maxHubNameLen);
  const address: KnownHubAddress = {
    kind: 'ssh',
    target: args.target,
    ...(args.instance ? { instance: args.instance } : {}),
    ...(args.binary ? { binary: args.binary } : {}),
  };

  // P6 non-owner restricted-SSH flow (dial-only key + out-of-band Hub pubkey).
  if (args.serverPubkey) {
    const pinnedHex = normalizePubkeyHex(args.serverPubkey);
    if (!pinnedHex) return { ok: false, error: 'invalid_pubkey', message: 'Invalid 64-character hex Hub public key.' };
    return await submitRestrictedPairRequest(ctx, address, pinnedHex, displayName, deviceName, deviceIdentity);
  }

  const runner = ctx.opts.runSshPair ?? runSystemSshPair;
  const res = await runner({
    target: args.target,
    instance: args.instance,
    ...(args.binary ? { bin: args.binary } : {}),
    controlDir: ctx.opts.controlDir,
    stdinJson: JSON.stringify({ pubkey: deviceIdentity.publicKeyHex, name: deviceName, deviceClass: 'desktop' }) + '\n',
  });

  // The shell's own failures say their code; stderr stays ssh's.
  if (res.failure === 'timeout') return { ok: false, error: 'timeout', message: 'ssh pair timed out', stderr: res.stderr || undefined };
  if (res.failure === 'spawn')
    return { ok: false, error: 'ssh_unavailable', message: 'ssh did not start', stderr: res.stderr || undefined };
  if (res.code !== 0) {
    // Detect when remote authorized_keys forced `command="<slug> dial",restrict`.
    const combined = `${res.stderr}\n${res.stdout}`;
    // A hub of a release before remote access (0.7 and earlier) has no `pair`:
    // it prints its usage line, whose `node serve|dial|stop` would otherwise
    // read as a dial-only key below.
    if (res.code === 2 && /^usage: /m.test(res.stderr) && !/\bpair\b/.test(res.stderr)) {
      return {
        ok: false,
        error: 'hub_too_old',
        message: 'The Hub on this host is a release without remote access; upgrade it.',
        stderr: res.stderr || undefined,
      };
    }
    if (/bad_hello|dial|restricted|forced/i.test(combined) && !/hub_not_running|Permission denied|Connection refused/i.test(combined)) {
      return {
        ok: false,
        error: 'restricted_ssh_requires_pubkey',
        message: 'This SSH key appears restricted to dial-only access. Provide the Hub public key to submit a pairing request.',
        stderr: res.stderr || undefined,
      };
    }
    let errCode = 'pair_failed';
    let errMessage = res.stderr || `SSH pairing failed (exit ${res.code ?? 'unknown'})`;
    // The remote command's failure as its JSON says it: its code, not
    // its English shown as ssh's output.
    let stderr: string | undefined = res.stderr || undefined;
    try {
      const parsedErr = JSON.parse(res.stderr) as { error?: unknown; message?: unknown };
      if (typeof parsedErr.error === 'string') {
        errCode = parsedErr.error;
        stderr = undefined;
      }
      if (typeof parsedErr.message === 'string') errMessage = parsedErr.message;
    } catch {
      // plain ssh stderr text
    }
    return { ok: false, error: errCode, message: errMessage, ...(stderr ? { stderr } : {}) };
  }

  let reply: { hubId?: unknown; pubkey?: unknown; device?: { id?: unknown } };
  try {
    reply = JSON.parse(res.stdout) as typeof reply;
  } catch {
    return {
      ok: false,
      error: 'invalid_pair_reply',
      message: 'Remote pair command did not return valid JSON.',
      stderr: res.stderr || undefined,
    };
  }
  const hubId = typeof reply.hubId === 'string' && isValidHubId(reply.hubId) ? reply.hubId : undefined;
  const pubkey = normalizePubkeyHex(reply.pubkey);
  const deviceId = typeof reply.device?.id === 'string' && reply.device.id ? reply.device.id : undefined;
  if (!hubId || !pubkey) {
    return {
      ok: false,
      error: 'invalid_pair_reply',
      message: 'Remote pair response is missing hubId or pubkey.',
      stderr: res.stderr || undefined,
    };
  }

  let saved: StoredHubRecord;
  try {
    saved = await ctx.store.upsert({
      id: hubId,
      name: displayName,
      address,
      pubkey,
      notifications: true,
      ...(deviceId ? { deviceId } : {}),
    });
  } catch (err) {
    if (err instanceof HubKeyMismatchError) {
      return { ok: false, error: 'key_mismatch', message: err.message };
    }
    return { ok: false, error: 'save_failed', message: err instanceof Error ? err.message : String(err) };
  }

  await ctx.connect(saved.id);
  return { ok: true, status: 'paired', hub: ctx.summaryOf(ctx.store.get(saved.id) ?? saved) };
}

async function submitRestrictedPairRequest(
  ctx: HubPairingContext,
  address: KnownHubAddress,
  pinnedHex: string,
  displayName: string,
  deviceName: string,
  deviceIdentity: DeviceIdentity,
): Promise<PairSshResult> {
  let stderr = '';
  let transport: Transport;
  try {
    transport = await ctx.dialAddress(address, 'pairing', (line) => {
      stderr = (stderr ? `${stderr}\n${line}` : line).slice(-CONTRACT_LIMITS.maxHubStderrLen);
    });
  } catch (err) {
    return { ok: false, error: 'dial_failed', message: err instanceof Error ? err.message : String(err), stderr: stderr || undefined };
  }

  let session: HublinkSession;
  try {
    session = await openClientSession(transport, {
      hello: ctx.clientHello(),
      staticKeyPair: deviceIdentity.keyPair,
      serverStaticPubKey: pubkeyHexToBytes(pinnedHex),
      handshakeTimeoutMs: ctx.opts.handshakeTimeoutMs,
    });
  } catch (err) {
    transport.close('pairing handshake failed');
    const code = err instanceof HublinkHandshakeError ? err.code : 'handshake_failed';
    return {
      ok: false,
      error: code,
      message: err instanceof Error ? err.message : String(err),
      stderr: stderr || undefined,
    };
  }

  try {
    if (session.mode === 'pairing') {
      const submitted = await submitHublinkPairRequest(session, { deviceName, deviceClass: 'desktop' });
      if (!submitted.ok) {
        return { ok: false, error: submitted.error, message: submitted.message };
      }
      const hubId = submitted.hubId;
      if (!isValidHubId(hubId)) {
        return { ok: false, error: 'invalid_pair_reply', message: 'Invalid hubId in pair request reply' };
      }
      try {
        await ctx.store.upsert({
          id: hubId,
          name: displayName,
          address,
          pubkey: pinnedHex,
          notifications: true,
        });
      } catch (err) {
        if (err instanceof HubKeyMismatchError) return { ok: false, error: 'key_mismatch', message: err.message };
        throw err;
      }
      const rt = ctx.ensureRuntime(hubId);
      rt.state = 'pairing';
      rt.errorCode = 'pending_approval';
      rt.error = 'Awaiting administrator approval on remote Hub.';
      ctx.emitStatus(hubId);
      return {
        ok: true,
        status: 'pending_approval',
        hubId,
        requestId: submitted.request.id,
        expiresAt: submitted.request.expiresAt,
      };
    }
    // Already paired and approved on the remote Hub: its id from /api/devices.
    const hubId = await lookupHubIdOver(session);
    if (!hubId) {
      return { ok: false, error: 'already_paired', message: 'Device is already paired on this Hub.' };
    }
    const saved = await ctx.store.upsert({
      id: hubId,
      name: displayName,
      address,
      pubkey: pinnedHex,
      notifications: true,
    });
    await ctx.connect(saved.id);
    return { ok: true, status: 'paired', hub: ctx.summaryOf(ctx.store.get(saved.id) ?? saved) };
  } finally {
    session.close('pairing done');
  }
}

/** Pairs with a hub by a one-time code (`hubPairing.ts runOfferPairing`). */
export async function runCodeOfferPairing(ctx: HubPairingContext, args: PairOfferArgs, signal: AbortSignal): Promise<PairOfferResult> {
  const identity = await ctx.deviceKeys.loadOrCreate();
  if (!identity) {
    return {
      ok: false,
      error: 'keychain_unavailable',
      message: 'System keychain (safeStorage) is unavailable; cannot generate device key.',
    };
  }
  return await runOfferPairing(
    { ...args, signal, onProgress: (p) => ctx.opts.onPairProgress?.(p) },
    {
      keyPair: identity.keyPair,
      hello: ctx.clientHello(),
      defaultDeviceName: ctx.opts.defaultDeviceName || resolveDefaultDeviceName(),
      handshakeTimeoutMs: ctx.opts.handshakeTimeoutMs,
      ...ctx.opts.pairTiming,
      dial: (address, o) => ctx.dialAddress(address, 'pairing', o.onStderr, { signal: o.signal, timeoutMs: o.timeoutMs }),
      save: (record) => ctx.store.upsert(record),
      connect: async (hubId) => {
        await ctx.connect(hubId);
        const rec = ctx.store.get(hubId);
        return rec ? ctx.summaryOf(rec) : undefined;
      },
      lookupHubId: lookupHubIdOver,
    },
  );
}

/** Best-effort revokes this device on a connected remote backend before removal. */
export async function bestEffortSelfRevoke(deviceKeys: DeviceKeyStore, session: HublinkSession, knownDeviceId?: string): Promise<void> {
  let deviceId = knownDeviceId;
  if (!deviceId) {
    const pubHex = deviceKeys.cachedPublicKeyHex();
    if (!pubHex) return;
    const listRes = await sendHublinkRequest(
      session,
      new Request('https://localhost/api/devices', { method: 'GET', signal: AbortSignal.timeout(2_000) }),
    );
    if (!listRes.ok) return;
    const body = (await listRes.json()) as { devices?: Array<{ id?: string; pubkey?: string }> };
    deviceId = body.devices?.find((d) => d.pubkey?.toLowerCase() === pubHex)?.id;
  }
  if (!deviceId) return;
  await sendHublinkRequest(
    session,
    new Request(`https://localhost/api/devices/${encodeURIComponent(deviceId)}`, {
      method: 'DELETE',
      signal: AbortSignal.timeout(2_000),
    }),
  );
}
