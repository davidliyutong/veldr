// Vault user verification and macOS Full Disk Access / privacy IPC contract.

import {
  ALL_MODES,
  booleanSchema,
  CONTRACT_LIMITS,
  fail,
  hasExactKeys,
  HEX64_RE,
  LOCAL_ONLY,
  MAC_ONLY,
  MAIN_ONLY,
  ok,
  voidSchema,
  type EndpointSpec,
  type Schema,
} from './schema';

/** What the shell answers for a locked vault's unlock: the hub's unlock
 * entry it used and the relay, sealed for the hub with the key of this
 * launch, which the page only passes on. */
export interface DesktopUnlock {
  id: string;
  relay: string;
}

/** What the shell answers when an authenticator is added: the proof's MAC
 * (hex) and the relay that carries this install's unlock key to the hub. */
export interface DesktopEnroll {
  mac: string;
  relay: string;
}

export type VerifyKind = 'touchid' | 'hello' | null;

const NONCE_RE = /^[A-Za-z0-9_-]{20,128}$/;
const RELAY_RE = /^[A-Za-z0-9_-]+$/;
const ENTRY_ID_RE = /^[A-Za-z0-9_-]{22}$/;

/** Which terminal core's program to show: the hub's report of the
 * machine's (PrivacyState.kind). */
export type TerminalCoreKind = 'internal' | 'herdr-core';

const coreKindSchema: Schema<TerminalCoreKind> = {
  description: 'terminal core kind',
  decode(raw) {
    return raw === 'internal' || raw === 'herdr-core' ? ok(raw) : fail('invalid terminal core kind');
  },
};

const nonceSchema: Schema<string> = {
  description: 'vault proof nonce',
  limits: { minLen: CONTRACT_LIMITS.minNonceLen, maxLen: CONTRACT_LIMITS.maxNonceLen },
  decode(raw) {
    return typeof raw === 'string' && NONCE_RE.test(raw) ? ok(raw) : fail('invalid nonce');
  },
};

const verifyKindSchema: Schema<VerifyKind> = {
  description: 'system verification prompt kind',
  decode(raw) {
    return raw === 'touchid' || raw === 'hello' || raw === null ? ok(raw) : fail('invalid verify kind');
  },
};

const hexMacOrNullSchema: Schema<string | null> = {
  description: 'hex SHA-256 MAC or null',
  limits: { len: CONTRACT_LIMITS.hexMacLen },
  decode(raw) {
    if (raw === null) return ok(null);
    return typeof raw === 'string' && HEX64_RE.test(raw) ? ok(raw) : fail('invalid MAC');
  },
};

const unlockResultSchema: Schema<DesktopUnlock | 'none' | null> = {
  description: 'vault unlock answer',
  limits: { entryIdLen: CONTRACT_LIMITS.entryIdLen, maxRelayLen: CONTRACT_LIMITS.maxRelayLen },
  decode(raw) {
    if (raw === null || raw === 'none') return ok(raw);
    if (
      hasExactKeys(raw, ['id', 'relay']) &&
      typeof raw.id === 'string' &&
      ENTRY_ID_RE.test(raw.id) &&
      typeof raw.relay === 'string' &&
      raw.relay.length > 0 &&
      raw.relay.length <= CONTRACT_LIMITS.maxRelayLen &&
      RELAY_RE.test(raw.relay)
    ) {
      return ok({ id: raw.id, relay: raw.relay });
    }
    return fail('invalid unlock result');
  },
};

const enrollResultSchema: Schema<DesktopEnroll | null> = {
  description: 'vault enroll answer',
  limits: { macLen: CONTRACT_LIMITS.hexMacLen, maxRelayLen: CONTRACT_LIMITS.maxRelayLen },
  decode(raw) {
    if (raw === null) return ok(null);
    if (
      hasExactKeys(raw, ['mac', 'relay']) &&
      typeof raw.mac === 'string' &&
      HEX64_RE.test(raw.mac) &&
      typeof raw.relay === 'string' &&
      raw.relay.length > 0 &&
      raw.relay.length <= CONTRACT_LIMITS.maxRelayLen &&
      RELAY_RE.test(raw.relay)
    ) {
      return ok({ mac: raw.mac, relay: raw.relay });
    }
    return fail('invalid enroll result');
  },
};

export const AUTH_ENDPOINTS = {
  // Full Disk Access / Privacy (macOS local integrated mode only)
  'fullDiskAccess.open': {
    name: 'fullDiskAccess.open',
    channel: 'desktop:open-full-disk-access',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: LOCAL_ONLY,
    platforms: MAC_ONLY,
    params: voidSchema,
  },
  'fullDiskAccess.revealTerminalCore': {
    name: 'fullDiskAccess.revealTerminalCore',
    channel: 'desktop:reveal-terminal-core',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: LOCAL_ONLY,
    platforms: MAC_ONLY,
    params: coreKindSchema,
  },
  'fullDiskAccess.relaunch': {
    name: 'fullDiskAccess.relaunch',
    channel: 'desktop:relaunch',
    kind: 'send',
    windows: MAIN_ONLY,
    modes: LOCAL_ONLY,
    platforms: MAC_ONLY,
    params: voidSchema,
  },

  // Vault user verification (local & remote via session verify key)
  'vault.available': {
    name: 'vault.available',
    channel: 'desktop:verify-available',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: verifyKindSchema,
    fallback: null as VerifyKind,
  },
  'vault.prove': {
    name: 'vault.prove',
    channel: 'desktop:verify-prove',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: nonceSchema,
    result: hexMacOrNullSchema,
    fallback: null as string | null,
  },
  'vault.canUnlock': {
    name: 'vault.canUnlock',
    channel: 'desktop:verify-can-unlock',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: voidSchema,
    result: booleanSchema,
    fallback: false,
  },
  'vault.unlock': {
    name: 'vault.unlock',
    channel: 'desktop:verify-unlock',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: nonceSchema,
    result: unlockResultSchema,
    fallback: null as DesktopUnlock | 'none' | null,
  },
  'vault.enroll': {
    name: 'vault.enroll',
    channel: 'desktop:verify-enroll',
    kind: 'call',
    windows: MAIN_ONLY,
    modes: ALL_MODES,
    params: nonceSchema,
    result: enrollResultSchema,
    fallback: null as DesktopEnroll | null,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
