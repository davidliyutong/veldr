// Per-stream dispatch for an established Hublink session: pairing-only streams,
// remote port forwards, WebSocket channels and HTTP requests.
import { CancelCode } from '#shared/proto/hublink/frame.ts';
import type { MuxStream } from '#shared/proto/hublink/mux.ts';
import type { Peer } from '../../http/env.ts';
import { HublinkStreamPort, parseChannelHead, parseRequestHead, serveHublinkChannel, serveHublinkRequest } from '../bridge.ts';
import { serveForwardStream } from '../forward.ts';
import type { ActiveSession, HublinkServerOptions } from './types.ts';

export interface StreamDispatchContext {
  readonly opts: HublinkServerOptions;
  readonly maxConcurrentRequests: number;
  readonly maxConcurrentChannels: number;
  readonly maxConcurrentForwards: number;
  handlePairingStream(active: ActiveSession, stream: MuxStream): void;
  /** Sets whether the client of active shows its app (Peer.presence). */
  setForeground(active: ActiveSession, foreground: boolean): void;
}

export function dispatchSessionStream(ctx: StreamDispatchContext, active: ActiveSession, stream: MuxStream): void {
  if (active.closed) {
    stream.cancel(CancelCode.CANCELLED, 'session closed');
    return;
  }

  // P6 Restricted SSH / unknown-device pairing-only mode:
  // ONLY submitting a pending pair request is permitted; everything else is refused.
  if (active.session.mode === 'pairing') {
    ctx.handlePairingStream(active, stream);
    return;
  }

  const device = active.device;
  if (!device) {
    stream.cancel(CancelCode.REFUSED, 'unauthenticated');
    return;
  }
  ctx.opts.devices.touchLastSeen(device.id);

  if (stream.kind === 'forward') {
    if (active.activeForwards >= ctx.maxConcurrentForwards) {
      stream.cancel(CancelCode.REFUSED, 'too_many_forwards');
      return;
    }
    active.activeForwards++;
    void serveForwardStream(stream, {
      device,
      access: ctx.opts.access,
      audit: ctx.opts.audit,
      machines: ctx.opts.hub.machines,
      settings: ctx.opts.settings,
      dialForward: ctx.opts.dialForward,
      sessionSignal: active.abort.signal,
      onTrack: (entry) => {
        active.forwards.add(entry);
        return () => {
          active.forwards.delete(entry);
        };
      },
    }).finally(() => {
      active.activeForwards = Math.max(0, active.activeForwards - 1);
    });
    return;
  }

  let envelope: { t?: unknown; head?: unknown };
  try {
    envelope = JSON.parse(
      Buffer.from(stream.openPayload.buffer, stream.openPayload.byteOffset, stream.openPayload.byteLength).toString('utf8'),
    ) as { t?: unknown; head?: unknown };
  } catch {
    stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid stream open envelope');
    return;
  }
  if (typeof envelope !== 'object' || envelope === null || typeof envelope.t !== 'string') {
    stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid stream open envelope');
    return;
  }

  const peerBase: Peer = {
    desktop: false,
    user: device.user,
    deviceClass: device.deviceClass,
    deviceId: device.id,
    verifyKey: active.session.verifyKey,
    presence: (foreground) => ctx.setForeground(active, foreground),
    ...(active.remote ? { remote: active.remote } : {}),
  };

  if (stream.kind === 'channel') {
    if (envelope.t !== 'channel') {
      stream.cancel(CancelCode.PROTOCOL_ERROR, 'expected channel envelope');
      return;
    }
    const head = parseChannelHead(envelope.head);
    if (!head) {
      stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid channel head');
      return;
    }
    if (active.activeChannels >= ctx.maxConcurrentChannels) {
      stream.cancel(CancelCode.REFUSED, 'too_many_channels');
      return;
    }
    active.activeChannels++;
    const port = new HublinkStreamPort('server', stream);
    void serveHublinkChannel(port, head, (req, upgrade) => ctx.opts.hub.fetch(req, { ...peerBase, upgrade }), {
      sessionSignal: active.abort.signal,
      onDone: () => {
        active.activeChannels = Math.max(0, active.activeChannels - 1);
      },
    }).catch((err) => {
      ctx.opts.logger(`hublink channel: ${(err as Error).message}`);
    });
    return;
  }

  // request | upload | download
  if (envelope.t !== 'request') {
    stream.cancel(CancelCode.PROTOCOL_ERROR, 'expected request envelope');
    return;
  }
  const head = parseRequestHead(envelope.head);
  if (!head) {
    stream.cancel(CancelCode.PROTOCOL_ERROR, 'invalid request head');
    return;
  }
  if (active.activeRequests >= ctx.maxConcurrentRequests) {
    stream.cancel(CancelCode.REFUSED, 'too_many_requests');
    return;
  }
  active.activeRequests++;
  const port = new HublinkStreamPort('server', stream);
  void serveHublinkRequest(port, head, (req) => ctx.opts.hub.fetch(req, peerBase), active.abort.signal)
    .catch((err) => {
      ctx.opts.logger(`hublink request: ${(err as Error).message}`);
    })
    .finally(() => {
      active.activeRequests = Math.max(0, active.activeRequests - 1);
    });
}
