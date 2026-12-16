import { expect, test } from 'bun:test';
import { channelPair } from '../channel.ts';
import { checkGuarded, testHub, waitFor } from '../testing.ts';
import { generateX25519KeyPair } from '#shared/proto/hublink/crypto.ts';
import { keyFingerprint, normalizePairingCode, PairingErrorCode } from '#shared/proto/pairing/request.ts';
import { PAIRING_OFFER_SCHEME, parsePairingOffer } from '#shared/proto/pairing/offer.ts';
import { ephemeralHubIdentity } from '../devices/index.ts';
import type { OfferEndpoints } from '../hublink/remote-types.ts';
import { Access, type DeviceClass } from './index.ts';
import { accessRoutes } from './routes.ts';

test('pairing codes require a published endpoint, follow the claimed key and notify open pages', async () => {
  let endpoints: OfferEndpoints = {};
  const identity = ephemeralHubIdentity();
  const access = new Access();
  const h = testHub({ features: [] });
  const { hub, audit } = h;
  const stop = accessRoutes(hub.http, { identity, access, pages: hub.pages, offerEndpoints: () => endpoints });
  const req = h.request;
  try {
    expect((await checkGuarded(h, { machine: 'local' })).problems).toEqual([]);
    const got: Array<Record<string, unknown>> = [];
    const { a, b } = channelPair();
    b.adopt(() => ({ message: (m) => void got.push(JSON.parse(m as string) as Record<string, unknown>), close: () => {} }));
    a.adopt((ch) => hub.pages.connect(ch, { client: 'remote', who: { user: 'boss' } }));

    // Nothing published: no code. SSH alone: a desktop code, never a phone's.
    const issue = (deviceClass: DeviceClass) =>
      req('POST', '/api/access/pair-codes', { user: 'owner', deviceClass: 'mobile', body: JSON.stringify({ deviceClass }) });
    expect(await (await issue('desktop')).json()).toMatchObject({ error: PairingErrorCode.RemoteNotPublished });
    endpoints = { ssh: { user: 'ann', host: 'hub.example', instance: 'dev', bin: '/opt/veldr/veldr' } };
    const phone = await issue('mobile');
    expect(phone.status).toBe(409);
    expect(await phone.json()).toMatchObject({ error: PairingErrorCode.RemoteNotPublished });
    expect(access.pairCodes.list()).toEqual([]);

    const pin = 'sha256/' + Buffer.alloc(32, 7).toString('base64');
    endpoints = { wss: [{ url: 'wss://hub.example:8443/hublink', pin }], ...endpoints };
    const res = await issue('mobile');
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      rev: number;
      code: { id: string; state: string; user: string; issuedBy: string };
      secret: string;
      offer: string;
    };
    expect(body.code).toMatchObject({ state: 'waiting', user: 'owner', issuedBy: 'owner' });
    const offer = parsePairingOffer(body.offer, Date.now());
    expect(offer).toMatchObject({
      hub: identity.hubId,
      key: Buffer.from(identity.staticKeyPair.publicKey).toString('base64url'),
      code: normalizePairingCode(body.secret),
      cls: 'mobile',
      wss: [{ url: 'wss://hub.example:8443/hublink', pin }],
    });
    // A phone gets no SSH target; the offer's text form is what the QR code holds.
    expect(offer.ssh).toBeUndefined();
    expect(body.offer).toStartWith(PAIRING_OFFER_SCHEME);
    expect(body).not.toHaveProperty('link');
    await waitFor('pair_code push', () => got.some((m) => m.t === 'access' && m.kind === 'pair_code'));

    const listed = (await (await req('GET', '/api/access/pair-codes', { desktop: true })).json()) as {
      codes: unknown[];
      limits: { max: number; ttlMs: number };
    };
    expect(listed.codes).toHaveLength(1);
    expect(listed.limits).toMatchObject({ max: 4, ttlMs: 5 * 60_000 });

    const cid = body.code.id;
    expect((await req('POST', `/api/access/pair-codes/${cid}/approve`, { desktop: true })).status).toBe(409);
    const kp = generateX25519KeyPair();
    const previous = access.devices.register({ pubkey: kp.publicKey, user: 'legacy', name: 'Previous phone', deviceClass: 'mobile' });
    access.claimPairCode({
      code: body.secret,
      pubkey: Buffer.from(kp.publicKey).toString('hex'),
      deviceName: 'Phone',
      deviceClass: 'mobile',
      transport: 'wss',
      limitKey: '192.0.2.1',
    });
    const one = (await (await req('GET', `/api/access/pair-codes/${cid}`, { desktop: true })).json()) as {
      code: { claim: { fingerprint: string } };
    };
    expect(one.code.claim.fingerprint).toBe(keyFingerprint(kp.publicKey));
    const approved = await req('POST', `/api/access/pair-codes/${cid}/approve`, { desktop: true });
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({
      approved: { deviceId: previous.id, userId: 'legacy', via: 'pair_code' },
      code: { state: 'approved', user: 'legacy' },
    });
    expect((await req('DELETE', `/api/access/pair-codes/${cid}`, { desktop: true })).status).toBe(404);

    const second = (await (await issue('desktop')).json()) as { code: { id: string }; offer: string };
    expect(parsePairingOffer(second.offer, Date.now()).ssh).toEqual({
      user: 'ann',
      host: 'hub.example',
      instance: 'dev',
      bin: '/opt/veldr/veldr',
    });
    const cancelled = await req('DELETE', `/api/access/pair-codes/${second.code.id}`, { desktop: true });
    expect(await cancelled.json()).toMatchObject({ code: { state: 'cancelled' } });

    const events = audit.records().map((r) => r.event);
    for (const e of ['access.pair_code_issue', 'access.pair_code_approve', 'access.pair_code_cancel']) expect(events).toContain(e);
    // The code itself is never audited.
    expect(JSON.stringify(audit.records())).not.toContain(normalizePairingCode(body.secret));
  } finally {
    stop();
  }
});
