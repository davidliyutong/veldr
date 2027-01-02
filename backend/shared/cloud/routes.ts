import type { CloudEndpointCandidate, PairedDevicesSnapshot } from '../../../packages/hub-contract/src/remote.ts';

// Called only on a normal Noise session, with an identity read over that
// session. The directory's hub id and Cloud device id cannot stand in for it.
export function authenticatedDevice(value: unknown, hubId: string, deviceKey: Uint8Array) {
  const info = value as Partial<PairedDevicesSnapshot> | null;
  if (info?.hubId !== hubId || !Array.isArray(info.devices)) return;
  const key = Array.from(deviceKey, (b) => b.toString(16).padStart(2, '0')).join('');
  return info.devices.find((d) => d.pubkey === key)?.id;
}

/** Only a lost transport may change the route after Noise has started.
 * A Cloud directory cannot supply a TLS trust anchor. */
export async function connectByPriority<T extends { close(reason: string): void }, S>(opts: {
  endpoints: readonly CloudEndpointCandidate[];
  signal: AbortSignal;
  wss: (url: string) => Promise<T>;
  rtc?: () => Promise<T>;
  /** Fused WebRTC + Noise IK + L1 session opener (runs handshake in-process in Rust). */
  rtcSession?: () => Promise<S>;
  handshake: (transport: T) => Promise<S>;
  transportLost: (error: unknown) => boolean;
  unreachable: () => Error;
}): Promise<S> {
  const { signal } = opts;
  const open = (transport: T) => {
    if (signal.aborted) {
      transport.close('superseded');
      signal.throwIfAborted();
    }
    return opts.handshake(transport);
  };
  const urls = new Set<string>();
  for (const ep of [...opts.endpoints].sort((a, b) => a.priority - b.priority)) {
    if (ep.kind !== 'wss' || !ep.url?.startsWith('wss://')) continue;
    try {
      const url = new URL(ep.url);
      if (!url.username && !url.password && !url.hash && url.hostname) urls.add(ep.url);
    } catch {
      /* An unusable address cannot direct a connection. */
    }
  }
  let lost: unknown;
  for (const url of urls) {
    signal.throwIfAborted();
    let transport: T;
    try {
      transport = await opts.wss(url);
    } catch {
      continue;
    }
    try {
      return await open(transport);
    } catch (error) {
      if (!opts.transportLost(error)) throw error;
      lost = error;
    }
  }
  signal.throwIfAborted();
  if (opts.rtcSession) return opts.rtcSession();
  if (opts.rtc) return open(await opts.rtc());
  throw lost ?? opts.unreachable();
}
