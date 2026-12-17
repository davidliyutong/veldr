// Access logging, noisy-audit/change throttling, machine cleanup, and
// workspace-linked preset env injection for the variable vault.
import { Fail } from '../../../../backend/kernel/fail.ts';
import type { Ctx } from '../../../../backend/kernel/http/env.ts';
import { formatRFC3339 } from '../../../../backend/shared/lib/times.ts';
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

export type ReleaseOutcome = 'ok' | 'vault_locked' | 'log_failed';

/** Checks the unlock generation captured when decrypting before and after
 * durably writing a release record:
 * - mismatch before writing: writes a vault_locked record and withholds values;
 * - write fails: returns log_failed and withholds values;
 * - mismatch after writing: leaves the written record untouched and withholds values;
 * - otherwise returns ok so the caller may deliver the values. */
export async function commitRelease(
  host: Pick<VaultHost, 'unlockGeneration' | 'record'>,
  gen: number | null,
  c: Ctx | null,
  event: string,
  rec: Omit<Access, 'id'>,
): Promise<ReleaseOutcome> {
  if (gen === null || host.unlockGeneration() !== gen) {
    await host.record(c, 'vault.access', { ...rec, result: Result.VaultLocked }).catch(() => false);
    return 'vault_locked';
  }
  const ok = await host.record(c, event, rec).catch(() => false);
  if (!ok) return 'log_failed';
  if (host.unlockGeneration() !== gen) return 'vault_locked';
  return 'ok';
}

/** Removes a forgotten machine's workspace links and saved ssh secrets. */
export async function forgetMachine(host: VaultHost, id: string): Promise<void> {
  let s: Store;
  try {
    s = host.open();
  } catch {
    return;
  }
  try {
    if (await s.forgetMachine(id)) host.audit(null, 'vault.machine_forgotten', { machine: id });
  } catch (e) {
    host.ctx.logger(`vault: forgetting machine ${id}: ${(e as Error).message}`);
    return;
  }
  host.changed();
}

/** A workspace may inject presets only from an enabled, unlocked vault
 * with an intact sealed policy and a durable access record. */
export async function workspaceEnv(
  host: VaultHost,
  machine: string,
  workspace: string,
  source: 'terminal' | 'chat',
): Promise<WorkspaceEnvResult> {
  const empty: WorkspaceEnvResult = { presets: [], env: {}, names: [], missing: [], locked: false };
  if (!machine || !workspace || !host.ctx.enabled()) return empty;
  let s: Store;
  try {
    s = host.open();
  } catch {
    return empty;
  }
  const gen = host.unlockGeneration();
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
  const wipeEnv = () => {
    for (const k of Object.keys(res.env)) res.env[k] = '';
  };
  const lockedResult = (): WorkspaceEnvResult => ({
    presets: res.presets,
    env: {},
    names: [],
    missing: [],
    locked: true,
  });
  if (res.locked) {
    await host
      .record(null, 'vault.access', {
        time: formatRFC3339(new Date()),
        m: machine,
        tool: source,
        client: clip(workspace, 64),
        result: Result.VaultLocked,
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
    // Values leave only once the release record is durably written and the
    // unlock generation still matches.
    const outcome = await commitRelease(host, gen, null, 'vault.injected', rec);
    if (outcome === 'vault_locked') {
      wipeEnv();
      return lockedResult();
    }
    if (outcome === 'log_failed') {
      wipeEnv();
      return { presets: res.presets, env: {}, names: [], missing: res.missing, locked: false, logFailed: true };
    }
    host.touch();
    for (const val of Object.values(res.env)) host.registerSecret?.(val, 'vault:env');
  } else if (gen === null || host.unlockGeneration() !== gen) {
    await host
      .record(null, 'vault.access', {
        time: formatRFC3339(new Date()),
        m: machine,
        tool: source,
        client: clip(workspace, 64),
        result: Result.VaultLocked,
      })
      .catch(() => {});
    return lockedResult();
  }
  return res;
}
