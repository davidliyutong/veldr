// Signing an ssh machine in from a page, and with a secret the user saved.
//
// A page's sign-in runs ssh on the hub's host and passes its prompts to the
// page one at a time (the account's password, a key's passphrase, a
// one-time code); the user's answers go back to ssh through the askpass
// command (#kernel/machines/transport/askpass.ts). An answer to a password
// or passphrase prompt may ask to be remembered: once ssh has authenticated
// with it, it is sealed in the variable vault with the prompt it answered
// (#features/vault/ops/ssh.ts), never anywhere else. Answers to other
// prompts (one-time codes) are never kept.
//
// When ssh later cannot authenticate without the user, the hub answers that
// same prompt with the saved secret, once per connection attempt: an
// attempt it was given to and that still failed removes it, so a changed
// password is never offered twice and no account is locked out by retries.
import { randomBytes } from 'node:crypto';
import type { Audit } from '#kernel/audit.ts';
import { Fail, failOf } from '#kernel/fail.ts';
import type { Spec } from '#kernel/machines/spec.ts';
import type { Askpass, LoginResult, Prompt } from '#kernel/machines/transport/askpass.ts';
import type { Logger } from '#shared/lib/log.ts';
import type { SSHSecrets, SSHVaultState } from '#features/vault/ops/ssh.ts';
import type { SSHSecret, SSHSecretKind } from '#features/vault/store.ts';

/** What a page is asked or told next: ssh's prompt to answer (remember:
 * whether its answer can be kept), or how the sign-in ended (saved: the
 * answer was kept; save_error: why it was not). */
export type LoginStep =
  | { login: string; prompt: { kind: 'password' | 'passphrase' | 'other'; text: string; remember: boolean } }
  | { done: true; ok: boolean; code?: string; detail?: string; saved?: boolean; save_error?: string };

/** A machine's saved secret as pages see it, and whether the vault can
 * keep or give one now. */
export interface SecretStatus {
  saved: { kind: SSHSecretKind; updated: string } | null;
  vault: SSHVaultState;
}

export interface SSHLoginsOptions {
  askpass: Askpass;
  /** The vault's part; undefined when the hub has none. */
  secrets: () => SSHSecrets | undefined;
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
  remember?: SSHSecret;
  done?: Extract<LoginStep, { done: true }>;
  wake?: () => void;
}

const savable = (k: Prompt['kind']): k is SSHSecretKind => k === 'password' || k === 'passphrase';
/** As the vault's store takes it at most. */
export const MAX_ANSWER = 4 << 10;

export class SSHLogins {
  private readonly o: SSHLoginsOptions;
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
    const secrets = this.o.secrets();
    if (!secrets) return { saved: null, vault: 'unavailable' };
    const info = secrets.info(machine);
    return { saved: info ? { kind: info.kind, updated: info.updated } : null, vault: secrets.state() };
  }

  /** Removes a machine's saved secret; whether it had one. */
  async forget(machine: string): Promise<boolean> {
    this.quiet.delete(machine);
    return (await this.o.secrets()?.forget(machine)) ?? false;
  }

  /** Clears in-memory login and quiet state for a forgotten machine without
   * rewriting vault persistence (owned by vaultFeature's ctx.onForget). */
  forgetLocal(machine: string): void {
    this.cancel(machine);
    this.quiet.delete(machine);
  }

  /** Starts a page's sign-in to a machine, ending the one under way for
   * it; resolves with ssh's first prompt, or how it ended without one. */
  start(m: { id: string; target: string }): Promise<LoginStep> {
    this.cancel(m.id);
    const login: Login = { id: randomBytes(12).toString('hex'), machine: m.id, target: m.target, stop: new AbortController() };
    this.logins.set(m.id, login);
    void this.o.askpass
      .login({
        target: m.target,
        signal: login.stop.signal,
        timeoutMs: this.o.loginTimeoutMs ?? 5 * 60_000,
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
      .then((r) => this.finish(login, r));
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
    // An answer to the prompt asked again replaces the one before (it was wrong).
    if (login.remember?.prompt === p.prompt.text) login.remember = undefined;
    if (remember && savable(p.prompt.kind) && value !== '') login.remember = { kind: p.prompt.kind, prompt: p.prompt.text, secret: value };
    p.resolve(value);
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
  close(): void {
    for (const m of [...this.logins.keys()]) this.cancel(m);
  }

  private async step(login: Login): Promise<LoginStep> {
    for (;;) {
      if (login.done) return login.done;
      if (login.pending) {
        const { kind, text } = login.pending.prompt;
        // A host key is never asked (askpass.ts refuses it).
        return { login: login.id, prompt: { kind: kind === 'hostkey' ? 'other' : kind, text, remember: savable(kind) } };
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
    login.remember = undefined;
    if (r.ok && keep) {
      try {
        const secrets = this.o.secrets();
        if (!secrets) throw new Fail('unavailable', 503);
        await secrets.save(login.machine, login.target, keep);
        done.saved = true;
        this.o.audit.log(null, 'machine.ssh.secret_saved', { machine: login.machine, kind: keep.kind });
      } catch (e) {
        done.save_error = failOf(e).code;
      }
    }
    if (keep) keep.secret = '';
    if (r.ok) this.quiet.delete(login.machine);
    if (this.logins.get(login.machine) === login) this.logins.delete(login.machine);
    login.done = done;
    login.wake?.();
  }

  /** One attempt to sign spec's machine in with its saved secret: ssh's
   * prompt the secret was saved for is answered with it, once, and every
   * other prompt refused. Whether ssh authenticated. An attempt the secret
   * was given to and that failed removes it; one that never came to that
   * prompt (a host key question, a network failure) leaves it, and the
   * machine's next attempts wait a while before ssh is run for it again. */
  async auto(spec: Spec, signal: AbortSignal): Promise<boolean> {
    const secrets = this.o.secrets();
    const target = spec.target ?? '';
    if (spec.kind !== 'ssh' || !target || !secrets || !this.supported) return false;
    // The user is signing in themselves.
    if (this.logins.has(spec.id)) return false;
    if ((this.quiet.get(spec.id) ?? 0) > Date.now()) return false;
    const s = await secrets.use(spec.id, target).catch(() => undefined);
    if (!s) return false;
    let asked = false;
    let given = false;
    let r: LoginResult;
    try {
      r = await this.o.askpass.login({
        target,
        signal,
        tries: 1,
        timeoutMs: this.o.autoTimeoutMs ?? 30_000,
        ask: async (p) => {
          if (asked || p.text !== s.prompt) return null;
          asked = true;
          const secret = await s.take();
          given = secret !== null;
          return secret;
        },
      });
    } catch (e) {
      r = { ok: false, code: 'failed', detail: (e as Error).message };
    }
    if (r.ok) {
      this.quiet.delete(spec.id);
      if (given) this.o.audit.log(null, 'machine.ssh.secret_used', { machine: spec.id, kind: s.kind });
      return true;
    }
    if (given && r.code !== 'cancelled') {
      await secrets.forget(spec.id).catch(() => false);
      this.o.audit.log(null, 'machine.ssh.secret_forgotten', { machine: spec.id, reason: r.code ?? 'failed' });
      this.o.logger(`machine ${spec.label}: its saved ssh ${s.kind} was not accepted (${r.code ?? 'failed'}); it is forgotten`);
    } else if (r.code !== 'cancelled') {
      this.quiet.set(spec.id, Date.now() + (this.o.autoRetryMs ?? 5 * 60_000));
    }
    return false;
  }
}
