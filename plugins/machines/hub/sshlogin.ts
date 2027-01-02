// Signing an ssh machine in from a page, and with a secret the user saved.
//
// A page's sign-in runs ssh on the hub's host and passes its prompts to the
// page one at a time (the account's password, a key's passphrase, a
// one-time code); the user's answers go back to ssh through the askpass
// command (#kernel/machines/transport/askpass.ts). An answer to a password
// or passphrase prompt may ask to be remembered: once ssh has authenticated
// with it, it is sealed in the variable vault with the prompt it answered
// (plugins/vault/hub/ops/ssh.ts), never anywhere else. Answers to other
// prompts (one-time codes) are never kept.
//
// A machine keeps one secret of each kind: a key's passphrase and the
// account's password both, for an ssh that asks for one after the other.
// When ssh later cannot authenticate without the user, the hub answers
// each prompt a secret was saved for with it, once per connection attempt:
// an attempt they were given to and that still failed removes the last one
// given (the passphrase that unlocked a key was right if ssh went on to the
// password), so a changed password is never offered twice and no account
// is locked out by retries.
import { randomBytes } from 'node:crypto';
import type { Audit, Who } from '../../../backend/plugin-api/log.ts';
import { Fail, failOf } from '../../../backend/plugin-api/errors.ts';
import type { Spec } from '../../../backend/plugin-api/machines.ts';
import { TRUST_HOST_KEY, type Askpass, type LoginResult, type Prompt } from '../../../backend/plugin-api/owned/machines.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import { Pending } from '../../../backend/plugin-api/async.ts';
import type { ServiceRef } from '../../../backend/plugin-api/plugin.ts';
import type { SSHSecret, SSHSecrets, SSHUse } from './contract.ts';
import { isSecretKind, type SecretKind, type SecretStatus } from '../shared/contract.ts';

/** What a page is asked or told next: ssh's prompt to answer (remember:
 * whether its answer can be kept; a host key never seen with its host and
 * fingerprint, which only acceptHostKey answers), or how the sign-in ended
 * (saved: the answer was kept; save_error: why it was not). */
export type LoginStep =
  | {
      login: string;
      prompt: {
        kind: SecretKind | 'hostkey' | 'other';
        text: string;
        remember: boolean;
        host?: string;
        fingerprint?: string;
      };
    }
  | { done: true; ok: boolean; code?: string; detail?: string; saved?: boolean; save_error?: string };

export interface SSHLoginsOptions {
  askpass: Askpass;
  secrets(): ServiceRef<SSHSecrets> | undefined;
  audit: Audit;
  logger: Logger;
  /** How long a prompt waits for the page's answer. */
  promptTimeoutMs?: number;
  /** How long a page's sign-in and one with a saved secret may take. */
  loginTimeoutMs?: number;
  autoTimeoutMs?: number;
  /** How long a machine's saved secret is left alone after an attempt
   * that did not come to its prompt. */
  autoRetryMs?: number;
}

interface Login {
  id: string;
  machine: string;
  target: string;
  stop: AbortController;
  pending?: { prompt: Prompt; resolve: (v: string | null) => void; timer: ReturnType<typeof setTimeout> };
  /** The answers to keep once ssh has authenticated, one per prompt. */
  remember: SSHSecret[];
  vault?: ServiceRef<SSHSecrets>;
  done?: Extract<LoginStep, { done: true }>;
  wake?: () => void;
}

/** As the vault's store takes it at most. */
export const MAX_ANSWER = 4 << 10;

export class SSHLogins {
  private readonly o: SSHLoginsOptions;
  private readonly work = new Pending();
  private readonly logins = new Map<string, Login>();
  /** Until when no ssh is run with a machine's saved secret: its last
   * attempt did not come to the secret's prompt. A page's sign-in ends it. */
  private readonly quiet = new Map<string, number>();

  constructor(o: SSHLoginsOptions) {
    this.o = o;
  }

  get supported(): boolean {
    return this.o.askpass.supported;
  }

  status(machine: string): SecretStatus {
    const secrets = this.o.secrets()?.current();
    if (!secrets) return { secrets: [], vault: 'off' };
    const list = secrets
      .infos(machine)
      .map((i) => ({ kind: i.kind, updated: i.updated }))
      .sort((a, b) => b.updated.localeCompare(a.updated));
    return { secrets: list, vault: secrets.state() };
  }

  /** Removes a machine's saved secrets, or the one of kind; whether it had any. */
  async forget(machine: string, kind?: SecretKind): Promise<boolean> {
    this.quiet.delete(machine);
    return (await this.o.secrets()?.call((api) => api.forget(machine, kind))) ?? false;
  }

  /** Clears in-memory login and quiet state for a forgotten machine without
   * rewriting the vault's own persistent state. */
  forgetLocal(machine: string): void {
    this.cancel(machine);
    this.quiet.delete(machine);
  }

  /** Clears the saved-secret retry cooldown for one machine, or all machines
   * when omitted (manual Retry or OS wake-from-sleep). */
  clearQuiet(machine?: string): void {
    if (machine === undefined) this.quiet.clear();
    else this.quiet.delete(machine);
  }

  /** Starts a page's sign-in to a machine, ending the one under way for
   * it; resolves with ssh's first prompt, or how it ended without one. */
  start(m: { id: string; target: string }): Promise<LoginStep> {
    this.cancel(m.id);
    const login: Login = {
      id: randomBytes(12).toString('hex'),
      machine: m.id,
      target: m.target,
      stop: new AbortController(),
      remember: [],
      vault: this.o.secrets()?.capture(),
    };
    this.logins.set(m.id, login);
    void this.work.track(
      this.o.askpass
        .login({
          target: m.target,
          signal: login.stop.signal,
          timeoutMs: this.o.loginTimeoutMs ?? 5 * 60_000,
          // A key never seen is the page's to accept (acceptHostKey).
          hostKeys: true,
          ask: (prompt) =>
            new Promise<string | null>((resolve) => {
              // ssh asks one thing at a time; a prompt left unanswered is refused.
              login.pending?.resolve(null);
              const timer = setTimeout(
                () => {
                  if (login.pending?.resolve === resolve) login.pending = undefined;
                  resolve(null);
                },
                this.o.promptTimeoutMs ?? 2 * 60_000,
              );
              login.pending = { prompt, resolve, timer };
              login.wake?.();
            }),
        })
        .catch((e): LoginResult => ({ ok: false, code: 'failed', detail: (e as Error).message }))
        .then((r) => this.finish(login, r)),
    );
    return this.step(login);
  }

  /** Answers the prompt a sign-in waits on; resolves with the next prompt
   * or how the sign-in ended. remember keeps the answer once ssh has
   * authenticated, for a password or passphrase prompt only. */
  answer(machine: string, id: string, value: string, remember: boolean): Promise<LoginStep> {
    const login = this.logins.get(machine);
    const p = login?.id === id ? login.pending : undefined;
    if (!login || !p) throw new Fail('login_gone', 409, 'the sign-in ended or waits for no answer');
    login.pending = undefined;
    clearTimeout(p.timer);
    // A host key is accepted only by acceptHostKey: an answer declines it.
    if (p.prompt.hostKey) {
      p.resolve(null);
      return this.step(login);
    }
    // An answer to the prompt asked again replaces the one before (it was
    // wrong); a kind answered at another prompt keeps the newest.
    const kind = p.prompt.kind;
    login.remember = login.remember.filter((r) => r.prompt !== p.prompt.text && r.kind !== kind);
    if (remember && isSecretKind(kind) && value !== '') login.remember.push({ kind, prompt: p.prompt.text, secret: value });
    p.resolve(value);
    return this.step(login);
  }

  /** Accept only the exact fingerprint in the current SSH challenge. */
  acceptHostKey(machine: string, id: string, fingerprint: string, who: Who | null = null): Promise<LoginStep> {
    const login = this.logins.get(machine);
    const p = login?.id === id ? login.pending : undefined;
    if (!login || !p) throw new Fail('login_gone', 409, 'the sign-in ended or waits for no answer');
    const asked = p.prompt.hostKey;
    if (!asked || asked.fingerprint !== fingerprint) throw new Fail('host_key_mismatch', 409, 'the sign-in asks about no such key');
    login.pending = undefined;
    clearTimeout(p.timer);
    this.o.audit.log(who, 'machine.ssh.hostkey_accepted', { machine, host: asked.host, fingerprint });
    p.resolve(TRUST_HOST_KEY);
    return this.step(login);
  }

  /** Ends a machine's sign-in (the one of id; any without). */
  cancel(machine: string, id?: string): boolean {
    const login = this.logins.get(machine);
    if (!login || (id !== undefined && login.id !== id)) return false;
    login.stop.abort();
    if (login.pending) {
      clearTimeout(login.pending.timer);
      login.pending.resolve(null);
      login.pending = undefined;
    }
    return true;
  }

  /** Ends every sign-in (the hub stops). */
  async close(): Promise<void> {
    for (const m of [...this.logins.keys()]) this.cancel(m);
    await this.work.idle();
  }

  private async step(login: Login): Promise<LoginStep> {
    for (;;) {
      if (login.done) return login.done;
      if (login.pending) {
        const { kind, text, hostKey } = login.pending.prompt;
        if (hostKey)
          return {
            login: login.id,
            prompt: { kind: 'hostkey', text, remember: false, host: hostKey.host, fingerprint: hostKey.fingerprint },
          };
        return { login: login.id, prompt: { kind: kind === 'hostkey' ? 'other' : kind, text, remember: isSecretKind(kind) } };
      }
      await new Promise<void>((r) => (login.wake = r));
      login.wake = undefined;
    }
  }

  private async finish(login: Login, r: LoginResult): Promise<void> {
    const done: Extract<LoginStep, { done: true }> = { done: true, ok: r.ok };
    if (r.code) done.code = r.code;
    if (r.detail) done.detail = r.detail;
    const keep = login.remember;
    login.remember = [];
    if (r.ok && keep.length && !login.stop.signal.aborted) {
      try {
        for (const k of keep) {
          login.stop.signal.throwIfAborted();
          const saved = await login.vault?.call(async (secrets) => {
            await secrets.save(login.machine, login.target, k);
            return true;
          });
          if (!saved) throw new Fail('plugin_disabled', 404);
          this.o.audit.log(null, 'machine.ssh.secret_saved', { machine: login.machine, kind: k.kind });
        }
        done.saved = true;
      } catch (e) {
        done.save_error = failOf(e).code;
      }
    }
    for (const k of keep) k.secret = '';
    if (r.ok) this.quiet.delete(login.machine);
    if (this.logins.get(login.machine) === login) this.logins.delete(login.machine);
    login.done = done;
    login.wake?.();
  }

  /** One attempt to sign spec's machine in with its saved secrets: each
   * prompt a secret was saved for is answered with it, once, and every
   * other prompt refused. Whether ssh authenticated. An attempt secrets
   * were given to and that failed removes the last one given; one that
   * never came to their prompts (a host key question, a network failure)
   * leaves them, and the machine's next attempts wait a while before ssh
   * is run for it again. */
  async auto(spec: Spec, signal: AbortSignal): Promise<boolean> {
    if (spec.kind !== 'ssh' || !spec.target || !this.supported) return false;
    return (await this.o.secrets()?.call((api, stop) => this.withVault(api, spec, spec.target!, AbortSignal.any([signal, stop])))) ?? false;
  }

  private async withVault(secrets: SSHSecrets, spec: Spec, target: string, signal: AbortSignal): Promise<boolean> {
    // The user is signing in themselves.
    if (this.logins.has(spec.id)) return false;
    if ((this.quiet.get(spec.id) ?? 0) > Date.now()) return false;
    const uses = await secrets.use(spec.id, target).catch(() => []);
    if (signal.aborted || !uses.length) return false;
    const asked = new Set<SSHUse>();
    const given: SSHUse[] = [];
    /** Kinds given that ssh showed were wrong, forgotten whatever the end. */
    const wrong = new Set<SecretKind>();
    let r: LoginResult;
    try {
      r = await this.o.askpass.login({
        target,
        signal,
        tries: 1,
        timeoutMs: this.o.autoTimeoutMs ?? 30_000,
        ask: async (p) => {
          const s = uses.find((u) => u.prompt === p.text && !asked.has(u));
          // ssh asks for a key's passphrase again after a wrong one.
          if (!s && /^bad passphrase/i.test(p.text) && given.some((g) => g.kind === 'passphrase')) wrong.add('passphrase');
          if (!s) return null;
          asked.add(s);
          const secret = await s.take();
          if (signal.aborted) return null;
          if (secret !== null) given.push(s);
          return secret;
        },
      });
    } catch (e) {
      r = { ok: false, code: 'failed', detail: (e as Error).message };
    }
    if (signal.aborted) return false;
    const forget = async (kind: SecretKind, reason: string) => {
      await secrets.forget(spec.id, kind).catch(() => false);
      this.o.audit.log(null, 'machine.ssh.secret_forgotten', { machine: spec.id, kind, reason });
      this.o.logger(`machine ${spec.label}: its saved ssh ${kind} was not accepted (${reason}); it is forgotten`);
    };
    for (const kind of wrong) await forget(kind, 'wrong');
    if (r.ok) {
      this.quiet.delete(spec.id);
      for (const s of given) if (!wrong.has(s.kind)) this.o.audit.log(null, 'machine.ssh.secret_used', { machine: spec.id, kind: s.kind });
      return true;
    }
    if (r.code === 'cancelled') return false;
    const last = given.filter((g) => !wrong.has(g.kind)).at(-1);
    if (last) await forget(last.kind, r.code ?? 'failed');
    // Nothing that may be right was given: the machine waits a while.
    else this.quiet.set(spec.id, Date.now() + (this.o.autoRetryMs ?? 5 * 60_000));
    return false;
  }
}
