// Saved ssh sign-in secrets in the vault store: one per machine and kind,
// the password and the key passphrase the user asked to keep and ssh's
// prompt each answers, sealed under the master key with the machine, its
// target and the kind (sshAdOf). The hub reads them only to answer ssh on
// its own host (features/machines/sshlogin.ts); no route gives one out. A
// hub of an earlier release kept one per machine: it reads the first of a
// machine's, and saving there keeps one again.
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
  type SSHSecretKind,
  type StoreInternal,
} from './types.ts';

const sshInfo = (e: SSHEntry): SSHInfo => ({ machine: e.machine, kind: e.kind, updated: e.updated });

/** The machines with a saved secret, without the secrets; no key needed. */
export const listSSH = (f: FileState): SSHInfo[] => f.ssh.map(sshInfo);

/** Saves machine's secret of its kind for target, replacing the one of
 * that kind it had and any kept for another target; needs the key. */
export function setSSHOp(ctx: StoreInternal, machine: string, target: string, s: SSHSecret): Promise<SSHInfo> {
  if (!validMachineID(machine) || machine === '') throw err.invalid('machine');
  if (!SSH_SECRET_KINDS.includes(s.kind)) throw err.invalid('kind');
  if (target === '' || Buffer.byteLength(target) > MAX_SSH_TARGET) throw err.invalid('target');
  if (s.secret === '' || Buffer.byteLength(s.secret) > MAX_SSH_SECRET) throw err.invalid(`secret longer than ${MAX_SSH_SECRET} bytes`);
  if (Buffer.byteLength(s.prompt) > MAX_SSH_PROMPT) throw err.invalid('prompt');
  return ctx.run(async () => {
    const k = ctx.need();
    const f = ctx.getState();
    const rest = f.ssh.filter((e) => e.machine !== machine || (e.kind !== s.kind && e.target === target));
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

/** machine's saved secrets for target, one of each kind at most: none
 * when it has none, or only ones saved for another target; vault_locked
 * without the key; corrupt when one does not open (edited, or sealed under
 * an earlier passphrase). */
export function getSSHOp(ctx: StoreInternal, machine: string, target: string): Promise<SSHSecret[]> {
  return ctx.run(async () => {
    const es = ctx.getState().ssh.filter((x) => x.machine === machine && x.target === target);
    if (!es.length) return [];
    const k = ctx.need();
    const out: SSHSecret[] = [];
    for (const e of es) {
      const b = await open(k, e.value, sshAdOf(e));
      try {
        const p = JSON.parse(b.toString('utf8')) as { secret?: unknown; prompt?: unknown };
        if (typeof p.secret !== 'string' || typeof p.prompt !== 'string') throw new Error();
        out.push({ kind: e.kind, prompt: p.prompt, secret: p.secret });
      } catch {
        throw new VaultError('corrupt', 'a value cannot be decrypted');
      } finally {
        b.fill(0);
      }
    }
    return out;
  });
}

/** Removes machine's saved secrets, or the one of kind; whether it had
 * any. No key needed: forgetting gives nothing out. */
export function deleteSSHOp(ctx: StoreInternal, machine: string, kind?: SSHSecretKind): Promise<boolean> {
  const gone = (e: SSHEntry) => e.machine === machine && (kind === undefined || e.kind === kind);
  return ctx.run(() => {
    const f = ctx.getState();
    if (!f.ssh.some(gone)) return false;
    ctx.commit({ ssh: f.ssh.filter((e) => !gone(e)) });
    return true;
  });
}
