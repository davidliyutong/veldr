// Port forwards, WebSocket channels and HTTP requests on a paired session.
import { CancelCode } from '#shared/proto/hublink/frame.ts';
import type { MuxStream } from '#shared/proto/hublink/mux.ts';
import type { Peer } from '../../http/env.ts';
import {
  HublinkStreamPort,
  parseChannelHead,
  parseRequestHead,
  serveHublinkChannel,
  serveHublinkRequest,
} from '#shared/proto/hublink/bridge.ts';
import { serveForwardStream } from '../forward.ts';
import { decodeOpenObject, type DeviceSession, type HublinkServerOptions } from './types.ts';

export interface StreamDispatchContext {
  readonly opts: HublinkServerOptions;
  readonly maxConcurrentRequests: number;
  readonly maxConcurrentChannels: number;
  readonly maxConcurrentForwards: number;
  /** Sets whether the client of active shows its app (Peer.presence). */
  setForeground(active: DeviceSession, foreground: boolean): void;
}

export function dispatchSessionStream(ctx: StreamDispatchContext, active: DeviceSession, stream: MuxStream): void {
  const { device } = active;
  ctx.opts.access.devices.touchLastSeen(device.id);

  if (stream.kind === 'forward') {
    if (active.activeForwards >= ctx.maxConcurrentForwards) {
      stream.cancel(CancelCode.REFUSED, 'too_many_forwards');
      return;
    }
    active.activeForwards++;
    void serveForwardStream(stream, {
      device,
      audit: ctx.opts.audit,
      machines: ctx.opts.hub.machines,
      provider: ctx.opts.hub.forward,
      sessionSignal: active.abort.signal,
    }).finally(() => {
      active.activeForwards = Math.max(0, active.activeForwards - 1);
    });
    return;
  }

  const envelope = decodeOpenObject(stream.openPayload);
  if (!envelope || typeof envelope.t !== 'string') {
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
