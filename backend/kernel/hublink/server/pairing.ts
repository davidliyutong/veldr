// Pairing-only Hublink stream handler: pending pair requests (without code)
// and one-time pairing-code claims awaiting approval.
import { z } from 'zod';
import { CancelCode } from '#shared/proto/hublink/frame.ts';
import type { MuxStream } from '#shared/proto/hublink/mux.ts';
import { PAIR_REQUEST_TYPE, PairingErrorCode, PairReplyStatus, encodePairMessage, type PairReply } from '#shared/proto/pairing/request.ts';
import { DEVICE_CLASSES, PairCodeFail, type SubmitPairRequestInput, type PairCodeOutcome } from '../../access/index.ts';
import { Fail, failOf } from '../../fail.ts';
import type { HublinkPolicy } from '../remote-types.ts';
import {
  HublinkCloseReason,
  claimTransportOf,
  decodeOpenObject,
  pairRefusal,
  remoteHost,
  type PairingSession,
  type HublinkServerOptions,
} from './types.ts';

/** How long a pairing-only session stays after its final pair reply, for
 * the reply to reach the device, before the hub closes it. */
const CLOSE_AFTER_REPLY_MS = 500;
/** How long past a claim's decideBy the session stays before it is closed
 * even if its reply could not be sent. */
const DECISION_GRACE_MS = 5_000;

// The legacy request's fields stay accepted: `name` beside `deviceName`, and
// a client-supplied `remote` the hub uses only when it observed none.
const pairRequestEnvelopeSchema = z.object({
  t: z.literal(PAIR_REQUEST_TYPE),
  deviceName: z.string().min(1).max(128).optional(),
  name: z.string().min(1).max(128).optional(),
  deviceClass: z.enum(DEVICE_CLASSES).optional(),
  remote: z.string().max(128).optional(),
  code: z.string().max(32).optional(),
});

export interface PairingStreamContext {
  readonly opts: Pick<HublinkServerOptions, 'access' | 'audit' | 'identity'>;
  readonly policy: HublinkPolicy;
}

/** Refuses a pair request without a code the policy does not take from
 * this session: one is taken over a relay or client.sock while pair
 * requests are on, and never over WSS or another network transport. */
function checkPairRequest(policy: HublinkPolicy, active: PairingSession): void {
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
function limitKeyOf(active: PairingSession): string {
  if (active.entry === 'relay') return 'ssh';
  if (active.entry === 'local') return 'local';
  return remoteHost(active.remote) || active.session.transportKind;
}

/** Each phase replaces the previous deadline. PairCodes owns the decision itself. */
export function closePairingAfter(active: PairingSession, ms: number, reason: string = HublinkCloseReason.PairingTimeout): void {
  if (active.abort.signal.aborted) return;
  clearTimeout(active.pairingTimer);
  active.pairingTimer = setTimeout(() => active.session.close(reason), ms);
  active.pairingTimer.unref?.();
}

/** Bind one code to the authenticated key. The pending reply keeps the
 * stream open until the decision, then the device must reconnect. */
async function claimWithCode(
  ctx: PairingStreamContext,
  active: PairingSession,
  stream: MuxStream,
  req: SubmitPairRequestInput & { code: string },
): Promise<void> {
  const { access, audit, identity } = ctx.opts;
  const send = (r: PairReply, fin: boolean) => stream.trySend(encodePairMessage(r), { fin });
  const end = (r: PairReply, reason: string) => {
    send(r, true);
    closePairingAfter(active, CLOSE_AFTER_REPLY_MS, reason);
  };
  if (active.codeAttempted) {
    send(pairRefusal(identity.hubId, PairingErrorCode.CodeAttempts, 'one pairing code per session'), true);
    return;
  }
  active.codeAttempted = true;
  const who = active.remote ? { remote: active.remote } : null;
  let claimed;
  try {
    if (!ctx.policy.pairingCode) throw new Fail(PairingErrorCode.CodeDisabled, 403, 'pairing codes are off');
    claimed = access.claimPairCode({
      ...req,
      transport: claimTransportOf(active.session.transportKind),
      // Display only an address observed by the hub.
      remote: active.remote,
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
        device_class: req.deviceClass,
        transport: active.session.transportKind,
        build: active.session.peerBuild,
        ...(report?.suppressed ? { suppressed: report.suppressed } : {}),
        ...(report?.burned ? { burned: report.burned } : {}),
      });
    }
    end(pairRefusal(identity.hubId, f.code, f.message), HublinkCloseReason.PairingDone);
    return;
  }
  const claim = claimed.claim;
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
  closePairingAfter(active, access.pairCodes.remainingMs(claimed.id) + DECISION_GRACE_MS);

  let outcome: PairCodeOutcome;
  try {
    outcome = await access.pairCodes.outcome(claimed.id, active.abort.signal);
  } catch {
    return; // the session ended first; an approval pairs the device all the same
  }
  if (active.abort.signal.aborted) return;
  if (outcome.state === 'approved') {
    end(
      {
        ok: true,
        status: PairReplyStatus.Approved,
        hubId: identity.hubId,
        device: { id: outcome.deviceId, user: outcome.user, deviceClass: outcome.deviceClass },
      },
      HublinkCloseReason.Paired,
    );
    return;
  }
  end(
    outcome.state === 'rejected'
      ? pairRefusal(identity.hubId, PairingErrorCode.Rejected, 'the pairing was declined')
      : pairRefusal(identity.hubId, PairingErrorCode.CodeExpired, 'pairing was not approved in time'),
    HublinkCloseReason.PairingDone,
  );
}

/** Handles a stream opened on a `mode === 'pairing'` Hublink session. */
export function handlePairingStream(ctx: PairingStreamContext, active: PairingSession, stream: MuxStream): void {
  if (stream.kind !== 'request') {
    stream.cancel(CancelCode.REFUSED, 'pairing_only');
    return;
  }
  const parsed = pairRequestEnvelopeSchema.safeParse(decodeOpenObject(stream.openPayload));
  if (!parsed.success) {
    // Any normal HTTP request (`{ t: 'request', ... }`) or malformed envelope
    // is strictly refused in pairing-only mode.
    stream.cancel(CancelCode.REFUSED, 'pairing_only');
    return;
  }

  const { code, deviceName, name, deviceClass = 'desktop', remote } = parsed.data;
  const peer = { pubkey: active.peerPubkeyHex, deviceName: (deviceName ?? name ?? '').trim(), deviceClass };
  if (code !== undefined) {
    void claimWithCode(ctx, active, stream, { ...peer, code });
    return;
  }

  const reply = (r: PairReply) => stream.trySend(encodePairMessage(r), { fin: true });
  try {
    checkPairRequest(ctx.policy, active);
    const request = ctx.opts.access.submitPairRequest({ ...peer, remote: active.remote ?? remote });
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
  }
}
