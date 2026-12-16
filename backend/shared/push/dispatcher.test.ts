import { describe, expect, test } from 'bun:test';
import {
  ALLOWED_CLOUD_RELAY_KEYS,
  AgentPushDeduplicator,
  HubPushDispatcher,
  REALERT_MS,
  assertOpaqueCloudRelayPayload,
  eventIdKeyOf,
  generateHpkeKeyPair,
  openPushNotification,
  prepareDevicePush,
  type HubAgentStatusEvent,
  type MobilePushTarget,
} from './index.ts';

describe('AgentPushDeduplicator', () => {
  test('reuses chat watch semantics: suppresses initial done, notifies blocked, deduplicates status@seq, notifies a later turn', () => {
    let now = 1_700_000_000_000;
    const dedup = new AgentPushDeduplicator({ now: () => now });

    // Initial snapshot with done -> suppressed (already done before Hub started)
    const d1 = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'chat',
      agent: 'claude',
      chatId: 'c1',
      status: 'done',
      seq: 5,
      initial: true,
    });
    expect(d1.shouldNotify).toBe(false);
    if (!d1.shouldNotify) expect(d1.reason).toBe('initial_done_suppressed');

    // Initial snapshot with blocked -> notifies
    const d2 = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'chat',
      agent: 'claude',
      chatId: 'c2',
      status: 'blocked',
      seq: 10,
      initial: true,
    });
    expect(d2.shouldNotify).toBe(true);

    // Same blocked@10 -> suppressed
    const d3 = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'chat',
      agent: 'claude',
      chatId: 'c2',
      status: 'blocked',
      seq: 10,
    });
    expect(d3.shouldNotify).toBe(false);

    // Transition to done@11 -> notifies
    const d4 = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'chat',
      agent: 'claude',
      chatId: 'c2',
      status: 'done',
      seq: 11,
    });
    expect(d4.shouldNotify).toBe(true);

    // Same done@11 without gap -> suppressed
    const d5 = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'chat',
      agent: 'claude',
      chatId: 'c2',
      status: 'done',
      seq: 11,
    });
    expect(d5.shouldNotify).toBe(false);

    // The watch tells only transitions: done at a later seq is a later turn -> notifies
    now += 5_000;
    const d6 = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'chat',
      agent: 'claude',
      chatId: 'c2',
      status: 'done',
      seq: 14,
    });
    expect(d6.shouldNotify).toBe(true);
  });

  test('reuses terminal agent semantics: suppresses focused/seen done, redetected same status, and throttles repeated blocked until lookedAt or REALERT_MS', () => {
    let now = 1_700_000_000_000;
    const dedup = new AgentPushDeduplicator({ now: () => now });

    // Focused terminal done -> quiet
    expect(
      dedup.evaluate({
        hubId: 'hub_1',
        machineId: 'm1',
        source: 'terminal',
        agent: 'codex',
        terminal: '%1',
        status: 'done',
        turn: 1,
        focused: true,
      }).shouldNotify,
    ).toBe(false);

    // Redetected same status -> quiet
    const redetect = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'terminal',
      agent: 'codex',
      terminal: '%2',
      status: 'blocked',
      redetectedSameStatus: true,
    });
    expect(redetect.shouldNotify).toBe(false);
    if (!redetect.shouldNotify) expect(redetect.reason).toBe('redetected_quiet');

    // First blocked -> notifies
    const b1 = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'terminal',
      agent: 'codex',
      terminal: '%3',
      status: 'blocked',
      turn: 1,
    });
    expect(b1.shouldNotify).toBe(true);

    // Working then blocked again within REALERT_MS -> throttled
    now += 30_000;
    dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'terminal',
      agent: 'codex',
      terminal: '%3',
      status: 'working',
      turn: 2,
    });
    const b2 = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'terminal',
      agent: 'codex',
      terminal: '%3',
      status: 'blocked',
      turn: 2,
    });
    expect(b2.shouldNotify).toBe(false);
    if (!b2.shouldNotify) expect(b2.reason).toBe('blocked_throttled');

    // User looks at terminal -> next blocked notifies immediately
    dedup.markLookedAt(dedup.targetKeyFor({ source: 'terminal', machineId: 'm1', terminal: '%3' }));
    dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'terminal',
      agent: 'codex',
      terminal: '%3',
      status: 'working',
      turn: 3,
    });
    const b3 = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'terminal',
      agent: 'codex',
      terminal: '%3',
      status: 'blocked',
      turn: 3,
    });
    expect(b3.shouldNotify).toBe(true);

    // After REALERT_MS passes without lookedAt -> notifies again
    now += REALERT_MS + 1;
    dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'terminal',
      agent: 'codex',
      terminal: '%3',
      status: 'working',
      turn: 4,
    });
    const b4 = dedup.evaluate({
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'terminal',
      agent: 'codex',
      terminal: '%3',
      status: 'blocked',
      turn: 4,
    });
    expect(b4.shouldNotify).toBe(true);
  });

  test('deduplicates explicit identical eventId across calls', () => {
    const dedup = new AgentPushDeduplicator();
    const base: HubAgentStatusEvent = {
      hubId: 'hub_1',
      machineId: 'm1',
      source: 'chat',
      agent: 'claude',
      chatId: 'c9',
      status: 'approval',
      seq: 1,
      eventId: 'evt-fixed-42',
    };
    expect(dedup.evaluate(base).shouldNotify).toBe(true);
    const second = dedup.evaluate({ ...base, seq: 2 });
    expect(second.shouldNotify).toBe(false);
    if (!second.shouldNotify) expect(second.reason).toBe('duplicate_event_id');
  });
});

describe('HubPushDispatcher', () => {
  test('posts strictly {routingId, eventId, ciphertext} with zero plaintext leakage to the configured relay', async () => {
    const phoneA = await generateHpkeKeyPair();
    const phoneB = await generateHpkeKeyPair();
    const targets: MobilePushTarget[] = [
      { deviceId: 'dev_a', routingId: 'rt_phone_a', pushPubkey: phoneA.publicKeyB64Url },
      { deviceId: 'dev_b', routingId: 'rt_phone_b', pushPubkey: phoneB.publicKeyB64Url },
    ];

    const sentRequests: Array<{ url: string; rawBody: string; parsed: Record<string, unknown>; auth: string | null }> = [];
    const dispatcher = new HubPushDispatcher({
      // This event and key yield a base64url ID ending in a literal underscore.
      eventIdKey: eventIdKeyOf(new Uint8Array(32).fill(22)),
      relay: () => ({ url: 'https://api.example.test/v1/push/relay', token: 'hub-session-token' }),
      fetchImpl: async (input, init) => {
        const rawBody = String(init?.body ?? '');
        const parsed = JSON.parse(rawBody) as Record<string, unknown>;
        const headers = new Headers(init?.headers);
        sentRequests.push({
          url: String(input),
          rawBody,
          parsed,
          auth: headers.get('authorization'),
        });
        return new Response(
          JSON.stringify({
            accepted: true,
            deduplicated: false,
            routingId: parsed.routingId,
            eventId: parsed.eventId,
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      },
    });

    const sensitiveTitle = 'TOP_SECRET_REPO_MIGRATION_42';
    const sensitiveDetail = 'Approve DROP TABLE staging_users on prod-bastion?';
    const res = await dispatcher.dispatchAgentEvent(
      {
        hubId: 'hub_alpha',
        hubName: 'Workstation Secret Name',
        machineId: 'prod-bastion',
        machineLabel: 'Production Bastion',
        source: 'chat',
        agent: 'claude',
        displayAgent: 'Claude Code',
        chatId: 'chat_99',
        status: 'blocked',
        seq: 17,
        title: sensitiveTitle,
        detail: sensitiveDetail,
        timestamp: 1_700_000_001_000,
      },
      targets,
    );

    expect(res.dispatched).toBe(true);
    expect(res.eventId?.endsWith('_')).toBe(true);
    expect(res.deliveries.length).toBe(2);
    expect(sentRequests.length).toBe(2);

    // Every request sent to Cloud Worker MUST carry ONLY {routingId, eventId, ciphertext}
    // and ZERO plaintext substrings!
    for (const req of sentRequests) {
      expect(req.url).toBe('https://api.example.test/v1/push/relay');
      expect(req.auth).toBe('Bearer hub-session-token');
      const keys = Object.keys(req.parsed).sort();
      expect(keys).toEqual([...ALLOWED_CLOUD_RELAY_KEYS].sort());
      assertOpaqueCloudRelayPayload(req.parsed);
      expect(res.eventId).toBe(req.parsed.eventId);

      expect(req.rawBody).not.toContain(sensitiveTitle);
      expect(req.rawBody).not.toContain(sensitiveDetail);
      expect(req.rawBody).not.toContain('Workstation Secret Name');
      expect(req.rawBody).not.toContain('Production Bastion');
      expect(req.rawBody).not.toContain('Claude Code');
    }

    // Per-device ciphertexts MUST be distinct (independent ephemeral HPKE keys).
    expect(sentRequests[0]!.parsed.ciphertext).not.toBe(sentRequests[1]!.parsed.ciphertext);

    // Each device can decrypt ONLY its own ciphertext using its non-extractable CryptoKey.
    const deliveryA = res.deliveries.find((d) => d.deviceId === 'dev_a')!;
    const deliveryB = res.deliveries.find((d) => d.deviceId === 'dev_b')!;

    const decryptedA = await openPushNotification({
      recipient: { privateKey: phoneA.privateKey, publicKey: phoneA.publicKeyRaw },
      eventId: deliveryA.eventId,
      ciphertext: deliveryA.relayPayload.ciphertext,
    });
    expect(decryptedA.title).toBe(sensitiveTitle);
    expect(decryptedA.body).toBe(sensitiveDetail);
    expect(decryptedA.chatId).toBe('chat_99');

    // Phone A CANNOT decrypt Phone B's ciphertext.
    await expect(
      openPushNotification({
        recipient: { privateKey: phoneA.privateKey, publicKey: phoneA.publicKeyRaw },
        eventId: deliveryB.eventId,
        ciphertext: deliveryB.relayPayload.ciphertext,
      }),
    ).rejects.toThrow();

    // Re-dispatching the exact same event is deduplicated locally (0 new HTTP requests).
    const dupRes = await dispatcher.dispatchAgentEvent(
      {
        hubId: 'hub_alpha',
        machineId: 'prod-bastion',
        source: 'chat',
        agent: 'claude',
        chatId: 'chat_99',
        status: 'blocked',
        seq: 17,
        title: sensitiveTitle,
        detail: sensitiveDetail,
      },
      targets,
    );
    expect(dupRes.dispatched).toBe(false);
    expect(sentRequests.length).toBe(2);
  });

  test('refuses mismatched, oversized and redirected relay replies without disabling the target', async () => {
    const phone = await generateHpkeKeyPair();
    for (const res of [
      Response.json({ accepted: true, eventId: 'another' }, { status: 202 }),
      new Response(' '.repeat(16385) + '{}', { status: 202 }),
      new Response(null, { status: 307 }),
      Response.json({ error: 'unexpected upstream text' }, { status: 503 }),
    ]) {
      let calls = 0;
      const dispatcher = new HubPushDispatcher({
        relay: () => ({ url: 'https://api.example.test/v1/push/relay', token: 'example' }),
        fetchImpl: async (_url, init) => {
          calls++;
          expect(init?.redirect).toBe('error');
          return res;
        },
      });
      const delivered = await dispatcher.dispatchAgentEvent(
        { hubId: 'h', machineId: 'm', source: 'chat', agent: 'claude', chatId: 'c1', status: 'done', seq: 2 },
        [{ deviceId: 'dev', routingId: 'rt_1', pushPubkey: phone.publicKeyB64Url }],
      );
      expect(calls).toBe(1);
      expect(delivered.deliveries[0]).toMatchObject({ status: 'failed', shouldDisableTarget: false });
      expect(delivered.deliveries[0].errorCode).not.toContain('unexpected');
    }
  });

  test('marks revoked (403 device_revoked) and expired (410) mobile targets with shouldDisableTarget', async () => {
    const kpRevoked = await generateHpkeKeyPair();
    const kpExpired = await generateHpkeKeyPair();
    const dispatcher = new HubPushDispatcher({
      relay: () => ({ url: 'https://api.example.test/v1/push/relay', token: 't' }),
      fetchImpl: async (_input, init) => {
        const body = JSON.parse(String(init?.body)) as { routingId: string };
        if (body.routingId === 'rt_revoked') {
          return new Response(JSON.stringify({ error: 'device_revoked' }), { status: 403 });
        }
        return new Response(JSON.stringify({ error: 'push_subscription_disabled' }), { status: 410 });
      },
    });

    const res = await dispatcher.dispatchAgentEvent(
      {
        hubId: 'hub_1',
        machineId: 'm1',
        source: 'chat',
        agent: 'claude',
        chatId: 'c1',
        status: 'done',
        seq: 2,
      },
      [
        { deviceId: 'dev_rev', routingId: 'rt_revoked', pushPubkey: kpRevoked.publicKeyB64Url },
        { deviceId: 'dev_exp', routingId: 'rt_expired', pushPubkey: kpExpired.publicKeyB64Url },
      ],
    );

    expect(res.dispatched).toBe(false);
    const rev = res.deliveries.find((d) => d.deviceId === 'dev_rev')!;
    const exp = res.deliveries.find((d) => d.deviceId === 'dev_exp')!;
    expect(rev.status).toBe('revoked');
    expect(rev.shouldDisableTarget).toBe(true);
    expect(exp.status).toBe('disabled');
    expect(exp.shouldDisableTarget).toBe(true);
  });

  test('sends nothing while no Cloud relay is configured or signed in', async () => {
    const phone = await generateHpkeKeyPair();
    let calls = 0;
    let relay: { url: string; token: string } | null = null;
    const dispatcher = new HubPushDispatcher({
      relay: () => relay,
      fetchImpl: async () => {
        calls++;
        return new Response('{}', { status: 202 });
      },
    });
    const target = { deviceId: 'dev_1', routingId: 'rt_1', pushPubkey: phone.publicKeyB64Url };
    const res = await dispatcher.dispatchAgentEvent(
      { hubId: 'hub_1', machineId: 'm1', source: 'chat', agent: 'claude', chatId: 'c1', status: 'blocked', seq: 3 },
      [target],
    );
    expect(res.suppressedReason).toBe('no_relay');
    expect(calls).toBe(0);

    relay = { url: 'https://cloud.example.test/v1/push/relay', token: 't' };
    const later = await dispatcher.dispatchAgentEvent(
      { hubId: 'hub_1', machineId: 'm1', source: 'chat', agent: 'claude', chatId: 'c1', status: 'done', seq: 4 },
      [target],
    );
    expect(later.dispatched).toBe(true);
    expect(calls).toBe(1);
  });

  test("names each terminal turn's transition apart, so the Cloud's 24 h eventId deduplication keeps later turns", () => {
    let now = 1_700_000_000_000;
    const dedup = new AgentPushDeduplicator({ now: () => now });
    const ev = (status: string) => ({ hubId: 'h', machineId: 'm1', source: 'terminal' as const, agent: 'codex', terminal: '%1', status });
    const first = dedup.evaluate(ev('done'));
    now += 60_000;
    dedup.evaluate(ev('working'));
    now += 60_000;
    const second = dedup.evaluate(ev('done'));
    expect(first.shouldNotify && second.shouldNotify).toBe(true);
    if (first.shouldNotify && second.shouldNotify) expect(first.eventId).not.toBe(second.eventId);
  });

  test("keys the event ids with the hub's key: the Cloud sees no hub, machine, chat or terminal, the same id after a restart", () => {
    const now = 1_700_000_000_000;
    const key = eventIdKeyOf(new Uint8Array(32).fill(7));
    const ev = {
      hubId: 'hub_secret',
      machineId: 'workstation',
      source: 'chat' as const,
      agent: 'claude',
      chatId: 'c_private',
      status: 'blocked',
      seq: 9,
    };
    const decide = (k?: Uint8Array) => new AgentPushDeduplicator({ now: () => now, ...(k ? { eventIdKey: k } : {}) }).evaluate(ev);
    const keyed = decide(key);
    expect(keyed.shouldNotify).toBe(true);
    if (!keyed.shouldNotify) return;
    expect(keyed.eventId).toMatch(/^e[A-Za-z0-9_-]{32}$/);
    for (const name of ['hub_secret', 'workstation', 'c_private', 'blocked']) expect(keyed.eventId).not.toContain(name);
    // The same event, the hub started again with its identity: the same id, which the Cloud drops as relayed.
    expect(decide(eventIdKeyOf(new Uint8Array(32).fill(7)))).toMatchObject({ eventId: keyed.eventId });
    // Another hub's key, or none (its name): another id.
    expect(decide(eventIdKeyOf(new Uint8Array(32).fill(8)))).not.toMatchObject({ eventId: keyed.eventId });
    expect(decide()).toMatchObject({ eventId: 'chat.hub_secret.workstation.c_private.blocked.9' });
  });

  test('normalizes unsanitized eventId before sealing in prepareDevicePush so outer eventId matches HPKE AAD', async () => {
    const phone = await generateHpkeKeyPair();
    const unsanitizedEventId = 'chat/hub 1/machine#alpha/weird event id with spaces!';
    const prepared = await prepareDevicePush({
      target: {
        deviceId: 'dev_1',
        routingId: 'rt_1',
        pushPubkey: phone.publicKeyB64Url,
      },
      payload: {
        v: 1,
        eventId: unsanitizedEventId,
        hubId: 'hub_1',
        machineId: 'm1',
        kind: 'approval',
        agent: 'claude',
        title: 'Approval required',
        body: 'Run deploy?',
        tag: 'hub_1|chat:m1:c1',
        timestamp: 1_700_000_000_000,
      },
    });

    expect(prepared.eventId).not.toBe(unsanitizedEventId);
    expect(prepared.relayPayload.eventId).toBe(prepared.eventId);

    // Decrypting with outer relayPayload.eventId MUST succeed (AAD & inner eventId aligned).
    const opened = await openPushNotification({
      recipient: { privateKey: phone.privateKey, publicKey: phone.publicKeyRaw },
      eventId: prepared.relayPayload.eventId,
      ciphertext: prepared.relayPayload.ciphertext,
    });
    expect(opened.eventId).toBe(prepared.relayPayload.eventId);
    expect(opened.title).toBe('Approval required');
  });
});
