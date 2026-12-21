import * as z from 'zod/mini';
import {
  type EndpointSpec,
  ALL_MODES,
  LOCAL_ONLY,
  MAIN_ONLY,
  MAC_ONLY,
  voidSchema,
  booleanSchema,
  CONTRACT_LIMITS,
  HEX64_RE,
} from './schema';

const coreKindSchema = z.enum(['internal', 'herdr-core']);
const nonceSchema = z.string().check(z.regex(/^[A-Za-z0-9_-]{20,128}$/));
const verifyKindSchema = z.nullable(z.enum(['touchid', 'hello']));
const mac = z.string().check(z.regex(HEX64_RE));
const hexMacOrNullSchema = z.nullable(mac);
const relay = z.string().check(z.maxLength(CONTRACT_LIMITS.maxRelayLen), z.regex(/^[A-Za-z0-9_-]+$/));
const unlock = z.strictObject({ id: z.string().check(z.regex(/^[A-Za-z0-9_-]{22}$/)), relay });
const enroll = z.strictObject({ mac, relay });
const unlockResultSchema = z.nullable(z.union([unlock, z.literal('none')]));
const enrollResultSchema = z.nullable(enroll);
export type DesktopUnlock = z.output<typeof unlock>;
export type DesktopEnroll = z.output<typeof enroll>;
export type TerminalCoreKind = z.output<typeof coreKindSchema>;
export type VerifyKind = z.output<typeof verifyKindSchema>;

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
