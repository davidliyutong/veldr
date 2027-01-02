// Proxy rules of browser pages: which hosts are reached through a node. The
// shell routes by them (desktop/src/browser/proxy.ts turns them into a PAC
// script) and pages show them, so their meaning is here once.
import * as z from 'zod/mini';
import {
  ALL_MODES,
  ALL_WINDOWS,
  booleanSchema,
  boundedList,
  hubIdSchema,
  tabIdSchema,
  text,
  voidSchema,
  type EndpointSpec,
} from './schema';

export const MAX_PROXY_RULES = 128;
const MAX_PATTERN_LEN = 260;
/** DNS's own limit; `*.` before it still fits a pattern. */
const MAX_HOST_LEN = 253;

/** The bits of an IP address literal as a URL's host has it, else undefined. */
export function ipBits(host: string): string | undefined {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
    const parts = host.split('.').map(Number);
    return parts.every((n) => n < 256) ? parts.map((n) => n.toString(2).padStart(8, '0')).join('') : undefined;
  }
  const v6 = host.replace(/^\[|\]$/g, '');
  if (!v6.includes(':') || !/^[0-9a-f:]+$/.test(v6)) return undefined;
  const [head = '', tail] = v6.split('::');
  const words = (s: string) => (s ? s.split(':') : []);
  const before = words(head);
  const after = tail === undefined ? [] : words(tail);
  const gap = 8 - before.length - after.length;
  if (tail === undefined ? gap !== 0 : gap < 0) return undefined;
  return [...before, ...Array<string>(gap).fill('0'), ...after]
    .map((w) =>
      parseInt(w || '0', 16)
        .toString(2)
        .padStart(16, '0'),
    )
    .join('');
}

/** Address ranges that mean this computer or its own link (bit prefixes). */
const RESERVED_V4 = ['00000000', '01111111', '1010100111111110'];
const RESERVED_V6 = ['0'.repeat(127), '1111111010'];

const isReserved = (prefix: string, length: number) => (length === 32 ? RESERVED_V4 : RESERVED_V6).some((p) => prefix.startsWith(p));

/** A host no rule may send through a node: it names this computer, whose
 * page is a port forward's. */
export function isReservedProxyHost(host: string): boolean {
  const h = host.replace(/\.$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const bits = ipBits(h);
  return !!bits && isReserved(bits, bits.length);
}

/** A rule's host as a URL writes it (lowercase, punycode, canonical IP). */
function canonicalHost(raw: string): string | undefined {
  const bare = raw.includes(':') && !raw.startsWith('[') ? `[${raw}]` : raw;
  if (!bare || /[\s/@?#\\%*]/.test(bare)) return undefined;
  try {
    const u = new URL(`http://${bare}/`);
    if (u.port || (!bare.startsWith('[') && bare.includes(':'))) return undefined;
    // Measured as it is stored: punycode is longer than what was typed.
    const host = u.hostname.replace(/\.$/, '');
    return host && host.length <= MAX_HOST_LEN ? host : undefined;
  } catch {
    return undefined;
  }
}

type Matcher =
  | { readonly kind: 'host'; readonly host: string }
  | { readonly kind: 'suffix'; readonly suffix: string }
  | { readonly kind: 'cidr'; readonly length: number; readonly prefix: string };

function parse(raw: string): { pattern: string; matcher: Matcher } | undefined {
  const s = raw.trim().toLowerCase();
  if (s.length > MAX_PATTERN_LEN) return undefined;
  if (s.startsWith('*.')) {
    const suffix = canonicalHost(s.slice(2));
    if (!suffix || ipBits(suffix) || isReservedProxyHost(suffix)) return undefined;
    return { pattern: `*.${suffix}`, matcher: { kind: 'suffix', suffix } };
  }
  const cidr = /^(.+)\/(\d{1,3})$/.exec(s);
  const host = canonicalHost(cidr ? cidr[1]! : s);
  if (!host) return undefined;
  const bare = host.replace(/^\[|\]$/g, '');
  if (!cidr) return isReservedProxyHost(bare) ? undefined : { pattern: bare, matcher: { kind: 'host', host: bare } };
  const bits = ipBits(host);
  const size = Number(cidr[2]);
  if (!bits || size > bits.length) return undefined;
  const prefix = bits.slice(0, size);
  // A wider range may hold this computer's addresses, which never match.
  if (isReserved(prefix, bits.length)) return undefined;
  return { pattern: `${addressOf(prefix.padEnd(bits.length, '0'))}/${size}`, matcher: { kind: 'cidr', length: bits.length, prefix } };
}

function addressOf(bits: string): string {
  if (bits.length === 32) return [0, 8, 16, 24].map((i) => parseInt(bits.slice(i, i + 8), 2)).join('.');
  const words = Array.from({ length: 8 }, (_, i) => parseInt(bits.slice(i * 16, i * 16 + 16), 2).toString(16));
  return new URL(`http://[${words.join(':')}]/`).hostname.slice(1, -1);
}

/** The stored form of what was typed: a host name, `*.` and a domain (itself
 * included), an IP address or a CIDR range; undefined for anything else. */
export const proxyPattern = (raw: string): string | undefined => parse(raw)?.pattern;

/** What decides between matching rules: an exact host, then the longest
 * domain, then the longest range. */
export interface ProxyMatchers {
  readonly hosts: Record<string, number>;
  readonly suffixes: ReadonlyArray<readonly [suffix: string, rule: number]>;
  readonly cidrs: ReadonlyArray<readonly [length: number, prefix: string, rule: number]>;
}

/** The enabled rules in the order they are tried; a rule is its index. */
export function proxyMatchers(rules: readonly Pick<ProxyRule, 'pattern' | 'enabled'>[]): ProxyMatchers {
  const hosts: Record<string, number> = Object.create(null) as Record<string, number>;
  const suffixes: Array<readonly [string, number]> = [];
  const cidrs: Array<readonly [number, string, number]> = [];
  rules.forEach((r, i) => {
    const m = r.enabled ? parse(r.pattern)?.matcher : undefined;
    if (m?.kind === 'host') hosts[m.host] = i;
    else if (m?.kind === 'suffix') suffixes.push([m.suffix, i]);
    else if (m?.kind === 'cidr') cidrs.push([m.length, m.prefix, i]);
  });
  return {
    hosts,
    suffixes: suffixes.sort((a, b) => b[0].length - a[0].length),
    cidrs: cidrs.sort((a, b) => b[1].length - a[1].length),
  };
}

/** The enabled rule a host (URL.hostname) goes by. Addresses match only as
 * written: resolving a name to compare it would ask this computer's DNS. */
export function matchProxyRule<R extends Pick<ProxyRule, 'pattern' | 'enabled'>>(rules: readonly R[], hostname: string): R | undefined {
  const host = hostname.toLowerCase().replace(/^\[|\]$|\.$/g, '');
  if (!host || isReservedProxyHost(host)) return undefined;
  const { hosts, suffixes, cidrs } = proxyMatchers(rules);
  if (host in hosts) return rules[hosts[host]!];
  const bits = ipBits(host);
  const hit = bits
    ? cidrs.find(([length, prefix]) => bits.length === length && bits.startsWith(prefix))?.[2]
    : suffixes.find(([s]) => host === s || host.endsWith(`.${s}`))?.[1];
  return hit === undefined ? undefined : rules[hit];
}

const pattern = text(MAX_PATTERN_LEN, 1);
export const proxyRuleSchema = z.strictObject({ pattern, hubId: hubIdSchema, machine: tabIdSchema, enabled: booleanSchema });
export type ProxyRule = z.output<typeof proxyRuleSchema>;

const rules = boundedList(proxyRuleSchema, MAX_PROXY_RULES);
const snapshot = z.strictObject({ ok: booleanSchema, hubId: z.optional(hubIdSchema), rules });
export type ProxyRulesSnapshot = z.output<typeof snapshot>;

/** A rule of the window's own hub; `replaces` is the pattern it had. */
const setSchema = z.strictObject({ pattern, machine: tabIdSchema, enabled: booleanSchema, replaces: z.optional(pattern) });
export type ProxyRuleSet = z.output<typeof setSchema>;
const result = z.discriminatedUnion('ok', [
  z.strictObject({ ok: z.literal(true) }),
  z.strictObject({ ok: z.literal(false), error: z.enum(['invalid_pattern', 'not_found', 'too_many', 'save', 'apply', 'unavailable']) }),
]);
export type ProxyRuleResult = z.output<typeof result>;
const unavailable = { ok: false, error: 'unavailable' } as ProxyRuleResult;

const everywhere = { windows: ALL_WINDOWS, modes: ALL_MODES } as const;

export const PROXY_ENDPOINTS = {
  'browser.proxyRules': {
    name: 'browser.proxyRules',
    channel: 'desktop:browser-proxy-rules',
    kind: 'call',
    ...everywhere,
    params: voidSchema,
    result: snapshot,
    fallback: { ok: false, rules: [] } as ProxyRulesSnapshot,
  },
  'browser.setProxyRule': {
    name: 'browser.setProxyRule',
    channel: 'desktop:browser-set-proxy-rule',
    kind: 'call',
    ...everywhere,
    params: setSchema,
    result,
    fallback: unavailable,
  },
  // Any hub's rule can be turned off or removed: all of them apply to this window.
  'browser.enableProxyRule': {
    name: 'browser.enableProxyRule',
    channel: 'desktop:browser-enable-proxy-rule',
    kind: 'call',
    ...everywhere,
    params: z.strictObject({ pattern, enabled: booleanSchema }),
    result,
    fallback: unavailable,
  },
  'browser.removeProxyRule': {
    name: 'browser.removeProxyRule',
    channel: 'desktop:browser-remove-proxy-rule',
    kind: 'call',
    ...everywhere,
    params: pattern,
    result,
    fallback: unavailable,
  },
  'browser.proxyRulesChanged': {
    name: 'browser.proxyRulesChanged',
    channel: 'desktop:browser-proxy-rules-changed',
    kind: 'event',
    ...everywhere,
    params: voidSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
