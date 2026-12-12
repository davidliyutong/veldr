import type { DeviceClass, SignalingRole } from '../types';

export const MAX_SIGNAL_FRAME_BYTES = 64 * 1024;
export const MAX_SDP_CHARS = 32 * 1024;
export const MAX_ICE_CANDIDATE_CHARS = 4 * 1024;

export interface SignalingPeerAttachment {
  hubId: string;
  role: SignalingRole;
  peerId: string;
  deviceId: string | null;
  deviceClass: DeviceClass | null;
  leaseId: string | null;
  connectedAt: number;
  generation?: number;
}

export type InboundSignalMessage =
  | { type: 'ping'; ts?: number }
  | { type: 'offer'; sessionId: string; sdp: string; targetPeerId?: string }
  | { type: 'answer'; sessionId: string; sdp: string; targetPeerId?: string }
  | {
      type: 'ice';
      sessionId: string;
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
      targetPeerId?: string;
    }
  | { type: 'ice_restart'; sessionId: string; targetPeerId?: string };

export type OutboundSignalMessage =
  | {
      type: 'welcome';
      hubId: string;
      role: SignalingRole;
      peerId: string;
      deviceId: string | null;
      hubOnline: boolean;
      ts: number;
    }
  | { type: 'presence'; hubId: string; online: boolean; ts: number }
  | {
      type: 'peer_joined';
      hubId: string;
      peerId: string;
      deviceId: string | null;
      deviceClass: DeviceClass | null;
      leaseId: string | null;
      ts: number;
    }
  | { type: 'peer_left'; hubId: string; peerId: string; deviceId: string | null; reason: string; ts: number }
  | { type: 'pong'; ts: number }
  | {
      type: 'offer';
      sessionId: string;
      sdp: string;
      fromPeerId: string;
      fromDeviceId: string | null;
      fromRole: SignalingRole;
    }
  | {
      type: 'answer';
      sessionId: string;
      sdp: string;
      fromPeerId: string;
      fromDeviceId: string | null;
      fromRole: SignalingRole;
    }
  | {
      type: 'ice';
      sessionId: string;
      candidate: string;
      sdpMid: string | null;
      sdpMLineIndex: number | null;
      fromPeerId: string;
      fromDeviceId: string | null;
      fromRole: SignalingRole;
    }
  | {
      type: 'ice_restart';
      sessionId: string;
      fromPeerId: string;
      fromDeviceId: string | null;
      fromRole: SignalingRole;
    }
  | { type: 'revoked'; reason: string; deviceId?: string }
  | { type: 'error'; code: string; message: string };

export interface SignalSocketSink {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  readonly attachment: SignalingPeerAttachment;
}

export function parseInboundSignalMessage(
  raw: string | ArrayBuffer | Uint8Array,
): { ok: true; message: InboundSignalMessage } | { ok: false; code: string; message: string } {
  let text: string;
  if (typeof raw === 'string') {
    if (raw.length > MAX_SIGNAL_FRAME_BYTES) {
      return { ok: false, code: 'frame_too_large', message: 'Signaling frame exceeds limit' };
    }
    text = raw;
  } else {
    const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    if (bytes.byteLength > MAX_SIGNAL_FRAME_BYTES) {
      return { ok: false, code: 'frame_too_large', message: 'Signaling frame exceeds limit' };
    }
    text = new TextDecoder().decode(bytes);
  }

  let parsed: Record<string, unknown>;
  try {
    const val = JSON.parse(text);
    if (!val || typeof val !== 'object' || Array.isArray(val)) {
      return { ok: false, code: 'invalid_json', message: 'Signaling payload must be a JSON object' };
    }
    parsed = val as Record<string, unknown>;
  } catch {
    return { ok: false, code: 'invalid_json', message: 'Malformed signaling JSON' };
  }

  const type = parsed.type;
  if (type === 'ping') {
    const ts = typeof parsed.ts === 'number' && Number.isFinite(parsed.ts) ? parsed.ts : undefined;
    return { ok: true, message: { type: 'ping', ts } };
  }

  const sessionId = typeof parsed.sessionId === 'string' ? parsed.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 128) {
    return { ok: false, code: 'invalid_session_id', message: 'sessionId is required (1..128 chars)' };
  }
  const targetPeerId =
    typeof parsed.targetPeerId === 'string' && parsed.targetPeerId.trim().length > 0 ? parsed.targetPeerId.trim().slice(0, 128) : undefined;

  if (type === 'offer' || type === 'answer') {
    if (typeof parsed.sdp !== 'string' || parsed.sdp.length === 0 || parsed.sdp.length > MAX_SDP_CHARS) {
      return { ok: false, code: 'invalid_sdp', message: 'SDP must be a non-empty string within size limit' };
    }
    return {
      ok: true,
      message: { type, sessionId, sdp: parsed.sdp, targetPeerId },
    };
  }

  if (type === 'ice') {
    if (typeof parsed.candidate !== 'string' || parsed.candidate.length > MAX_ICE_CANDIDATE_CHARS) {
      return { ok: false, code: 'invalid_ice', message: 'ICE candidate must be a string within size limit' };
    }
    const sdpMid = parsed.sdpMid === null || typeof parsed.sdpMid === 'string' ? parsed.sdpMid : null;
    const sdpMLineIndex =
      parsed.sdpMLineIndex === null || (typeof parsed.sdpMLineIndex === 'number' && Number.isInteger(parsed.sdpMLineIndex))
        ? parsed.sdpMLineIndex
        : null;
    return {
      ok: true,
      message: {
        type: 'ice',
        sessionId,
        candidate: parsed.candidate,
        sdpMid,
        sdpMLineIndex,
        targetPeerId,
      },
    };
  }

  if (type === 'ice_restart') {
    return {
      ok: true,
      message: { type: 'ice_restart', sessionId, targetPeerId },
    };
  }

  return { ok: false, code: 'unsupported_message_type', message: `Unsupported signaling message type: ${String(type)}` };
}

export function sendSignalJson(sink: Pick<SignalSocketSink, 'send'>, payload: OutboundSignalMessage): void {
  try {
    sink.send(JSON.stringify(payload));
  } catch {
    // Ignore sends on closing sockets; close handler will clean up.
  }
}

/**
 * Shared relay routing used identically by HubSignalingDO (hibernatable WebSockets)
 * and the local Bun debug signaling server.
 *
 * Clients can ONLY relay to the Hub; the Hub relays to a specific authorized client
 * identified by targetPeerId. Server stamps authoritative fromPeerId / fromDeviceId.
 */
export function routeSignalMessage(input: {
  sender: SignalSocketSink;
  raw: string | ArrayBuffer | Uint8Array;
  getHubSocket: () => SignalSocketSink | null;
  getClientSocket: (peerId: string) => SignalSocketSink | null;
  now: number;
}): void {
  const parsed = parseInboundSignalMessage(input.raw);
  if (!parsed.ok) {
    sendSignalJson(input.sender, { type: 'error', code: parsed.code, message: parsed.message });
    return;
  }

  const msg = parsed.message;
  if (msg.type === 'ping') {
    sendSignalJson(input.sender, { type: 'pong', ts: msg.ts ?? input.now });
    return;
  }

  const from = input.sender.attachment;
  let target: SignalSocketSink | null;
  if (from.role === 'client') {
    target = input.getHubSocket();
    if (!target) {
      sendSignalJson(input.sender, { type: 'error', code: 'hub_offline', message: 'Hub is currently offline' });
      return;
    }
  } else {
    if (!msg.targetPeerId) {
      sendSignalJson(input.sender, {
        type: 'error',
        code: 'target_peer_required',
        message: 'Hub signaling messages must specify targetPeerId',
      });
      return;
    }
    target = input.getClientSocket(msg.targetPeerId);
    if (!target) {
      sendSignalJson(input.sender, {
        type: 'error',
        code: 'peer_offline',
        message: 'Target client peer is not connected',
      });
      return;
    }
  }

  if (msg.type === 'offer' || msg.type === 'answer') {
    sendSignalJson(target, {
      type: msg.type,
      sessionId: msg.sessionId,
      sdp: msg.sdp,
      fromPeerId: from.peerId,
      fromDeviceId: from.deviceId,
      fromRole: from.role,
    });
    return;
  }

  if (msg.type === 'ice') {
    sendSignalJson(target, {
      type: 'ice',
      sessionId: msg.sessionId,
      candidate: msg.candidate,
      sdpMid: msg.sdpMid ?? null,
      sdpMLineIndex: msg.sdpMLineIndex ?? null,
      fromPeerId: from.peerId,
      fromDeviceId: from.deviceId,
      fromRole: from.role,
    });
    return;
  }

  sendSignalJson(target, {
    type: 'ice_restart',
    sessionId: msg.sessionId,
    fromPeerId: from.peerId,
    fromDeviceId: from.deviceId,
    fromRole: from.role,
  });
}
