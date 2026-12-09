// Vault file parsing, atomic persistence (0600 via userfile.write), and
// sealed envelope codecs (guard, policy, passphrase window).
import { z } from 'zod';
import * as userfile from '#shared/host/userfile.ts';
import { formatRFC3339, parseRFC3339 } from '#shared/lib/times.ts';
import { open, seal, VaultError, type Key, type Sealed } from '../crypto.ts';
import { keptEntries } from '../unlock.ts';
import {
  clampDays,
  DAY,
  err,
  FILE_VERSION,
  GUARD_AD,
  kdfProblem,
  MAX_AUTHENTICATORS,
  MIN_PASSPHRASE_DAYS,
  MODE_PASSPHRASE,
  OpenError,
  PASSPHRASE_AT_AD,
  POLICY_AD,
  SSH_SECRET_KINDS,
  ZERO_TIME,
  type Entry,
  type FileState,
  type Guard,
  type Policy,
  type Preset,
  type SSHSecretKind,
  type Window,
  type WorkspaceLink,
} from './types.ts';

const sealed = z.object({ nonce: z.string(), ciphertext: z.string() });
const time = z.string().nullish();
const groupSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  created: time,
  updated: time,
});
const presetSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullish(),
  variables: z.array(z.string()).nullish(),
  groups: z.array(z.string()).nullish(),
  created: time,
  updated: time,
});
const workspaceLinkSchema = z.object({
  machine: z.string(),
  workspace: z.string(),
  presets: z.array(z.string()).nullish(),
  updated: time,
});
const fileSchema = z.object({
  version: z.number().nullish(),
  mode: z.string().nullish(),
  kdf: z.object({ salt: z.string().nullish(), time: z.number().int(), memory: z.number().int(), threads: z.number().int() }).nullish(),
  check: sealed.nullish(),
  passphraseSet: time,
  entries: z
    .array(
      z.object({
        name: z.string().nullish(),
        description: z.string().nullish(),
        group: z.string().nullish(),
        machines: z.array(z.string()).nullish(),
        injectOnly: z.boolean().nullish(),
        value: sealed.nullish(),
        created: time,
        updated: time,
      }),
    )
    .nullish(),
  groups: z.array(groupSchema).nullish(),
  presets: z.array(presetSchema).nullish(),
  workspaceLinks: z.array(workspaceLinkSchema).nullish(),
  policy: sealed.nullish(),
  forgotten: z.array(z.string()).nullish(),
  ssh: z.array(z.object({ machine: z.string(), target: z.string(), kind: z.string(), value: sealed, updated: time })).nullish(),
  guard: sealed.nullish(),
  unlock: z.array(z.unknown()).nullish(),
  passphraseAt: sealed.nullish(),
  passphraseHint: z.string().nullish(),
});
const KNOWN = Object.keys(fileSchema.shape);
const isSSHKind = (k: string): k is SSHSecretKind => (SSH_SECRET_KINDS as readonly string[]).includes(k);

const policySchema = z.object({
  entryGroups: z.record(z.string(), z.string()).default({}),
  presets: z
    .array(
      z.object({
        id: z.string(),
        variables: z.array(z.string()).default([]),
        groups: z.array(z.string()).default([]),
      }),
    )
    .default([]),
  workspaceLinks: z
    .array(
      z.object({
        machine: z.string(),
        workspace: z.string(),
        presets: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});

const guardSchema = z.object({
  authenticators: z
    .array(
      z.object({
        id: z.string(),
        kind: z.string(),
        label: z.string().default(''),
        origin: z.string().optional(),
        rpId: z.string().optional(),
        credential: z.string().optional(),
        alg: z.number().int().optional(),
        publicKey: z.string().optional(),
        signCount: z.number().int().optional(),
        created: z.string().default(ZERO_TIME),
        lastUsed: z.string().optional(),
      }),
    )
    .nullish(),
  verifyEachAllow: z.boolean().nullish(),
  exempt: z.array(z.object({ id: z.string(), machine: z.string(), app: z.string(), created: z.string().default(ZERO_TIME) })).nullish(),
});

/** The vault's file at path as it is now; OpenError when it does not open. */
export function readVaultFile(path: string): { f: FileState; sig: userfile.Sig } {
  let data: Buffer | null;
  let sig: userfile.Sig;
  try {
    ({ data, sig } = userfile.read(path));
  } catch (e) {
    throw new OpenError('failed', `${path}: ${(e as Error).message}`);
  }
  const invalid = (why: string) => new OpenError('invalid', `${path}: invalid: ${why}`);
  if (!data)
    return {
      f: {
        version: FILE_VERSION,
        mode: '',
        entries: [],
        groups: [],
        presets: [],
        workspaceLinks: [],
        forgotten: [],
        ssh: [],
        unlock: [],
        rest: {},
      },
      sig,
    };
  let raw: unknown;
  try {
    raw = JSON.parse(data.toString('utf8'));
  } catch (e) {
    throw invalid((e as Error).message);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('not an object');
  const r = fileSchema.safeParse(raw);
  if (!r.success) throw invalid(r.error.issues.map((i) => i.path.join('.')).join(', '));
  const p = r.data;
  const f: FileState = {
    version: p.version ?? 0,
    mode: p.mode ?? '',
    kdf: p.kdf ? { salt: p.kdf.salt ?? '', time: p.kdf.time, memory: p.kdf.memory, threads: p.kdf.threads } : undefined,
    check: p.check ?? undefined,
    passphraseSet: p.passphraseSet ?? undefined,
    entries: (p.entries ?? []).map((e) => ({
      name: e.name ?? '',
      ...(e.description ? { description: e.description } : {}),
      ...(e.group ? { group: e.group } : {}),
      machines: e.machines ?? [],
      ...(e.injectOnly ? { injectOnly: true } : {}),
      value: e.value ?? null,
      created: e.created ?? ZERO_TIME,
      updated: e.updated ?? ZERO_TIME,
    })),
    groups: (p.groups ?? []).map((g) => ({
      id: g.id,
      name: g.name,
      ...(g.description ? { description: g.description } : {}),
      created: g.created ?? ZERO_TIME,
      updated: g.updated ?? ZERO_TIME,
    })),
    presets: (p.presets ?? []).map((pr) => ({
      id: pr.id,
      name: pr.name,
      ...(pr.description ? { description: pr.description } : {}),
      variables: pr.variables ?? [],
      groups: pr.groups ?? [],
      created: pr.created ?? ZERO_TIME,
      updated: pr.updated ?? ZERO_TIME,
    })),
    workspaceLinks: (p.workspaceLinks ?? []).map((l) => ({
      machine: l.machine,
      workspace: l.workspace,
      presets: l.presets ?? [],
      updated: l.updated ?? ZERO_TIME,
    })),
    policy: p.policy ?? undefined,
    forgotten: p.forgotten ?? [],
    // One per machine; an entry of a kind this version does not know is left out.
    ssh: (p.ssh ?? [])
      .filter((e, i, all) => isSSHKind(e.kind) && all.findIndex((x) => x.machine === e.machine) === i)
      .map((e) => ({
        machine: e.machine,
        target: e.target,
        kind: e.kind as SSHSecretKind,
        value: e.value,
        updated: e.updated ?? ZERO_TIME,
      })),
    guard: p.guard ?? undefined,
    unlock: [],
    passphraseAt: p.passphraseAt ?? undefined,
    passphraseHint: p.passphraseHint ?? undefined,
    rest: Object.fromEntries(Object.entries(raw).filter(([k]) => !KNOWN.includes(k))),
  };
  if (f.mode === MODE_PASSPHRASE) {
    if (!f.kdf || !f.check) throw invalid("a passphrase vault without its key's parameters");
    const why = kdfProblem(f.kdf);
    if (why) throw invalid(why);
  } else if (f.mode === '') {
    if (f.entries.length || f.groups.length || f.presets.length || f.workspaceLinks.length) throw invalid('variables without a passphrase');
  } else throw new OpenError('version', `${path}: the vault's file is of another version: mode ${JSON.stringify(f.mode)}`);
  if (f.version !== FILE_VERSION) {
    if (f.mode !== '') throw new OpenError('version', `${path}: the vault's file is of another version ${f.version}, not ${FILE_VERSION}`);
    f.version = FILE_VERSION;
  }
  f.unlock = keptEntries(p.unlock, f.check, MAX_AUTHENTICATORS);
  return { f, sig };
}

/** Atomically writes the vault file with mode 0600 via userfile.write. */
export function saveVaultFile(path: string, f: FileState): userfile.Sig {
  const out: Record<string, unknown> = { ...f.rest, version: f.version, entries: f.entries };
  if (f.mode) out.mode = f.mode;
  if (f.kdf) out.kdf = f.kdf;
  if (f.check) out.check = f.check;
  if (f.passphraseSet) out.passphraseSet = f.passphraseSet;
  if (f.groups.length) out.groups = f.groups;
  if (f.presets.length) out.presets = f.presets;
  if (f.workspaceLinks.length) out.workspaceLinks = f.workspaceLinks;
  if (f.policy) out.policy = f.policy;
  if (f.forgotten.length) out.forgotten = f.forgotten;
  if (f.ssh.length) out.ssh = f.ssh;
  if (f.guard) out.guard = f.guard;
  if (f.unlock.length) out.unlock = f.unlock;
  if (f.passphraseAt) out.passphraseAt = f.passphraseAt;
  if (f.passphraseHint) out.passphraseHint = f.passphraseHint;
  const sorted = Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
  return userfile.write(path, JSON.stringify(sorted, null, 2) + '\n');
}

export async function openGuard(k: Key, s: Sealed | undefined): Promise<Guard> {
  if (!s) return {};
  const b = await open(k, s, GUARD_AD);
  try {
    const r = guardSchema.safeParse(JSON.parse(b.toString('utf8')));
    if (!r.success) throw new Error();
    return dropNulls(r.data) as Guard;
  } catch {
    throw new VaultError('corrupt', 'a value cannot be decrypted');
  } finally {
    b.fill(0);
  }
}

/** The guard sealed under k; none when it holds nothing. */
export async function sealGuard(k: Key, g: Guard): Promise<Sealed | undefined> {
  if (!g.authenticators?.length && !g.verifyEachAllow && !g.exempt?.length) return undefined;
  const plain: Guard = {
    ...(g.authenticators?.length ? { authenticators: g.authenticators } : {}),
    ...(g.verifyEachAllow ? { verifyEachAllow: true } : {}),
    ...(g.exempt?.length ? { exempt: g.exempt } : {}),
  };
  return seal(k, Buffer.from(JSON.stringify(plain)), GUARD_AD);
}

/** Canonical form of the policy fields kept in vault.json; undefined when empty. */
export function canonicalPolicy(
  entries: readonly Entry[],
  presets: readonly Preset[],
  workspaceLinks: readonly WorkspaceLink[],
): Policy | undefined {
  const entryGroups: Record<string, string> = {};
  for (const e of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (e.group) entryGroups[e.name] = e.group;
  }
  const ps = [...presets]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((p) => ({ id: p.id, variables: [...p.variables], groups: [...p.groups] }));
  const ls = [...workspaceLinks]
    .sort((a, b) =>
      a.machine !== b.machine ? (a.machine < b.machine ? -1 : 1) : a.workspace < b.workspace ? -1 : a.workspace > b.workspace ? 1 : 0,
    )
    .map((l) => ({ machine: l.machine, workspace: l.workspace, presets: [...l.presets] }));
  if (!Object.keys(entryGroups).length && !ps.length && !ls.length) return undefined;
  return { entryGroups, presets: ps, workspaceLinks: ls };
}

/** The authoritative preset membership and workspace links sealed under k;
 * none when there are no grouped entries, presets or workspace links. */
export async function sealPolicy(
  k: Key,
  entries: readonly Entry[],
  presets: readonly Preset[],
  workspaceLinks: readonly WorkspaceLink[],
): Promise<Sealed | undefined> {
  const pol = canonicalPolicy(entries, presets, workspaceLinks);
  if (!pol) return undefined;
  const plain = Buffer.from(JSON.stringify(pol));
  try {
    return await seal(k, plain, POLICY_AD);
  } finally {
    plain.fill(0);
  }
}

export async function openPolicy(k: Key, s: Sealed): Promise<Policy> {
  const b = await open(k, s, POLICY_AD);
  try {
    const r = policySchema.safeParse(JSON.parse(b.toString('utf8')));
    if (!r.success) throw new Error();
    return r.data;
  } catch {
    throw new VaultError('corrupt', 'a value cannot be decrypted');
  } finally {
    b.fill(0);
  }
}

/** Verifies that the master-key-authenticated policy matches the cleartext
 * entry groups, presets and workspace links on disk; fails closed as corrupt
 * on any mismatch or missing seal so mutations and rekeys never bless offline
 * tampering. */
export async function verifyFilePolicy(k: Key, f: FileState): Promise<Policy | undefined> {
  const expected = canonicalPolicy(f.entries, f.presets, f.workspaceLinks);
  if (!f.policy) {
    if (expected) throw new VaultError('corrupt', 'a value cannot be decrypted');
    return undefined;
  }
  const policy = await openPolicy(k, f.policy);
  if (!expected || JSON.stringify(policy) !== JSON.stringify(expected)) throw new VaultError('corrupt', 'a value cannot be decrypted');
  return policy;
}

// The passphrase's window: an authenticator unlocks only within some days
// of the last time the passphrase was checked with the key. When, and the
// window then (days and auto-lock), is sealed under the key, so a program
// that can write the file can only put back an older one; its end is in
// the clear too (passphraseHint), for the UI only.

export async function sealWindow(k: Key, w: Window, now: Date): Promise<{ at: Sealed; hint: string }> {
  const at = new Date(Math.floor(now.getTime() / 1000) * 1000);
  const days = clampDays(w.days);
  const p = { at: formatRFC3339(at), days, autoLock: Math.floor(Math.max(w.autoLockMs, 0) / 1000) };
  return {
    at: await seal(k, Buffer.from(JSON.stringify(p)), PASSPHRASE_AT_AD),
    hint: formatRFC3339(new Date(at.getTime() + days * DAY)),
  };
}

/** The sealed window, when an unlock by an authenticator now is within
 * it (the days the lesser of days and those sealed); passphrase_due
 * otherwise. */
export async function openWindow(k: Key, passphraseAt: Sealed | undefined, days: number, nowDate: Date): Promise<Window> {
  const b = passphraseAt && (await open(k, passphraseAt, PASSPHRASE_AT_AD).catch(() => null));
  if (!b) throw err.due();
  let p: { at?: unknown; days?: unknown; autoLock?: unknown };
  try {
    p = JSON.parse(b.toString('utf8'));
  } catch {
    throw err.due();
  } finally {
    b.fill(0);
  }
  const at = typeof p.at === 'string' ? parseRFC3339(p.at) : null;
  if (!at || typeof p.days !== 'number' || p.days < MIN_PASSPHRASE_DAYS || typeof p.autoLock !== 'number' || p.autoLock < 0)
    throw err.due();
  const now = nowDate.getTime();
  const limit = Math.min(clampDays(days), p.days);
  if (at.getTime() <= new Date(ZERO_TIME).getTime() || now < at.getTime() || now >= at.getTime() + limit * DAY) throw err.due();
  return { days: p.days, autoLockMs: p.autoLock * 1000 };
}

/** v without its null members (zod's nullish), recursively. */
function dropNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dropNulls);
  if (v && typeof v === 'object')
    return Object.fromEntries(
      Object.entries(v)
        .filter(([, x]) => x !== null && x !== undefined)
        .map(([k, x]) => [k, dropNulls(x)]),
    );
  return v;
}
