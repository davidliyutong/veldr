import type { PublisherGrant } from '#shared/cloud/registration.ts';
import { type CloudHttpClient } from '#shared/cloud/http.ts';
import { Fail } from '#shared/lib/fail.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { loadCloudCredentials, removeCloudCredentials, saveCloudCredentials } from './credentials.ts';
import type { CloudBinding, CloudCredentials, HubRegistration } from './types.ts';

interface Options {
  http: CloudHttpClient;
  file: string;
  hubId: string;
  now: () => number;
  report: (error: unknown) => void;
  onExpired: () => void;
  onRestored: () => void;
}

type Ticket = { token: string; expiresAt: number };

// A short service session can lapse without losing the durable registration.
// Only the exchange of that registration can establish its revocation.
export class PublisherAccess {
  private readonly o: Options;
  private readonly path: string;
  private registration: HubRegistration | null = null;
  private ticket?: Ticket;
  private timer?: ReturnType<typeof setTimeout>;
  private request?: { abort: AbortController; task: Promise<void> };
  private unseal?: () => void;
  private forgetToken?: () => void;

  constructor(opts: Options) {
    this.o = opts;
    this.path = '/v1/hubs/' + encodeURIComponent(opts.hubId);
    if (opts.file)
      try {
        this.bind(loadCloudCredentials(opts.file));
      } catch (e) {
        opts.report(e);
      }
  }

  get bound() {
    return this.registration;
  }
  get current(): CloudCredentials | null {
    const reg = this.registration;
    if (!reg || !this.ticket || this.ticket.expiresAt <= this.o.now()) return null;
    return {
      url: reg.url,
      user: reg.user,
      savedAt: reg.savedAt,
      registrationId: reg.registrationId,
      cloudDevices: reg.cloudDevices,
      token: this.ticket.token,
    };
  }

  private bind(reg: HubRegistration | null) {
    this.close();
    this.registration = reg;
    if (reg) this.unseal = defaultRedactor.register(reg.registration, 'cloud:registration');
  }

  close() {
    clearTimeout(this.timer);
    this.request?.abort.abort();
    this.request = undefined;
    this.ticket = undefined;
    this.forgetToken?.();
    this.forgetToken = undefined;
    this.unseal?.();
    this.unseal = undefined;
  }

  clear() {
    this.bind(null);
    try {
      removeCloudCredentials(this.o.file);
    } catch (error) {
      this.o.report(error);
    }
  }

  saveDevices(cloudDevices: Readonly<Record<string, CloudBinding>>) {
    if (!this.registration) return;
    this.registration = { ...this.registration, cloudDevices };
    try {
      saveCloudCredentials(this.o.file, this.registration);
    } catch (error) {
      this.o.report(error);
    }
  }

  private async exchange(reg: HubRegistration, signal?: AbortSignal) {
    const result = await this.o.http.cloudJson<Ticket>(reg.url, this.path + '/session', {
      method: 'POST',
      token: reg.registration,
      signal,
    });
    if (typeof result.token !== 'string' || !result.token || !Number.isFinite(result.expiresAt) || result.expiresAt <= this.o.now())
      throw new Fail('upstream_error', 502, 'Invalid hub session');
    return result;
  }

  async enroll(grant: PublisherGrant, signal: AbortSignal) {
    const prev = this.registration;
    const reg: HubRegistration = {
      ...grant,
      ...(prev?.url === grant.url && prev.user.id === grant.user.id ? { cloudDevices: prev.cloudDevices } : {}),
    };
    signal.throwIfAborted();
    try {
      saveCloudCredentials(this.o.file, reg);
    } catch (error) {
      void this.unregister(reg);
      throw error;
    }
    this.bind(reg);
    await this.ensure();
  }

  async unregister(reg: HubRegistration, session?: CloudCredentials | null) {
    try {
      const { token } = session ?? (await this.exchange(reg));
      await this.o.http.cloudJson(reg.url, this.path + '/registration/' + encodeURIComponent(reg.registrationId), {
        method: 'DELETE',
        token,
      });
    } catch {
      /* Offline sign-out retires the local secret first. */
    }
  }

  ensure() {
    if (this.current || !this.registration) return;
    return this.refresh();
  }

  // An earlier request can fail after a successful rotation. Only retire
  // the exact short session it used, then recheck the durable grant.
  rejected(token: string) {
    if (this.ticket?.token !== token) return;
    this.ticket = undefined;
    this.forgetToken?.();
    this.forgetToken = undefined;
    if (!this.request) this.retry(1000);
  }

  private retry(ms: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(true), ms);
    this.timer.unref?.();
  }

  private refresh(background = false): Promise<void> {
    if (this.request) return this.request.task;
    const reg = this.registration;
    if (!reg) return Promise.resolve();
    const abort = new AbortController();
    const task = this.exchange(reg, abort.signal)
      .then(
        (ticket) => {
          if (abort.signal.aborted) return;
          const restoring = !this.current;
          this.ticket = ticket;
          this.forgetToken?.();
          this.forgetToken = defaultRedactor.register(ticket.token, 'cloud:session');
          this.retry(Math.max(1000, Math.min(12 * 60_000, Math.floor((ticket.expiresAt - this.o.now()) * 0.8))));
          if (background && restoring) this.o.onRestored();
        },
        (error) => {
          if (abort.signal.aborted) return;
          if (error instanceof Fail && error.code === 'unauthenticated') {
            this.o.onExpired();
            return;
          }
          this.o.report(error);
          this.retry(10_000);
        },
      )
      .finally(() => {
        if (this.request?.abort === abort) this.request = undefined;
      });
    this.request = { abort, task };
    return task;
  }
}
