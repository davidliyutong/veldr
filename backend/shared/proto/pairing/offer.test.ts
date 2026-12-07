import { describe, expect, test } from 'bun:test';
import { SLUG } from '../../lib/brand';
import {
  MAX_OFFER_NAME,
  MAX_OFFER_TEXT,
  cleanHubName,
  PAIRING_OFFER_SCHEME,
  PairingOfferError,
  PairingOfferErrorCode,
  encodePairingOffer,
  parsePairingOffer,
  type PairingOffer,
} from './offer';

const NOW = 1_800_000_000_000;
const KEY = Buffer.from(Uint8Array.from({ length: 32 }, (_, i) => i * 7)).toString('base64url');
const PIN = `sha256/${Buffer.alloc(32, 0xab).toString('base64')}`;

const offer: PairingOffer = {
  v: 2,
  t: 'hublink-pair',
  hub: '0123456789abcdef0123456789abcdef',
  key: KEY,
  name: 'Lab box',
  code: 'ABCDEFGHJK',
  exp: NOW + 5 * 60_000,
  cls: 'mobile',
  wss: [{ url: 'wss://lab.example:8443/hublink', pin: PIN }, { url: 'wss://[::1]:8443/hublink' }],
  ssh: { user: 'alice', host: 'lab.example', instance: 'dev', bin: '/opt/tool/bin/hub' },
};

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
const code = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof PairingOfferError) return err.code;
    throw err;
  }
  return 'accepted';
};

describe('pairing offers', () => {
  test('round-trip through the text form, which names the product', () => {
    const text = encodePairingOffer(offer);
    expect(PAIRING_OFFER_SCHEME).toBe(`${SLUG}-pair:`);
    expect(text.startsWith(PAIRING_OFFER_SCHEME)).toBe(true);
    expect(text.slice(PAIRING_OFFER_SCHEME.length)).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(parsePairingOffer(text, NOW)).toEqual(offer);

    const minimal: PairingOffer = { v: 2, t: 'hublink-pair', hub: offer.hub, key: KEY, code: '0123456789', exp: NOW + 1, cls: 'desktop' };
    expect(parsePairingOffer(encodePairingOffer(minimal), NOW)).toEqual(minimal);
    expect(parsePairingOffer(encodePairingOffer({ ...minimal, ssh: {} }), NOW)).toEqual({ ...minimal, ssh: {} });
  });

  test('are read from the text form, JSON, a bare payload, or a URL carrying the payload', () => {
    const payload = b64(offer);
    const forms = [
      `${PAIRING_OFFER_SCHEME}${payload}`,
      `  ${PAIRING_OFFER_SCHEME.toUpperCase()}${payload}\n`,
      JSON.stringify(offer),
      payload,
      `https://pair.example/p#${payload}`,
      `https://pair.example/p#data=${payload}`,
      `https://pair.example/p?data=${payload}`,
      `https://pair.example/p?x=1&data=${payload}#ignored`,
    ];
    for (const form of forms) expect(parsePairingOffer(form, NOW)).toEqual(offer);
  });

  test('carry a name in any script through the text form and its QR payload', () => {
    // A macOS computer name, an emoji (a surrogate pair), and an accented name.
    for (const name of ['张三的MacBook Pro', 'Ivan’s 🖥 box', 'Bureau de Zoé']) {
      const text = encodePairingOffer({ ...offer, name });
      // The text form, which the QR code holds, is ASCII whatever the name.
      expect(text).toMatch(/^[\x21-\x7e]+$/);
      expect(parsePairingOffer(text, NOW).name).toBe(name);
      // A payload read as UTF-8 (the phone's TextDecoder), not as Latin-1.
      expect(parsePairingOffer(b64({ ...offer, name }), NOW).name).toBe(name);
    }
  });

  test('cleanHubName keeps any script, drops control characters and half characters, and cuts between characters', () => {
    expect(cleanHubName('张三的MacBook Pro')).toBe('张三的MacBook Pro');
    expect(cleanHubName('  lab\u0000box\n ')).toBe('labbox');
    expect(cleanHubName(' \t\u0085')).toBeUndefined();
    expect(cleanHubName('')).toBeUndefined();
    expect(cleanHubName('a\ud800b')).toBe('ab');
    expect(cleanHubName('a\udc00\ud800b🖥')).toBe('ab🖥');
    // 63 units, then an emoji of two: cut before it, not in it.
    const long = `${'x'.repeat(63)}🖥tail`;
    expect(cleanHubName(long)).toBe('x'.repeat(63));
    const cjk = '张'.repeat(80);
    expect(cleanHubName(cjk)).toBe('张'.repeat(MAX_OFFER_NAME));
    // What it gives an offer takes.
    for (const raw of [long, cjk, '张三的MacBook Pro']) {
      expect(parsePairingOffer(encodePairingOffer({ ...offer, name: cleanHubName(raw)! }), NOW).name).toBe(cleanHubName(raw)!);
    }
  });

  test('drop fields they do not know', () => {
    const parsed = parsePairingOffer(JSON.stringify({ ...offer, later: true, ssh: { ...offer.ssh, port: 22 } }), NOW);
    expect(parsed).toEqual(offer);
  });

  test('refuse an expired offer and other versions', () => {
    expect(code(() => parsePairingOffer(encodePairingOffer(offer), offer.exp))).toBe(PairingOfferErrorCode.Expired);
    expect(code(() => parsePairingOffer(encodePairingOffer(offer), offer.exp - 1))).toBe('accepted');
    expect(code(() => parsePairingOffer(JSON.stringify({ ...offer, v: 1 }), NOW))).toBe(PairingOfferErrorCode.UnsupportedVersion);
    expect(code(() => parsePairingOffer(JSON.stringify({ ...offer, v: 3 }), NOW))).toBe(PairingOfferErrorCode.UnsupportedVersion);
    expect(code(() => parsePairingOffer(JSON.stringify({ ...offer, v: '2' }), NOW))).toBe(PairingOfferErrorCode.Invalid);
  });

  test('refuse text that is no offer', () => {
    const texts = [
      '',
      '   ',
      `${PAIRING_OFFER_SCHEME}${'A'.repeat(MAX_OFFER_TEXT)}`,
      `${PAIRING_OFFER_SCHEME}not base64!`,
      `${PAIRING_OFFER_SCHEME}A`, // a length base64 cannot have
      `${PAIRING_OFFER_SCHEME}AB`, // non-canonical trailing bits
      Buffer.from([0xff, 0xfe, 0xfd]).toString('base64url'), // not UTF-8
      Buffer.from('not json').toString('base64url'),
      '{"v":2',
      b64([offer]),
      'https://pair.example/p',
      'ftp:/',
    ];
    for (const t of texts) expect(code(() => parsePairingOffer(t, NOW))).toBe(PairingOfferErrorCode.Invalid);
  });

  test('refuse each field out of shape', () => {
    const bad: Array<Record<string, unknown>> = [
      { t: 'other' },
      { hub: '0123456789ABCDEF0123456789ABCDEF' },
      { hub: '0123' },
      { key: KEY.slice(1) },
      { key: `${KEY}=` },
      { key: `${KEY.slice(0, 42)}B` }, // non-canonical last character
      { key: Buffer.alloc(32).toString('base64') + 'x' },
      { name: '' },
      { name: 'x'.repeat(65) },
      { name: 'line\nbreak' },
      { code: 'ABCDE-FGHJK' },
      { code: 'abcdefghjk' },
      { code: 'ABCDEFGHJU' },
      { exp: 1.5 },
      { exp: -1 },
      { exp: String(NOW + 1) },
      { cls: 'tablet' },
      { wss: [] },
      { wss: {} },
      { wss: Array.from({ length: 5 }, () => ({ url: 'wss://a.example/hublink' })) },
      { wss: [{ url: 'ws://a.example/hublink' }] },
      { wss: [{ url: 'https://a.example/hublink' }] },
      { wss: [{ url: 'wss://user:pw@a.example/hublink' }] },
      { wss: [{ url: `wss://a.example/${'x'.repeat(256)}` }] },
      { wss: [{ url: 'wss://a.example/hublink', pin: 'sha256/short' }] },
      { wss: [{ url: 'wss://a.example/hublink', pin: PIN.replace('sha256/', 'sha1/') }] },
      { ssh: 'alice@lab' },
      { ssh: { user: '-oProxyCommand=sh' } },
      { ssh: { host: '-oProxyCommand=sh' } },
      { ssh: { host: 'lab example' } },
      { ssh: { instance: '' } },
      { ssh: { instance: 'Dev' } },
      { ssh: { bin: 'bin/hub' } },
      { ssh: { bin: '/opt/hub\n' } },
      { ssh: { bin: `/${'x'.repeat(512)}` } },
    ];
    for (const patch of bad) {
      expect([patch, code(() => parsePairingOffer(JSON.stringify({ ...offer, ...patch }), NOW))]).toEqual([
        patch,
        PairingOfferErrorCode.Invalid,
      ]);
      expect([patch, code(() => encodePairingOffer({ ...offer, ...patch } as unknown as PairingOffer))]).toEqual([
        patch,
        PairingOfferErrorCode.Invalid,
      ]);
    }
    for (const field of ['t', 'hub', 'key', 'code', 'exp', 'cls']) {
      const rest: Record<string, unknown> = { ...offer };
      delete rest[field];
      expect([field, code(() => parsePairingOffer(JSON.stringify(rest), NOW))]).toEqual([field, PairingOfferErrorCode.Invalid]);
    }
  });
});
