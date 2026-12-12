// Access logging, noisy-audit/change throttling, machine cleanup, and
// workspace-linked preset env injection for the variable vault.
import { Fail } from '#kernel/fail.ts';
import type { Client, Ctx } from '#kernel/http/env.ts';
import { formatRFC3339 } from '#shared/lib/times.ts';
import { noisy, released, Result, type Access } from '../accesslog.ts';
import { isCode } from '../crypto.ts';
import type { Store } from '../store.ts';
import { accessFields, CHANGED_EVERY, clip, NOISY_EVERY, type VaultHost, type WorkspaceEnvResult } from './types.ts';

export class AccessRecorder {
  readonly #host: VaultHost;
  readonly #noisy = new Map<
    string,
    { last: number; suppressed: number; pending?: Record<string, unknown>; flush?: ReturnType<typeof setTimeout> }
  >();
  #changedAt = 0;
  #changedLater: ReturnType<typeof setTimeout> | null = null;
  #stopped = false;

  constructor(host: VaultHost) {
    this.#host = host;
  }

  /** Writes rec to the access log and to the audit log as event (c: a
   * page's request). A release's record is committed first: false when it
   * could not be, and the values must not leave. Lists and refusals are
   * merged and rate-limited. */
  async record(c: Ctx | null, event: string, rec: Omit<Access, 'id'>): Promise<boolean> {
    const quiet = noisy(rec.result);
    const { kept, ok } = await this.#host.accessLog().add(rec, quiet, released(rec.result));
    const fields = accessFields(kept);
    if (!quiet || this.#auditNoisy(`${kept.m}\x00${kept.result}`, fields)) this.#host.audit(c, event, fields);
    this.#changedThrottled();
    return ok;
  }

  /** Whether a noisy record of key is audited now: the first, then one a
   * while, with the number not written since; the last of a burst is
   * written when the while is over. */
  #auditNoisy(key: string, fields: Record<string, unknown>): boolean {
    const every = this.#host.o.noisyEveryMs ?? NOISY_EVERY;
    const at = Date.now();
    const na = this.#noisy.get(key);
    if (!na) {
      this.#noisy.set(key, { last: at, suppressed: 0 });
      return true;
    }
    if (at - na.last < every) {
      na.suppressed++;
      na.pending = fields;
      if (!na.flush && !this.#stopped)
        na.flush = setTimeout(
          () => {
            na.flush = undefined;
            if (!na.pending) return;
            const f = na.pending;
            if (na.suppressed > 1) f.suppressed = na.suppressed - 1;
            Object.assign(na, { last: Date.now(), suppressed: 0, pending: undefined });
            this.#host.audit(null, 'vault.access', f);
          },
          every - (at - na.last),
        );
      return false;
    }
    if (na.flush) clearTimeout(na.flush);
    na.flush = undefined;
    if (na.suppressed > 0) fields.suppressed = na.suppressed;
    Object.assign(na, { last: at, suppressed: 0, pending: undefined });
    return true;
  }

  /** Makes the pages load the vault again after an access record, at most
   * once a while, the last change included. */
  #changedThrottled(): void {
    const every = this.#host.o.changedEveryMs ?? CHANGED_EVERY;
    const wait = every - (Date.now() - this.#changedAt);
    if (wait > 0) {
      if (!this.#changedLater && !this.#stopped)
        this.#changedLater = setTimeout(() => {
          this.#changedLater = null;
          this.#changedAt = Date.now();
          this.#host.changed();
        }, wait);
      return;
    }
    this.#changedAt = Date.now();
    this.#host.changed();
  }

  /** The record of values a page takes (a reveal, an export). */
  pageAccess(c: Ctx, tool: string, names: string[], result: string): Omit<Access, 'id'> {
    let remote = c.env.remote ?? '';
    const fwd = c.req.header('X-Forwarded-For');
    if (fwd) remote = `${clip(fwd, 256)} via ${remote}`;
    const ua = clip(c.req.header('User-Agent'), 256);
    return {
      time: formatRFC3339(new Date()),
      m: '',
      tool,
      names,
      ...(remote ? { remote } : {}),
      ...(ua ? { userAgent: ua } : {}),
      result,
    };
  }

  /** A release whose record could not be written: the value stays. */
  failLog(): never {
    throw new Fail(Result.LogFailed, 500, 'the access could not be recorded, so the value was not released');
  }

  stop(): void {
    this.#stopped = true;
    if (this.#changedLater) clearTimeout(this.#changedLater);
    for (const na of this.#noisy.values()) if (na.flush) clearTimeout(na.flush);
    this.#changedLater = null;
  }
}

/** Removes a forgotten machine's permissions from the vault store. */
export async function forgetMachine(host: VaultHost, id: string): Promise<void> {
  let s: Store;
  try {
    s = host.open();
  } catch {
    return;
  }
  try {
    const names = await s.forgetMachine(id);
    if (names.length) host.audit(null, 'vault.machine_forgotten', { machine: id, names });
  } catch (e) {
    host.ctx.logger(`vault: forgetting machine ${id}: ${(e as Error).message}`);
    return;
  }
  host.changed();
}

/** Resolves workspace-linked vault presets for injection into a new
 * terminal or chat panel on machine, opened by a client of that kind.
 * Never releases values while the vault plugin is disabled for that
 * client, the vault is locked, the sealed policy is
 * tampered, or the durable access log write fails. */
export async function workspaceEnv(
  host: VaultHost,
  machine: string,
  workspace: string,
  source: 'terminal' | 'chat',
  client: Client,
): Promise<WorkspaceEnvResult> {
  const empty: WorkspaceEnvResult = { presets: [], env: {}, names: [], missing: [], locked: false };
  if (!machine || !workspace) return empty;
  if (!host.ctx.enabledFor(client)) return empty;
  let s: Store;
  try {
    s = host.open();
  } catch {
    return empty;
  }
  let res: Awaited<ReturnType<Store['resolveWorkspaceEnv']>>;
  try {
    res = await s.resolveWorkspaceEnv(machine, workspace);
  } catch (e) {
    const corrupt = isCode(e, 'corrupt');
    host.ctx.logger(`vault: resolving workspace presets for ${machine}/${workspace}: ${(e as Error).message}`);
    if (corrupt) {
      await host
        .record(null, 'vault.access', {
          time: formatRFC3339(new Date()),
          m: machine,
          tool: source,
          client: clip(workspace, 64),
          result: 'corrupt',
        })
        .catch(() => {});
      return { ...empty, corrupt: true };
    }
    return empty;
  }
  if (!res.presets.length) return res;
  if (res.locked) {
    await host
      .record(null, 'vault.access', {
        time: formatRFC3339(new Date()),
        m: machine,
        tool: source,
        client: clip(workspace, 64),
        result: 'vault_locked',
      })
      .catch(() => {});
    return res;
  }
  if (res.names.length > 0) {
    const rec: Omit<Access, 'id'> = {
      time: formatRFC3339(new Date()),
      m: machine,
      tool: source,
      names: res.names,
      client: clip(workspace, 64),
      result: Result.Injected,
    };
    // Values leave only once the release record is durably written.
    if (!(await host.record(null, 'vault.injected', rec))) {
      for (const k of Object.keys(res.env)) res.env[k] = '';
      return { presets: res.presets, env: {}, names: [], missing: res.missing, locked: false, logFailed: true };
    }
    host.touch();
    for (const val of Object.values(res.env)) host.registerSecret?.(val, 'vault:env');
  }
  return res;
}
