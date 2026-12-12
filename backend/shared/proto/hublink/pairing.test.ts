import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { createMemoryTransportPair } from './memory';
import { Multiplexer, type MuxStream } from './mux';
import {
  FINGERPRINT_BYTES,
  PAIR_CODE_LENGTH,
  PAIRING_CODE_ALPHABET,
  PairStreamErrorCode,
  decodePairReply,
  encodePairMessage,
  formatPairingCode,
  keyFingerprint,
  normalizePairingCode,
  pairingCodeFromBytes,
  sha256,
  submitPairCode,
  type PairReply,
  type PairReplyPending,
  type PairRequestMessage,
} from './pairing';

const json = (bytes: Uint8Array): unknown => JSON.parse(new TextDecoder().decode(bytes));

describe('pairing codes', () => {
  test('normalize to ten Crockford base32 characters and refuse anything else', () => {
    expect(PAIRING_CODE_ALPHABET).toHaveLength(32);
    expect(PAIRING_CODE_ALPHABET).not.toMatch(/[ILOU]/);
    expect(normalizePairingCode('abcde-fghjk')).toBe('ABCDEFGHJK');
    expect(normalizePairingCode(' AB CDE - FG HJK ')).toBe('ABCDEFGHJK');
    // O reads as 0, I and L as 1.
    expect(normalizePairingCode('oOiIlL2345')).toBe('0011112345');
    expect(normalizePairingCode('ABCDEFGHJ')).toBe(''); // too short
    expect(normalizePairingCode('ABCDEFGHJKM')).toBe(''); // too long
    expect(normalizePairingCode('ABCDEFGHJU')).toBe(''); // U is not in the alphabet
    expect(normalizePairingCode('ABCDE_FGHJ')).toBe('');
    expect(normalizePairingCode('')).toBe('');
  });

  test('format as two groups of five', () => {
    expect(formatPairingCode('abcdefghjk')).toBe('ABCDE-FGHJK');
    expect(formatPairingCode('ABCDE-FGHJK')).toBe('ABCDE-FGHJK');
    expect(formatPairingCode('nope')).toBe('');
  });

  test('come from random bytes, each byte picking one of 32 characters', () => {
    const code = pairingCodeFromBytes(Uint8Array.from([0, 31, 32, 255, 1, 2, 3, 4, 5, 6]));
    expect(code).toBe('0Z0Z123456');
    expect(normalizePairingCode(code)).toBe(code);
    expect(() => pairingCodeFromBytes(new Uint8Array(PAIR_CODE_LENGTH - 1))).toThrow(RangeError);
  });
});

describe('key fingerprints', () => {
  test('SHA-256 matches node:crypto across padding boundaries', () => {
    for (const len of [0, 1, 3, 32, 55, 56, 63, 64, 65, 119, 120, 1000]) {
      const data = Uint8Array.from({ length: len }, (_, i) => (i * 31 + 7) & 0xff);
      expect(Buffer.from(sha256(data)).toString('hex')).toBe(createHash('sha256').update(data).digest('hex'));
    }
  });

  test('are base32 of the first 10 bytes of SHA-256, in four groups of four', () => {
    const key = Uint8Array.from({ length: 32 }, (_, i) => i);
    const fp = keyFingerprint(key);
    expect(fp).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}( [0-9A-HJKMNP-TV-Z]{4}){3}$/);

    // Decoding the 16 characters gives back the digest's first 80 bits.
    let bits = '';
    for (const ch of fp.replaceAll(' ', '')) bits += PAIRING_CODE_ALPHABET.indexOf(ch).toString(2).padStart(5, '0');
    const digest = createHash('sha256').update(key).digest().subarray(0, FINGERPRINT_BYTES);
    expect(bits).toBe([...digest].map((b) => b.toString(2).padStart(8, '0')).join(''));

    expect(keyFingerprint(key)).toBe(fp);
    expect(keyFingerprint(Uint8Array.from({ length: 32 }, (_, i) => i + 1))).not.toBe(fp);
  });
});

describe('pair replies', () => {
  test('decode each kind and refuse what is not one', () => {
    const replies: PairReply[] = [
      {
        ok: true,
        hubId: 'h',
        request: { id: 'r', pubkey: 'p', deviceName: 'd', deviceClass: 'desktop', createdAt: 1, expiresAt: 2 },
      },
      { ok: true, status: 'pending', hubId: 'h', request: { id: 'c', user: 'alice', deviceClass: 'mobile', decideBy: 3 } },
      { ok: true, status: 'approved', hubId: 'h', device: { id: 'd1', user: 'alice', deviceClass: 'mobile' } },
      { ok: false, error: 'pairing_code_invalid', message: 'no' },
    ];
    for (const r of replies) expect(decodePairReply(encodePairMessage(r))).toEqual(r);

    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    expect(decodePairReply(new TextEncoder().encode('not json'))).toBeNull();
    expect(decodePairReply(Uint8Array.from([0xff, 0xfe]))).toBeNull();
    expect(decodePairReply(enc([]))).toBeNull();
    expect(decodePairReply(enc({ ok: false }))).toBeNull();
    expect(decodePairReply(enc({ ok: true, hubId: 'h' }))).toBeNull();
    expect(decodePairReply(enc({ ok: true, status: 'pending', hubId: 'h', request: { id: 'c' } }))).toBeNull();
    expect(decodePairReply(enc({ ok: true, status: 'approved', hubId: 'h' }))).toBeNull();
    expect(decodePairReply(enc({ ok: true, status: 'other', hubId: 'h', request: { id: 'c' } }))).toBeNull();
    expect(decodePairReply(enc({ ok: false, error: 'x'.repeat(20_000) }))).toBeNull();
  });
});

/** A client and a hub multiplexer over memory; serve answers each stream the hub accepts. */
function muxPair(serve: (stream: MuxStream) => void) {
  const { client, server } = createMemoryTransportPair();
  const hub = new Multiplexer(server, { role: 'responder', onStream: serve });
  const device = new Multiplexer(client, { role: 'initiator' });
  return { device, hub, close: () => device.close('test done') };
}

const request: PairRequestMessage = { t: 'pair_request', deviceName: 'Phone', deviceClass: 'mobile', code: 'ABCDEFGHJK' };
const pending: PairReplyPending = {
  ok: true,
  status: 'pending',
  hubId: 'h',
  request: { id: 'c1', user: 'alice', deviceClass: 'mobile', decideBy: 9 },
};

describe('submitPairCode', () => {
  test('sends the request as the stream open payload with fin, reports pending replies, and resolves with the final one', async () => {
    const seen: unknown[] = [];
    const { device, close } = muxPair((stream) => {
      seen.push(json(stream.openPayload));
      stream.trySend(encodePairMessage(pending));
      setTimeout(() => {
        stream.trySend(
          encodePairMessage({ ok: true, status: 'approved', hubId: 'h', device: { id: 'd1', user: 'alice', deviceClass: 'mobile' } }),
          { fin: true },
        );
      }, 0);
    });
    try {
      const pendings: PairReplyPending[] = [];
      const reply = await submitPairCode(device, request, { onPending: (r) => pendings.push(r), timeoutMs: 2000 });
      expect(seen).toEqual([request]);
      expect(pendings).toEqual([pending]);
      expect(reply).toMatchObject({ ok: true, status: 'approved', device: { id: 'd1' } });
    } finally {
      close();
    }
  });

  test('resolves with a legacy or an error reply, and with the last pending one when the stream ends after it', async () => {
    const answers: PairReply[][] = [
      [{ ok: false, error: 'pairing_code_required' }],
      [{ ok: true, hubId: 'h', request: { id: 'r', pubkey: 'p', deviceName: 'Phone', deviceClass: 'mobile', createdAt: 1, expiresAt: 2 } }],
      [pending],
    ];
    let n = 0;
    const { device, close } = muxPair((stream) => {
      const list = answers[n++]!;
      list.forEach((r, i) => stream.trySend(encodePairMessage(r), { fin: i === list.length - 1 }));
    });
    try {
      expect(await submitPairCode(device, request, { timeoutMs: 2000 })).toEqual(answers[0]![0]!);
      expect(await submitPairCode(device, request, { timeoutMs: 2000 })).toEqual(answers[1]![0]!);
      expect(await submitPairCode(device, request, { timeoutMs: 2000 })).toEqual(pending);
    } finally {
      close();
    }
  });

  test('rejects on timeout, abort, cancel, a stream that ends without a reply, and a reply it cannot read', async () => {
    const cancelled: string[] = [];
    const fourCancelled = Promise.withResolvers<void>();
    let abortStreamOpened: (() => void) | undefined;
    let mode = '';
    const { device, close } = muxPair((stream) => {
      stream.onCancel((_code, reason) => {
        cancelled.push(reason);
        if (cancelled.length >= 4) fourCancelled.resolve();
      });
      if (mode === 'abort') abortStreamOpened?.();
      else if (mode === 'cancel') stream.cancel(undefined, 'pairing_only');
      else if (mode === 'end') stream.end();
      else if (mode === 'bad') stream.trySend(new TextEncoder().encode('{"ok":"yes"}'));
    });
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'resolved',
        (e: { code?: string }) => e.code,
      );
    try {
      mode = 'silent';
      expect(await code(submitPairCode(device, request, { timeoutMs: 20 }))).toBe(PairStreamErrorCode.Timeout);

      mode = 'abort';
      const opened = Promise.withResolvers<void>();
      abortStreamOpened = () => opened.resolve();
      const ac = new AbortController();
      const aborted = submitPairCode(device, request, { signal: ac.signal, timeoutMs: 2000 });
      await opened.promise;
      ac.abort();
      expect(await code(aborted)).toBe(PairStreamErrorCode.Aborted);
      expect(await code(submitPairCode(device, request, { signal: ac.signal }))).toBe(PairStreamErrorCode.Aborted);

      mode = 'cancel';
      expect(await code(submitPairCode(device, request, { timeoutMs: 2000 }))).toBe(PairStreamErrorCode.Cancelled);
      mode = 'end';
      expect(await code(submitPairCode(device, request, { timeoutMs: 2000 }))).toBe(PairStreamErrorCode.NoReply);
      mode = 'bad';
      expect(await code(submitPairCode(device, request, { timeoutMs: 2000 }))).toBe(PairStreamErrorCode.BadReply);

      // The device cancels the streams it gives up on (beside the one the hub cancelled).
      await fourCancelled.promise;
      expect(cancelled).toEqual([PairStreamErrorCode.Timeout, PairStreamErrorCode.Aborted, 'pairing_only', PairStreamErrorCode.BadReply]);
    } finally {
      close();
    }
  });
});
