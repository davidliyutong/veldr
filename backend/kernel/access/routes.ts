import { z } from 'zod';
import { normalizePairingCode, PairingErrorCode } from '#shared/proto/pairing/request.ts';
import {
  cleanHubName,
  encodePairingOffer,
  PAIRING_OFFER_TYPE,
  PAIRING_OFFER_VERSION,
  type PairingOffer,
} from '#shared/proto/pairing/offer.ts';
import type { HubIdentity } from '../devices/identity.ts';
import { Fail } from '../fail.ts';
import { hubName } from '../hublink/hubname.ts';
import type { OfferEndpoints } from '../hublink/remote-types.ts';
import { jsonBody, routeMeta, type Http } from '../http/app.ts';
import type { Pages } from '../pages.ts';
import {
  DEVICE_CLASSES,
  MAX_LIVE_PAIR_CODES,
  MAX_PENDING_PAIR_REQUESTS,
  PAIR_CODE_APPROVAL_MS,
  PAIR_CODE_TTL_MS,
  PAIR_REQUEST_TTL_MS,
  type Access,
  type PairCodeView,
} from './index.ts';

export interface AccessRoutesDeps {
  access: Access;
  pages: Pages;
  /** The hub's identity, which pairing offers name. */
  identity?: HubIdentity;
  /** Where pairing offers say the hub is reached (kernel/hublink/publisher.ts);
   * none: the hub is not published and issues no pairing codes. */
  offerEndpoints?: () => OfferEndpoints;
  /** The hub's name in pairing offers (default: the computer's,
   * kernel/hublink/hubname.ts). */
  hubName?: () => string;
}

/** offer in its text form, without what of its SSH target the offer's
 * format refuses (an account or host name it does not take), or without
 * the SSH target, before giving up. */
function encodeOffer(offer: PairingOffer): string {
  const tries: PairingOffer[] = [offer];
  if (offer.ssh) {
    const { user: _user, host: _host, ...rest } = offer.ssh;
    tries.push({ ...offer, ssh: rest });
    const { ssh: _ssh, ...noSsh } = offer;
    if (offer.wss) tries.push(noSsh);
  }
  let last: unknown;
  for (const t of tries) {
    try {
      return encodePairingOffer(t);
    } catch (e) {
      last = e;
    }
  }
  throw new Fail(PairingErrorCode.RemoteNotPublished, 409, `the hub's endpoints cannot be offered: ${(last as Error).message}`);
}

const issuePairCodeSchema = z.object({ deviceClass: z.enum(DEVICE_CLASSES) });

export function accessRoutes(http: Http, deps: AccessRoutesDeps): () => void {
  const { app } = http;
  const { access, pages, identity, offerEndpoints } = deps;
  const accessMeta = routeMeta({ owner: 'backend', operation: 'access' });

  app.get('/api/access', accessMeta, (c) => {
    return c.json({
      rev: access.rev,
      readOnly: access.readOnly,
      pendingPairRequests: access.listPendingPairRequests(),
      limits: {
        maxPendingPairRequests: MAX_PENDING_PAIR_REQUESTS,
        pairRequestTtlMs: PAIR_REQUEST_TTL_MS,
      },
    });
  });

  app.post(
    '/api/access/pair-requests/:rid/approve',
    accessMeta,
    http.mutating('access.pair_approve'),
    jsonBody(z.object({}), { code: 'invalid', limit: 4 << 10 }),
    (c) => {
      const rid = c.req.param('rid') ?? '';
      const approved = access.approvePairRequest(rid);
      Object.assign(c.var.audit, {
        request_id: approved.requestId,
        target_user: approved.userId,
        device_class: approved.deviceClass,
      });
      return c.json({ rev: access.rev, approved });
    },
  );

  app.delete('/api/access/pair-requests/:rid', accessMeta, http.mutating('access.pair_reject'), (c) => {
    const rid = c.req.param('rid') ?? '';
    access.rejectPairRequest(rid);
    Object.assign(c.var.audit, { request_id: rid });
    return c.json({ rev: access.rev, rejected: rid });
  });

  // ---- One-time pairing codes ----

  const codeLimits = () => {
    const lockedUntil = access.pairCodes.lockedUntil();
    return {
      max: MAX_LIVE_PAIR_CODES,
      ttlMs: PAIR_CODE_TTL_MS,
      approvalMs: PAIR_CODE_APPROVAL_MS,
      ...(lockedUntil !== undefined ? { lockedUntil } : {}),
    };
  };

  /** Pairing code cid, or not_found. */
  const codeOf = (cid: string): PairCodeView => {
    const code = access.pairCodes.get(cid);
    if (!code) throw new Fail('not_found', 404, `pairing code ${cid} not found`);
    return code;
  };

  app.get('/api/access/pair-codes', accessMeta, (c) => {
    return c.json({ rev: access.rev, codes: access.pairCodes.list(), limits: codeLimits() });
  });

  app.post(
    '/api/access/pair-codes',
    accessMeta,
    http.mutating('access.pair_code_issue'),
    jsonBody(issuePairCodeSchema, { code: 'invalid', limit: 4 << 10 }),
    (c) => {
      const { deviceClass: cls } = c.req.valid('json');
      // A phone reaches the hub over WSS only; a desktop app over WSS or SSH.
      const endpoints = offerEndpoints?.() ?? {};
      const wss = endpoints.wss?.length ? endpoints.wss : undefined;
      const ssh = cls === 'desktop' ? endpoints.ssh : undefined;
      if (!identity || (!wss && !ssh)) {
        throw new Fail(
          PairingErrorCode.RemoteNotPublished,
          409,
          cls === 'mobile' ? 'a phone pairs over the WSS endpoint, which is off' : 'neither SSH nor the WSS endpoint is on',
        );
      }
      const issuer = c.var.who.user ?? c.var.client;
      const { view, secret } = access.issuePairCode({ deviceClass: cls, issuer });
      let offer: string;
      try {
        const name = deps.hubName ? cleanHubName(deps.hubName()) : hubName('');
        offer = encodeOffer({
          v: PAIRING_OFFER_VERSION,
          t: PAIRING_OFFER_TYPE,
          hub: identity.hubId,
          key: Buffer.from(identity.staticKeyPair.publicKey).toString('base64url'),
          ...(name ? { name } : {}),
          code: normalizePairingCode(secret),
          exp: view.expiresAt,
          cls,
          ...(wss ? { wss } : {}),
          ...(ssh ? { ssh } : {}),
        });
      } catch (e) {
        access.cancelPairCode(view.id);
        throw e;
      }
      Object.assign(c.var.audit, { code_id: view.id, target_user: view.user, device_class: view.deviceClass });
      return c.json(
        {
          rev: access.rev,
          code: view,
          secret,
          offer,
        },
        201,
      );
    },
  );

  app.get('/api/access/pair-codes/:cid', accessMeta, (c) => {
    return c.json({ rev: access.rev, code: codeOf(c.req.param('cid') ?? '') });
  });

  app.post('/api/access/pair-codes/:cid/approve', accessMeta, http.mutating('access.pair_code_approve'), (c) => {
    const cid = c.req.param('cid') ?? '';
    const { approved, code } = access.approvePairCode(cid);
    Object.assign(c.var.audit, {
      code_id: cid,
      target_user: approved.userId,
      device: approved.deviceId,
      device_class: approved.deviceClass,
      fingerprint: code.claim.fingerprint,
    });
    return c.json({ rev: access.rev, approved, code });
  });

  app.delete('/api/access/pair-codes/:cid', accessMeta, http.mutating('access.pair_code_cancel'), (c) => {
    const cid = c.req.param('cid') ?? '';
    const code = access.cancelPairCode(cid);
    Object.assign(c.var.audit, { code_id: cid, state: code.state });
    return c.json({ rev: access.rev, code });
  });

  return access.onChange((ev) => pages.broadcast({ t: 'access', ...ev }));
}
