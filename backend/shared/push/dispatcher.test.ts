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

const BASE_TIME = 1_700_000_000_000;
const RELAY_URL = 'https://api.example.test/v1/push/relay';

function chatEvent(overrides: Partial<HubAgentStatusEvent> = {}): HubAgentStatusEvent {
  return {
    hubId: 'hub_1',
    machineId: 'm1',
    source: 'chat',
    agent: 'claude',
    chatId: 'c1',
    status: 'done',
    seq: 1,
    ...overrides,
  };
}

function terminalEvent(overrides: Partial<HubAgentStatusEvent> = {}): HubAgentStatusEvent {
  return {
    hubId: 'hub_1',
    machineId: 'm1',
    source: 'terminal',
    agent: 'codex',
    terminal: '%1',
    status: 'done',
    ...overrides,
  };
}

async function makePhone(deviceId: string, routingId: string) {
  const kp = await generateHpkeKeyPair();
  const target: MobilePushTarget = { deviceId, routingId, pushPubkey: kp.publicKeyB64Url };
  const open = (eventId: string, ciphertext: string) =>
    openPushNotification({
      recipient: { privateKey: kp.privateKey, publicKey: kp.publicKeyRaw },
      eventId,
      ciphertext,
    });
  return { kp, target, open };
}

interface RecordedRelayRequest {
  url: string;
  rawBody: string;
  parsed: Record<string, unknown>;
  auth: string | null;
  redirect: string | undefined;
}

function makeRelayDispatcher(
  opts: {
    eventIdKey?: Uint8Array;
    relay?: () => { url: string; token: string } | null;
    respond?: (req: RecordedRelayRequest) => Response;
  } = {},
) {
  const sent: RecordedRelayRequest[] = [];
  const dispatcher = new HubPushDispatcher({
    ...(opts.eventIdKey ? { eventIdKey: opts.eventIdKey } : {}),
    relay: opts.relay ?? (() => ({ url: RELAY_URL, token: 'hub-session-token' })),
    fetchImpl: async (input, init) => {
      const rawBody = String(init?.body ?? '');
      const parsed = JSON.parse(rawBody) as Record<string, unknown>;
      const headers = new Headers(init?.headers);
      const record: RecordedRelayRequest = {
        url: String(input),
        rawBody,
        parsed,
        auth: headers.get('authorization'),
        redirect: init?.redirect,
      };
      sent.push(record);
      if (opts.respond) return opts.respond(record);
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
  return { dispatcher, sent };
}

describe('AgentPushDeduplicator', () => {
  test('reuses chat watch semantics: suppresses initial done, notifies blocked, deduplicates status@seq, notifies a later turn', () => {
    let now = BASE_TIME;
    const dedup = new AgentPushDeduplicator({ now: () => now });

    // Initial snapshot with done -> suppressed (already done before Hub started)
    const d1 = dedup.evaluate(chatEvent({ chatId: 'c1', status: 'done', seq: 5, initial: true }));
    expect(d1.shouldNotify).toBe(false);
    if (!d1.shouldNotify) expect(d1.reason).toBe('initial_done_suppressed');

    // Initial snapshot with blocked -> notifies
    expect(dedup.evaluate(chatEvent({ chatId: 'c2', status: 'blocked', seq: 10, initial: true })).shouldNotify).toBe(true);

    // Same blocked@10 -> suppressed
    expect(dedup.evaluate(chatEvent({ chatId: 'c2', status: 'blocked', seq: 10 })).shouldNotify).toBe(false);

    // Transition to done@11 -> notifies
    expect(dedup.evaluate(chatEvent({ chatId: 'c2', status: 'done', seq: 11 })).shouldNotify).toBe(true);

    // Same done@11 without gap -> suppressed
    expect(dedup.evaluate(chatEvent({ chatId: 'c2', status: 'done', seq: 11 })).shouldNotify).toBe(false);

    // The watch tells only transitions: done at a later seq is a later turn -> notifies
    now += 5_000;
    expect(dedup.evaluate(chatEvent({ chatId: 'c2', status: 'done', seq: 14 })).shouldNotify).toBe(true);
  });

  test('reuses terminal agent semantics: suppresses focused/seen done, redetected same status, and throttles repeated blocked until lookedAt or REALERT_MS', () => {
    let now = BASE_TIME;
    const dedup = new AgentPushDeduplicator({ now: () => now });

    // Focused terminal done -> quiet
    expect(dedup.evaluate(terminalEvent({ terminal: '%1', status: 'done', turn: 1, focused: true })).shouldNotify).toBe(false);

    // Redetected same status -> quiet
    const redetect = dedup.evaluate(terminalEvent({ terminal: '%2', status: 'blocked', redetectedSameStatus: true }));
    expect(redetect.shouldNotify).toBe(false);
    if (!redetect.shouldNotify) expect(redetect.reason).toBe('redetected_quiet');

    // First blocked -> notifies
    expect(dedup.evaluate(terminalEvent({ terminal: '%3', status: 'blocked', turn: 1 })).shouldNotify).toBe(true);

    // Working then blocked again within REALERT_MS -> throttled
    now += 30_000;
    dedup.evaluate(terminalEvent({ terminal: '%3', status: 'working', turn: 2 }));
    const b2 = dedup.evaluate(terminalEvent({ terminal: '%3', status: 'blocked', turn: 2 }));
    expect(b2.shouldNotify).toBe(false);
    if (!b2.shouldNotify) expect(b2.reason).toBe('blocked_throttled');

    // User looks at terminal -> next blocked notifies immediately
    dedup.markLookedAt(dedup.targetKeyFor({ source: 'terminal', machineId: 'm1', terminal: '%3' }));
    dedup.evaluate(terminalEvent({ terminal: '%3', status: 'working', turn: 3 }));
    expect(dedup.evaluate(terminalEvent({ terminal: '%3', status: 'blocked', turn: 3 })).shouldNotify).toBe(true);

    // After REALERT_MS passes without lookedAt -> notifies again
    now += REALERT_MS + 1;
    dedup.evaluate(terminalEvent({ terminal: '%3', status: 'working', turn: 4 }));
    expect(dedup.evaluate(terminalEvent({ terminal: '%3', status: 'blocked', turn: 4 })).shouldNotify).toBe(true);
  });

  test('deduplicates explicit identical eventId across calls', () => {
    const dedup = new AgentPushDeduplicator();
    const base = chatEvent({ chatId: 'c9', status: 'approval', seq: 1, eventId: 'evt-fixed-42' });
    expect(dedup.evaluate(base).shouldNotify).toBe(true);
    const second = dedup.evaluate({ ...base, seq: 2 });
    expect(second.shouldNotify).toBe(false);
    if (!second.shouldNotify) expect(second.reason).toBe('duplicate_event_id');
  });
});

describe('HubPushDispatcher', () => {
  test('posts strictly {routingId, eventId, ciphertext} with zero plaintext leakage to the configured relay', async () => {
    const phoneA = await makePhone('dev_a', 'rt_phone_a');
    const phoneB = await makePhone('dev_b', 'rt_phone_b');
    const targets = [phoneA.target, phoneB.target];

    const { dispatcher, sent } = makeRelayDispatcher({
      // This event and key yield a base64url ID ending in a literal underscore.
      eventIdKey: eventIdKeyOf(new Uint8Array(32).fill(22)),
    });

    const sensitiveTitle = 'TOP_SECRET_REPO_MIGRATION_42';
    const sensitiveDetail = 'Approve DROP TABLE staging_users on prod-bastion?';
    const event = chatEvent({
      hubId: 'hub_alpha',
      hubName: 'Workstation Secret Name',
      machineId: 'prod-bastion',
      machineLabel: 'Production Bastion',
      displayAgent: 'Claude Code',
      chatId: 'chat_99',
      status: 'blocked',
      seq: 17,
      title: sensitiveTitle,
      detail: sensitiveDetail,
      timestamp: BASE_TIME + 1_000,
    });
    const res = await dispatcher.dispatchAgentEvent(event, targets);

    expect(res.dispatched).toBe(true);
    expect(res.eventId?.endsWith('_')).toBe(true);
    expect(res.deliveries.length).toBe(2);
    expect(sent.length).toBe(2);

    // Every request sent to Cloud Worker MUST carry ONLY {routingId, eventId, ciphertext}
    // and ZERO plaintext substrings!
    for (const req of sent) {
      expect(req.url).toBe(RELAY_URL);
      expect(req.auth).toBe('Bearer hub-session-token');
      expect(Object.keys(req.parsed).sort()).toEqual([...ALLOWED_CLOUD_RELAY_KEYS].sort());
      assertOpaqueCloudRelayPayload(req.parsed);
      expect(res.eventId).toBe(req.parsed.eventId);

      for (const secret of [sensitiveTitle, sensitiveDetail, 'Workstation Secret Name', 'Production Bastion', 'Claude Code']) {
        expect(req.rawBody).not.toContain(secret);
      }
    }

    // Per-device ciphertexts MUST be distinct (independent ephemeral HPKE keys).
    expect(sent[0]!.parsed.ciphertext).not.toBe(sent[1]!.parsed.ciphertext);

    // Each device can decrypt ONLY its own ciphertext using its non-extractable CryptoKey.
    const deliveryA = res.deliveries.find((d) => d.deviceId === 'dev_a')!;
    const deliveryB = res.deliveries.find((d) => d.deviceId === 'dev_b')!;

    const decryptedA = await phoneA.open(deliveryA.eventId, deliveryA.relayPayload.ciphertext);
    expect(decryptedA.title).toBe(sensitiveTitle);
    expect(decryptedA.body).toBe(sensitiveDetail);
    expect(decryptedA.chatId).toBe('chat_99');

    // Phone A CANNOT decrypt Phone B's ciphertext.
    await expect(phoneA.open(deliveryB.eventId, deliveryB.relayPayload.ciphertext)).rejects.toThrow();

    // Re-dispatching the exact same event is deduplicated locally (0 new HTTP requests).
    const dupRes = await dispatcher.dispatchAgentEvent(
      chatEvent({
        hubId: 'hub_alpha',
        machineId: 'prod-bastion',
        chatId: 'chat_99',
        status: 'blocked',
        seq: 17,
        title: sensitiveTitle,
        detail: sensitiveDetail,
      }),
      targets,
    );
    expect(dupRes.dispatched).toBe(false);
    expect(sent.length).toBe(2);
  });

  test.each([
    { name: 'mismatched eventId reply', response: () => Response.json({ accepted: true, eventId: 'another' }, { status: 202 }) },
    { name: 'oversized relay reply', response: () => new Response(' '.repeat(16385) + '{}', { status: 202 }) },
    { name: 'redirected relay reply (307)', response: () => new Response(null, { status: 307 }) },
    { name: 'upstream 503 error reply', response: () => Response.json({ error: 'unexpected upstream text' }, { status: 503 }) },
  ])('refuses $name without disabling the target', async ({ response }) => {
    const phone = await makePhone('dev', 'rt_1');
    const { dispatcher, sent } = makeRelayDispatcher({
      relay: () => ({ url: RELAY_URL, token: 'example' }),
      respond: () => response(),
    });
    const delivered = await dispatcher.dispatchAgentEvent(chatEvent({ hubId: 'h', machineId: 'm', seq: 2 }), [phone.target]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.redirect).toBe('error');
    expect(delivered.deliveries[0]).toMatchObject({ status: 'failed', shouldDisableTarget: false });
    expect(delivered.deliveries[0].errorCode).not.toContain('unexpected');
  });

  test('marks revoked (403 device_revoked) and expired (410) mobile targets with shouldDisableTarget', async () => {
    const revPhone = await makePhone('dev_rev', 'rt_revoked');
    const expPhone = await makePhone('dev_exp', 'rt_expired');
    const { dispatcher } = makeRelayDispatcher({
      relay: () => ({ url: RELAY_URL, token: 't' }),
      respond: ({ parsed }) =>
        parsed.routingId === 'rt_revoked'
          ? new Response(JSON.stringify({ error: 'device_revoked' }), { status: 403 })
          : new Response(JSON.stringify({ error: 'push_subscription_disabled' }), { status: 410 }),
    });

    const res = await dispatcher.dispatchAgentEvent(chatEvent({ seq: 2 }), [revPhone.target, expPhone.target]);

    expect(res.dispatched).toBe(false);
    const rev = res.deliveries.find((d) => d.deviceId === 'dev_rev')!;
    const exp = res.deliveries.find((d) => d.deviceId === 'dev_exp')!;
    expect(rev.status).toBe('revoked');
    expect(rev.shouldDisableTarget).toBe(true);
    expect(exp.status).toBe('disabled');
    expect(exp.shouldDisableTarget).toBe(true);
  });

  test('sends nothing while no Cloud relay is configured or signed in', async () => {
    const phone = await makePhone('dev_1', 'rt_1');
    let relay: { url: string; token: string } | null = null;
    const { dispatcher, sent } = makeRelayDispatcher({
      relay: () => relay,
      respond: () => new Response('{}', { status: 202 }),
    });

    const res = await dispatcher.dispatchAgentEvent(chatEvent({ status: 'blocked', seq: 3 }), [phone.target]);
    expect(res.suppressedReason).toBe('no_relay');
    expect(sent).toHaveLength(0);

    relay = { url: 'https://cloud.example.test/v1/push/relay', token: 't' };
    const later = await dispatcher.dispatchAgentEvent(chatEvent({ status: 'done', seq: 4 }), [phone.target]);
    expect(later.dispatched).toBe(true);
    expect(sent).toHaveLength(1);
  });

  test("names each terminal turn's transition apart, so the Cloud's 24 h eventId deduplication keeps later turns", () => {
    let now = BASE_TIME;
    const dedup = new AgentPushDeduplicator({ now: () => now });
    const first = dedup.evaluate(terminalEvent({ hubId: 'h', status: 'done' }));
    now += 60_000;
    dedup.evaluate(terminalEvent({ hubId: 'h', status: 'working' }));
    now += 60_000;
    const second = dedup.evaluate(terminalEvent({ hubId: 'h', status: 'done' }));
    expect(first.shouldNotify && second.shouldNotify).toBe(true);
    if (first.shouldNotify && second.shouldNotify) expect(first.eventId).not.toBe(second.eventId);
  });

  test("keys the event ids with the hub's key: the Cloud sees no hub, machine, chat or terminal, the same id after a restart", () => {
    const key = eventIdKeyOf(new Uint8Array(32).fill(7));
    const ev = chatEvent({ hubId: 'hub_secret', machineId: 'workstation', chatId: 'c_private', status: 'blocked', seq: 9 });
    const decide = (k?: Uint8Array) => new AgentPushDeduplicator({ now: () => BASE_TIME, ...(k ? { eventIdKey: k } : {}) }).evaluate(ev);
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
    const phone = await makePhone('dev_1', 'rt_1');
    const unsanitizedEventId = 'chat/hub 1/machine#alpha/weird event id with spaces!';
    const prepared = await prepareDevicePush({
      target: phone.target,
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
        timestamp: BASE_TIME,
      },
    });

    expect(prepared.eventId).not.toBe(unsanitizedEventId);
    expect(prepared.relayPayload.eventId).toBe(prepared.eventId);

    // Decrypting with outer relayPayload.eventId MUST succeed (AAD & inner eventId aligned).
    const opened = await phone.open(prepared.relayPayload.eventId, prepared.relayPayload.ciphertext);
    expect(opened.eventId).toBe(prepared.relayPayload.eventId);
    expect(opened.title).toBe('Approval required');
  });

  test('offline mode suppresses push delivery without invoking relay or fetch', async () => {
    const phone = await makePhone('dev_offline', 'rt_offline');
    let fetches = 0;
    const dispatcher = new HubPushDispatcher({
      offline: true,
      relay: () => ({ url: RELAY_URL, token: 'tok' }),
      fetchImpl: async () => {
        fetches++;
        return new Response('{}', { status: 202 });
      },
      now: () => BASE_TIME,
    });
    const res = await dispatcher.dispatchAgentEvent(chatEvent({ status: 'blocked', seq: 11 }), [phone.target]);
    expect(res.dispatched).toBe(false);
    expect(res.suppressedReason).toBe('offline');
    expect(res.deliveries).toEqual([]);
    expect(fetches).toBe(0);
  });
});
