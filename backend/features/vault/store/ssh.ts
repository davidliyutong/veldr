// Saved ssh sign-in secrets in the vault store: one per machine, the
// password or key passphrase the user asked to keep and ssh's prompt it
// answers, sealed under the master key with the machine, its target and the
// kind (sshAdOf). The hub reads one only to answer ssh on its own host
// (features/machines/sshlogin.ts); no route gives one out.
import { formatRFC3339 } from '#shared/lib/times.ts';
import { open, seal, VaultError } from '../crypto.ts';
import {
  err,
  MAX_SSH_PROMPT,
  MAX_SSH_SECRET,
  MAX_SSH_SECRETS,
  MAX_SSH_TARGET,
  SSH_SECRET_KINDS,
  sshAdOf,
  validMachineID,
  type FileState,
  type SSHEntry,
  type SSHInfo,
  type SSHSecret,
  type StoreInternal,
} from './types.ts';

const sshInfo = (e: SSHEntry): SSHInfo => ({ machine: e.machine, kind: e.kind, updated: e.updated });

/** The machines with a saved secret, without the secrets; no key needed. */
export const listSSH = (f: FileState): SSHInfo[] => f.ssh.map(sshInfo);

/** Saves machine's secret for target, replacing the one it had; needs the
 * key. */
export function setSSHOp(ctx: StoreInternal, machine: string, target: string, s: SSHSecret): Promise<SSHInfo> {
  if (!validMachineID(machine) || machine === '') throw err.invalid('machine');
  if (!SSH_SECRET_KINDS.includes(s.kind)) throw err.invalid('kind');
  if (target === '' || Buffer.byteLength(target) > MAX_SSH_TARGET) throw err.invalid('target');
  if (s.secret === '' || Buffer.byteLength(s.secret) > MAX_SSH_SECRET) throw err.invalid(`secret longer than ${MAX_SSH_SECRET} bytes`);
  if (Buffer.byteLength(s.prompt) > MAX_SSH_PROMPT) throw err.invalid('prompt');
  return ctx.run(async () => {
    const k = ctx.need();
    const f = ctx.getState();
    const rest = f.ssh.filter((e) => e.machine !== machine);
    if (rest.length >= MAX_SSH_SECRETS) throw new VaultError('full', 'too many saved ssh secrets');
    const n: SSHEntry = { machine, target, kind: s.kind, value: { nonce: '', ciphertext: '' }, updated: formatRFC3339(ctx.now()) };
    const plain = Buffer.from(JSON.stringify({ secret: s.secret, prompt: s.prompt }), 'utf8');
    try {
      n.value = await seal(k, plain, sshAdOf(n));
    } finally {
      plain.fill(0);
    }
    ctx.commit({ ssh: [...rest, n] });
    return sshInfo(n);
  });
}

/** machine's saved secret for target: undefined when it has none, or one
 * saved for another target; vault_locked without the key; corrupt when it
 * does not open (edited, or sealed under an earlier passphrase). */
export function getSSHOp(ctx: StoreInternal, machine: string, target: string): Promise<SSHSecret | undefined> {
  return ctx.run(async () => {
    const e = ctx.getState().ssh.find((x) => x.machine === machine);
    if (!e || e.target !== target) return undefined;
    const k = ctx.need();
    const b = await open(k, e.value, sshAdOf(e));
    try {
      const p = JSON.parse(b.toString('utf8')) as { secret?: unknown; prompt?: unknown };
      if (typeof p.secret !== 'string' || typeof p.prompt !== 'string') throw new Error();
      return { kind: e.kind, prompt: p.prompt, secret: p.secret };
    } catch {
      throw new VaultError('corrupt', 'a value cannot be decrypted');
    } finally {
      b.fill(0);
    }
  });
}

/** Removes machine's saved secret; whether it had one. No key needed:
 * forgetting gives nothing out. */
export function deleteSSHOp(ctx: StoreInternal, machine: string): Promise<boolean> {
  return ctx.run(() => {
    const f = ctx.getState();
    if (!f.ssh.some((e) => e.machine === machine)) return false;
    ctx.commit({ ssh: f.ssh.filter((e) => e.machine !== machine) });
    return true;
  });
}
