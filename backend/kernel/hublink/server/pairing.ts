// Pairing-only Hublink stream handler: pending pair requests (without code)
// and one-time pairing-code claims awaiting administrator approval.
import { z } from 'zod';
import { CancelCode } from '#shared/proto/hublink/frame.ts';
import type { MuxStream } from '#shared/proto/hublink/mux.ts';
import { PairingErrorCode, PairReplyStatus, encodePairMessage, type PairReply } from '#shared/proto/hublink/pairing.ts';
import { DEVICE_CLASSES, PairCodeFail, type DeviceClass, type PairCodeOutcome } from '../../access/index.ts';
import { Fail, failOf } from '../../fail.ts';
import type { HublinkPolicy } from '../remote-types.ts';
import { HublinkCloseReason, claimTransportOf, pairRefusal, remoteHost, type ActiveSession, type HublinkServerOptions } from './types.ts';

/** How long a pairing-only session stays after its final pair reply, for
 * the reply to reach the device, before the hub closes it. */
const CLOSE_AFTER_REPLY_MS = 500;
/** How long past a claim's decideBy the session stays before it is closed
 * even if its reply could not be sent. */
const DECISION_GRACE_MS = 5_000;

// The legacy request's fields stay accepted: `name` beside `deviceName`, and
// a client-supplied `remote` the hub uses only when it observed none.
const pairRequestEnvelopeSchema = z.object({
  t: z.literal('pair_request'),
  deviceName: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(128).optional(),
  deviceClass: z.enum(DEVICE_CLASSES).optional(),
  remote: z.string().max(128).optional(),
  code: z.string().max(32).optional(),
});

export interface PairingStreamContext {
  readonly opts: Pick<HublinkServerOptions, 'access' | 'audit' | 'identity'>;
  getPolicy(): HublinkPolicy;
  finishSession(active: ActiveSession, reason: string): void;
}

/** Refuses a pair request without a code the policy does not take from
 * this session: one is taken over a relay or client.sock while pair
 * requests are on, and never over WSS or another network transport. */
function checkPairRequest(policy: HublinkPolicy, active: ActiveSession): void {
  const { pairingRequests, pairingCode } = policy;
  if (active.entry === 'network' || !pairingRequests) {
    throw pairingCode
      ? new Fail(PairingErrorCode.CodeRequired, 403, 'pairing here needs a code')
      : new Fail(PairingErrorCode.RequestsDisabled, 403, 'pair requests are off');
  }
}

/** Whose wrong pairing codes are counted together: the WSS peer's IP,
 * `ssh` for every connection relayed by dial, `local` for direct
 * client.sock ones. */
function limitKeyOf(active: ActiveSession): string {
  if (active.entry === 'relay') return 'ssh';
  if (active.entry === 'local') return 'local';
  return remoteHost(active.remote) || active.session.transportKind;
}

/** Closes a pairing-only session shortly after its final reply. */
function closeSoon(ctx: PairingStreamContext, active: ActiveSession, reason: string): void {
  const t = setTimeout(() => {
    if (active.closed) return;
    active.session.close(reason);
    ctx.finishSession(active, reason);
  }, CLOSE_AFTER_REPLY_MS);
  (t as { unref?: () => void }).unref?.();
}

/** A pair request with a code: the claim binds the code to the session's
 * key and the device waits, its session kept until the claim's decideBy,
 * for the administrator's decision. Replies `pending` (without fin), then
 * the decision with fin, and the session closes. Any refusal is one reply
 * with fin, and the session closes too: one code per session. */
async function claimWithCode(
  ctx: PairingStreamContext,
  active: ActiveSession,
  stream: MuxStream,
  req: { code: string; deviceName?: string; name?: string; deviceClass?: DeviceClass; remote?: string },
): Promise<void> {
  const { access, audit, identity } = ctx.opts;
  const send = (r: PairReply, fin: boolean) => stream.trySend(encodePairMessage(r), { fin });
  const end = (r: PairReply, reason: string) => {
    send(r, true);
    closeSoon(ctx, active, reason);
  };
  if (active.codeAttempted) {
    send(pairRefusal(identity.hubId, PairingErrorCode.CodeAttempts, 'one pairing code per session'), true);
    return;
  }
  active.codeAttempted = true;
  const who = active.remote ? { remote: active.remote } : null;
  const deviceClass: DeviceClass = req.deviceClass ?? 'desktop';
  let claimed;
  try {
    if (!ctx.getPolicy().pairingCode) throw new Fail(PairingErrorCode.CodeDisabled, 403, 'pairing codes are off');
    if (!active.peerPubkeyHex) throw new Fail('handshake_failed', 400, 'missing peer public key');
    claimed = access.claimPairCode({
      code: req.code,
      pubkey: active.peerPubkeyHex,
      deviceName: (req.deviceName ?? req.name ?? '').trim(),
      deviceClass,
      transport: claimTransportOf(active.session.transportKind),
      // Only an address the hub observed: what the device says of itself is
      // not shown to the administrator deciding the claim as if it were.
      ...(active.remote ? { remote: active.remote } : {}),
      limitKey: limitKeyOf(active),
    });
  } catch (err) {
    const f = failOf(err);
    const report = f instanceof PairCodeFail ? f.report : undefined;
    // Wrong codes are audited once per remote and window (and when a limit
    // is reached), with how many were left out.
    if (!report || report.audit) {
      audit.log(who, 'pairing.code_fail', {
        error: f.code,
        device_class: deviceClass,
        transport: active.session.transportKind,
        build: active.session.peerBuild,
        ...(report?.suppressed ? { suppressed: report.suppressed } : {}),
        ...(report?.burned ? { burned: report.burned } : {}),
      });
    }
    end(pairRefusal(identity.hubId, f.code, f.message), HublinkCloseReason.PairingDone);
    return;
  }
  const claim = claimed.claim!;
  audit.log(who, 'pairing.code_claim', {
    code_id: claimed.id,
    target_user: claimed.user,
    device_class: claimed.deviceClass,
    fingerprint: claim.fingerprint,
    transport: active.session.transportKind,
    build: active.session.peerBuild,
  });
  send(
    {
      ok: true,
      status: PairReplyStatus.Pending,
      hubId: identity.hubId,
      request: { id: claimed.id, user: claimed.user, deviceClass: claimed.deviceClass, decideBy: claim.decideBy },
    },
    false,
  );
  // The session waits for the decision, not the pairing-only idle timeout:
  // at decideBy the claim lapses (its outcome is then `expired`).
  if (active.pairingTimer !== undefined) clearTimeout(active.pairingTimer);
  active.pairingTimer = setTimeout(
    () => {
      access.pairCodes.prune();
      active.pairingTimer = setTimeout(() => {
        if (active.closed) return;
        active.session.close(HublinkCloseReason.PairingTimeout);
        ctx.finishSession(active, HublinkCloseReason.PairingTimeout);
      }, DECISION_GRACE_MS);
      (active.pairingTimer as { unref?: () => void }).unref?.();
    },
    access.pairCodes.remainingMs(claimed.id) + 25,
  );
  (active.pairingTimer as { unref?: () => void }).unref?.();

  let outcome: PairCodeOutcome;
  try {
    outcome = await access.pairCodes.outcome(claimed.id, active.abort.signal);
  } catch {
    return; // the session ended first; an approval pairs the device all the same
  }
  if (active.closed) return;
  if (outcome === 'approved') {
    const decided = access.pairCodes.get(claimed.id);
    end(
      {
        ok: true,
        status: PairReplyStatus.Approved,
        hubId: identity.hubId,
        device: { id: decided?.deviceId ?? '', user: claimed.user, deviceClass: claimed.deviceClass },
      },
      HublinkCloseReason.Paired,
    );
    return;
  }
  end(
    outcome === 'rejected'
      ? pairRefusal(identity.hubId, PairingErrorCode.Rejected, 'the pairing was declined')
      : pairRefusal(identity.hubId, PairingErrorCode.CodeExpired, 'no administrator approved the pairing in time'),
    HublinkCloseReason.PairingDone,
  );
}

/** Handles a stream opened on a `mode === 'pairing'` Hublink session. */
export function handlePairingStream(ctx: PairingStreamContext, active: ActiveSession, stream: MuxStream): void {
  if (stream.kind !== 'request') {
    stream.cancel(CancelCode.REFUSED, 'pairing_only');
    return;
  }
  if (active.activeRequests >= 4) {
    stream.cancel(CancelCode.REFUSED, 'too_many_requests');
    return;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(stream.openPayload.buffer, stream.openPayload.byteOffset, stream.openPayload.byteLength).toString('utf8'));
  } catch {
    stream.cancel(CancelCode.REFUSED, 'pairing_only');
    return;
  }
  const parsed = pairRequestEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    // Any normal HTTP request (`{ t: 'request', ... }`) or malformed envelope
    // is strictly refused in pairing-only mode.
    stream.cancel(CancelCode.REFUSED, 'pairing_only');
    return;
  }

  if (parsed.data.code !== undefined) {
    void claimWithCode(ctx, active, stream, { ...parsed.data, code: parsed.data.code });
    return;
  }

  active.activeRequests++;
  const reply = (r: PairReply) => stream.trySend(encodePairMessage(r), { fin: true });
  try {
    if (!active.peerPubkeyHex) throw new Fail('handshake_failed', 400, 'missing peer public key');
    checkPairRequest(ctx.getPolicy(), active);
    const deviceName = (parsed.data.deviceName ?? parsed.data.name ?? '').trim();
    const deviceClass: DeviceClass = parsed.data.deviceClass ?? 'desktop';
    // Bind pubkey strictly to the Noise-authenticated peerStaticPubKey.
    const request = ctx.opts.access.submitPairRequest({
      pubkey: active.peerPubkeyHex,
      deviceName,
      deviceClass,
      remote: active.remote ?? parsed.data.remote,
    });
    ctx.opts.audit.log(active.remote ? { remote: active.remote } : null, 'access.pair_request', {
      request_id: request.id,
      device_class: request.deviceClass,
      transport: active.session.transportKind,
      build: active.session.peerBuild,
    });
    reply({ ok: true, hubId: ctx.opts.identity.hubId, request });
  } catch (err) {
    const f = failOf(err);
    reply(pairRefusal(ctx.opts.identity.hubId, f.code, f.message));
  } finally {
    active.activeRequests = Math.max(0, active.activeRequests - 1);
  }
}
