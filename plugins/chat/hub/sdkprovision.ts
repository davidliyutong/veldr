// The hub's part in getting Anthropic's Agent SDK to the machines whose
// chat hosts run Claude Code's chats (claudesdk.ts): before a request that
// starts such a chat, the machine side's action sdk says whether the pinned
// version is installed and, unless the hub is offline, has the machine
// download it itself from the npm registry (curl or wget, checked against
// the pinned integrity). A machine that cannot gets it from the hub
// (sdkUpload), as VS Code's releases and the machine builds come: first of
// the operator's directories (--seed-dir), the hub's cache, and the hub's
// own download from the registry (through the proxy of its environment),
// each checked against the pinned integrity before it is used, cached or
// sent. Nothing of it is part of the hub.
//
// A machine whose chat host could not get the SDK is refused with
// sdk_unavailable, saying what each source said (a URL by its origin and
// path only); that failure holds for a while on the same agent session for
// the asks of a page's subscriptions, while a new chat asks again. Each
// install is audited (chat.sdk_install): the machine, where its copy came
// from, whether it was installed.
import { createHash } from 'node:crypto';
import { rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import { downloadArtifactResumable } from '../../../backend/plugin-api/downloads.ts';
import { readRegular } from '../../../backend/plugin-api/filesystem.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { FetchLike } from '../../../backend/plugin-api/network.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import { createOutboundFetch } from '../../../backend/plugin-api/network.ts';
import { redactURLs, shownURL, downloadURLRefusal } from '../../../backend/plugin-api/network.ts';
import { SerialQueue, waitForResult } from '../../../backend/plugin-api/async.ts';
import { ChunkWriter, readLine } from '../../../backend/plugin-api/agentproto.ts';
import * as chat from '../../../backend/plugin-api/chatproto.ts';
import { closeStream } from '../../../backend/plugin-api/streams.ts';
import type { AuditFields } from '../../../backend/plugin-api/log.ts';
import type { Context } from '../../../backend/plugin-api/plugin.ts';
import type { Machine } from '../../../backend/plugin-api/machines.ts';
import { pruneCache } from '../../../backend/plugin-api/downloads.ts';
import { auditText } from './audit.ts';
import {
  CLAUDE_SDK,
  MAX_SDK_TARBALL,
  NPM_REGISTRY,
  integrityRefusal,
  pinnedSha512,
  tarballURL,
  type NpmTarball,
} from '../shared/claudesdk.ts';
import { chatProtocol } from '../protocol.ts';

export interface SdkProvisionOptions {
  transport: Pick<Context, 'call' | 'open'>;
  /** The operator's directories of artifacts (--seed-dir), searched first. */
  seedDirs?: readonly string[];
  /** Additional dynamic seed directories (e.g. deps ArtifactStore claude-agent-sdk cache). */
  extraSeedDirs?: () => readonly string[];
  /** The hub's cache of the tarballs it got. */
  cacheDir: string;
  /** Never download: neither the hub nor the machines (--offline). */
  offline?: boolean;
  /** The npm registry (--npm-registry): http or https, without user
   * information, query or fragment (serve refuses another). */
  registry?: string;
  logger: Logger;
  /** The pinned tarball (tests pin their own). */
  pin?: NpmTarball;
  /** Dynamic pin resolver (wired from depsFeature: override -> manifest -> compiled pin).
   * When provided, pin updates and rollbacks take effect immediately on the next session. */
  resolvePin?: () => NpmTarball;
  /** Bounds the hub's download, the machine's (its action's answer), and
   * the upload with its install. */
  downloadMs?: number;
  machineMs?: number;
  uploadMs?: number;
  /** Bounds the hub's load of its tarball, which the machines that need it
   * share: one that has not settled by then is dropped, and the next ask
   * loads it anew. By default the download's bound and a minute. */
  loadMs?: number;
  /** The clock (tests move it). */
  now?: () => number;
  /** Optional custom fetch for hub-side SDK downloads (tests). */
  fetch?: FetchLike;
}

/** How long a machine's word that it has the SDK holds on the same agent
 * session: asked again after that, it keeps its copy in use (the machine's
 * retention counts from the last use) or installs it again if it went. */
export const SDK_RECHECK_MS = 60 * 60_000;

/** How long a machine's failure to get the SDK holds on the same agent
 * session for the asks of a page's subscriptions, which would otherwise run
 * every source again each time a page shows the chat; a new chat (the
 * user's own request) asks again. */
export const SDK_FAILURE_MS = 5 * 60_000;

/** The audit record of an install. */
export const SDK_AUDIT_EVENT = 'chat.sdk_install';

/** Where a machine's copy came from: its own download, or the hub's upload
 * of an operator's copy, its cache or its own download; none when nothing
 * was tried (offline, with no copy). */
export type SdkSource = 'machine' | 'seed' | 'cache' | 'download' | 'none';

/** What an ask of the hub may say of its caller. */
export interface EnsureOptions {
  /** Asks again although the machine failed lately (a new chat). */
  retry?: boolean;
  /** Writes an audit record of the caller's (the install). */
  audit?: (event: string, fields: AuditFields) => void;
}

/** The hub's refusal of a Claude Code chat the machine cannot run. */
export const sdkUnavailable = (message: string): Fail => new Fail(chat.Code.SdkUnavailable, 503, message);

const sha512 = (b: Uint8Array): string => createHash('sha512').update(b).digest('base64');

const DOWNLOAD_MS = 5 * 60_000;

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** Whether an abort's reason is a bound's rather than the caller's leaving. */
const isTimeout = (reason: unknown): boolean => (reason as { name?: unknown } | null)?.name === 'TimeoutError';

/** The bytes of the regular file at p, at most max; null when there is none.
 * Re-exported from #shared/host/regular.ts. */
export { readRegular };

/** The hub's tarball and where it came from. */
interface HubTarball {
  bytes: Buffer;
  source: Exclude<SdkSource, 'machine' | 'none'>;
}

/** Why the hub has no tarball, with the last source it tried. */
class NoTarball extends Error {
  readonly source: SdkSource;
  constructor(message: string, source: SdkSource) {
    super(message);
    this.source = source;
  }
}

/** What a machine's chat host needs of the SDK, as this hub got it there. */
interface MachineState {
  /** The agent session the SDK was found installed on; null until then. */
  session: object | null;
  /** Pin identity verified on session (`name@version#integrity#entrySha256`). */
  pinKey: string;
  /** Pin version verified on session (for Dependency Doctor). */
  version: string;
  /** When it was. */
  at: number;
  /** The last failure to get it there, on which agent session and when. */
  failure: { session: object | null; pinKey: string; version: string; at: number; error: unknown } | null;
  readonly lock: SerialQueue;
}

/** Read-only snapshot of a machine's cached SDK provisioning state (zero network/IPC). */
export interface CachedSdkStatus {
  readonly state: 'ready' | 'failed' | 'unknown';
  readonly version?: string;
  readonly checkedAt?: string;
  readonly errorCode?: string;
}

const pinIdentity = (t: NpmTarball): string => JSON.stringify([t.name, t.version, t.file, t.integrity, t.entry, t.entrySha256, t.files]);

const samePin = (a: NpmTarball, b: NpmTarball): boolean =>
  a.name === b.name &&
  a.version === b.version &&
  a.file === b.file &&
  a.integrity === b.integrity &&
  a.entry === b.entry &&
  a.entrySha256 === b.entrySha256 &&
  a.files.length === b.files.length &&
  a.files.every((f, i) => f === b.files[i]);

/** The SDK on the machines, as this hub got it there. */
export class SdkProvision {
  private readonly staticPin: NpmTarball;
  private readonly registry: string;
  private readonly o: SdkProvisionOptions;
  private readonly states = new Map<string, MachineState>();
  /** The hub's tarball, loaded once for every machine that waits for it;
   * keyed by active pin identity so pin updates/rollbacks load the new pin immediately. */
  private load: { key: string; promise: Promise<HubTarball> } | null = null;

  constructor(o: SdkProvisionOptions) {
    this.o = o;
    this.staticPin = o.pin ?? CLAUDE_SDK;
    const registry = o.registry || NPM_REGISTRY;
    const why = downloadURLRefusal(registry);
    if (why) throw new Error(`the npm registry ${shownURL(registry)}: ${why}`);
    this.registry = registry;
  }

  /** Effective pinned tarball (resolved dynamically when resolvePin is configured). */
  get pin(): NpmTarball {
    return this.o.resolvePin ? this.o.resolvePin() : this.staticPin;
  }

  /** Effective registry tarball URL for the current pin. */
  get url(): string {
    return tarballURL(this.pin, this.registry);
  }

  private get now(): number {
    return (this.o.now ?? Date.now)();
  }

  private state(id: string): MachineState {
    let s = this.states.get(id);
    if (!s) this.states.set(id, (s = { session: null, pinKey: '', version: '', at: 0, failure: null, lock: new SerialQueue() }));
    return s;
  }

  /** Read-only cached provisioning status for a machine (for Dependency Doctor). */
  cachedStatus(id: string): CachedSdkStatus {
    const s = this.states.get(id);
    if (!s) return { state: 'unknown' };
    if (s.failure) {
      const code = (s.failure.error as { code?: unknown } | null)?.code;
      return {
        state: 'failed',
        ...(s.failure.version ? { version: s.failure.version } : {}),
        checkedAt: new Date(s.failure.at).toISOString(),
        errorCode: typeof code === 'string' && code ? code : chat.Code.SdkUnavailable,
      };
    }
    if (s.session) {
      return {
        state: 'ready',
        ...(s.version ? { version: s.version } : {}),
        checkedAt: new Date(s.at).toISOString(),
      };
    }
    return { state: 'unknown' };
  }

  /** Drops what is kept of a removed machine. */
  forget(id: string): void {
    this.states.delete(id);
  }

  /** Makes sure machine m's chat host can load the SDK, unless it did on
   * the machine's current agent session within SDK_RECHECK_MS for the current
   * effective pin; callers wait for each other. Fails with sdk_unavailable
   * and what each source said; without retry, a failure on the same agent
   * session for the same pin within SDK_FAILURE_MS fails again without asking. */
  async ensure(m: Machine, signal: AbortSignal, o: EnsureOptions = {}): Promise<void> {
    signal.throwIfAborted();
    const s = this.state(m.id);
    return s.lock.run(async () => {
      const pin = this.pin;
      const key = pinIdentity(pin);
      const url = tarballURL(pin, this.registry);
      const sess = m.connected ? m.live() : null;
      if (sess && s.session === sess && s.pinKey === key && this.now - s.at < SDK_RECHECK_MS) return;
      const f = s.failure;
      if (!o.retry && f && sess && f.session === sess && f.pinKey === key && this.now - f.at < SDK_FAILURE_MS) throw f.error;
      try {
        await this.install(m, pin, url, signal, o.audit);
      } catch (e) {
        // A caller that left is no failure of the machine's; its bound is.
        if (!signal.aborted || isTimeout(signal.reason)) {
          s.failure = { session: sess, pinKey: key, version: pin.version, at: this.now, error: e };
        }
        throw e;
      }
      s.session = sess;
      s.pinKey = key;
      s.version = pin.version;
      s.at = this.now;
      s.failure = null;
    }, signal);
  }

  private async install(
    m: Machine,
    pin: NpmTarball,
    url: string,
    signal: AbortSignal,
    record?: (event: string, fields: AuditFields) => void,
  ): Promise<void> {
    const reasons: string[] = [];
    let source: SdkSource = this.o.offline ? 'none' : 'machine';
    const audit = (ok: boolean, error?: string) =>
      record?.(SDK_AUDIT_EVENT, {
        plugin: 'chat',
        machine: m.id,
        source,
        ok,
        ...(error === undefined ? {} : { error: auditText(redactURLs(error)) }),
      });
    const wirePin = {
      name: pin.name,
      version: pin.version,
      file: pin.file,
      integrity: pin.integrity,
      entry: pin.entry,
      entrySha256: pin.entrySha256,
      files: [...pin.files],
    };
    let res: { installed: boolean; fetched?: boolean; version?: string; error?: string };
    try {
      res = await this.o.transport.call(
        m,
        chatProtocol,
        'sdk',
        { ...(this.o.offline ? {} : { url }), pin: wirePin },
        { signal, timeoutMs: this.o.machineMs },
      );
    } catch (e) {
      // The machine's own download, when it was asked for one, ended so.
      if (!this.o.offline) audit(false, messageOf(e));
      signal.throwIfAborted();
      throw e;
    }
    if (res.installed) {
      const overridden = !samePin(pin, CLAUDE_SDK);
      if ((overridden && res.version !== pin.version) || (res.version !== undefined && res.version !== pin.version)) {
        const reason =
          res.version === undefined
            ? `the machine's node does not support dynamic SDK pins (wanted ${pin.name} ${pin.version})`
            : `the machine reported SDK version ${res.version}, expected ${pin.version}`;
        this.o.logger(`chat: ${m.label}: ${reason}`);
        audit(false, reason);
        throw sdkUnavailable(`${pin.name} ${pin.version} could not be verified on ${m.label}: ${reason}`);
      }
      if (res.fetched) audit(true);
      return;
    }
    reasons.push(
      this.o.offline
        ? 'the hub is offline: the machine did not download it'
        : `the machine could not download it: ${redactURLs(res.error ?? 'no reason')}`,
    );
    let tarball: HubTarball;
    try {
      tarball = await this.tarball(reasons, signal, pin);
    } catch (e) {
      if (e instanceof NoTarball && e.source !== 'none') source = e.source;
      if (signal.aborted) {
        audit(false, messageOf(signal.reason));
        signal.throwIfAborted();
      }
      reasons.push(redactURLs(messageOf(e)));
      const refusal = this.refusal(m, pin, url, reasons);
      audit(false, refusal.message);
      throw refusal;
    }
    source = tarball.source;
    try {
      await this.upload(m, tarball.bytes, wirePin, signal);
    } catch (e) {
      if (signal.aborted) {
        audit(false, messageOf(signal.reason));
        signal.throwIfAborted();
      }
      reasons.push(`the hub's upload failed: ${redactURLs(messageOf(e))}`);
      const refusal = this.refusal(m, pin, url, reasons);
      audit(false, refusal.message);
      throw refusal;
    }
    audit(true);
  }

  private refusal(m: Machine, pin: NpmTarball, url: string, reasons: string[]): Fail {
    const why = `${pin.name} ${pin.version} could not be installed on ${m.label}: ${reasons.join('; ')}`;
    this.o.logger(`chat: ${why}`);
    return sdkUnavailable(`${why}; let the machine or this hub reach ${shownURL(url)}, or put ${pin.file} into a --seed-dir of this hub`);
  }

  /** The tarball as the hub has it: from a seed directory, its cache or
   * its own download, checked against the pinned integrity. */
  tarball(reasons: string[] = [], signal?: AbortSignal, pin: NpmTarball = this.pin): Promise<HubTarball> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const key = pinIdentity(pin);
    const url = tarballURL(pin, this.registry);
    if (!this.load || this.load.key !== key) {
      // Shared per active pin: no one machine's signal ends it, its own bound does.
      const owner = new AbortController();
      const ms = this.o.loadMs ?? (this.o.downloadMs ?? DOWNLOAD_MS) + 60_000;
      const timer = setTimeout(
        () => owner.abort(new NoTarball(`the hub's own copy was not ready within ${Math.round(ms / 1000)} s`, 'none')),
        ms,
      );
      const bounded = waitForResult(this.resolve(reasons, pin, url, owner.signal), owner.signal).finally(() => clearTimeout(timer));
      this.load = { key, promise: bounded };
      bounded.catch(() => {
        if (this.load?.promise === bounded) this.load = null;
      });
    }
    return waitForResult(this.load.promise, signal);
  }

  private async resolve(reasons: string[], t: NpmTarball, url: string, signal: AbortSignal): Promise<HubTarball> {
    const check = (b: Buffer) => {
      const why = integrityRefusal(t, sha512(b));
      if (why) throw new Error(why);
      return b;
    };
    let tried: SdkSource = 'none';
    const extraSeeds = this.o.extraSeedDirs?.().filter((d) => Boolean(d && d.trim())) ?? [];
    for (const dir of [...(this.o.seedDirs ?? []), ...extraSeeds]) {
      signal.throwIfAborted();
      const p = join(dir, t.file);
      try {
        const b = await readRegular(p, MAX_SDK_TARBALL);
        signal.throwIfAborted();
        if (!b) continue;
        tried = 'seed';
        return { bytes: check(b), source: 'seed' };
      } catch (e) {
        signal.throwIfAborted();
        tried = 'seed';
        reasons.push(`the seed directory's ${t.file} was refused: ${messageOf(e)}`);
        this.o.logger(`chat: ${p} refused: ${messageOf(e)}`);
      }
    }
    signal.throwIfAborted();
    await pruneCache(this.o.cacheDir);
    signal.throwIfAborted();
    const cached = join(this.o.cacheDir, t.file);
    try {
      const b = await readRegular(cached, MAX_SDK_TARBALL);
      signal.throwIfAborted();
      if (b) {
        tried = 'cache';
        check(b);
        const now = new Date();
        await utimes(cached, now, now).catch(() => {});
        return { bytes: b, source: 'cache' };
      }
    } catch (e) {
      signal.throwIfAborted();
      tried = 'cache';
      this.o.logger(`chat: ${cached} refused: ${messageOf(e)}`);
      await rm(cached, { force: true });
    }
    if (this.o.offline) throw new NoTarball(`the hub is offline and has no ${t.file} in a --seed-dir or its cache`, tried);
    if (!pinnedSha512(t)) throw new NoTarball('Invalid SDK integrity', 'none');
    let b: Buffer;
    try {
      await downloadArtifactResumable({
        url,
        dest: cached,
        maxBytes: MAX_SDK_TARBALL,
        expectedSha512Sri: t.integrity,
        computeSha256: false,
        computeSha512Sri: true,
        fetch: this.o.fetch ?? createOutboundFetch({ policy: { kind: 'artifact', offline: this.o.offline } }),
        signal,
        timeoutMs: this.o.downloadMs ?? DOWNLOAD_MS,
        keepPartOnError: true,
        fileMode: 0o600,
        dirMode: 0o700,
      });
      signal.throwIfAborted();
      const loaded = await readRegular(cached, MAX_SDK_TARBALL);
      signal.throwIfAborted();
      if (!loaded) throw new Error('cached tarball disappeared');
      b = check(loaded);
    } catch (e) {
      signal.throwIfAborted();
      throw new NoTarball(`the hub could not download ${shownURL(url)}: ${redactURLs(messageOf(e))}`, 'download');
    }
    return { bytes: b, source: 'download' };
  }

  /** Sends the tarball to m's chat feature, which installs it. */
  private async upload(
    m: Machine,
    tarball: Buffer,
    pin: { name: string; version: string; file: string; integrity: string; entry: string; entrySha256: string; files: string[] },
    signal: AbortSignal,
  ): Promise<void> {
    const { conn } = await this.o.transport.open(m, chatProtocol, 'sdkUpload', { pin }, { signal });
    try {
      const cw = new ChunkWriter(conn.stream);
      await cw.write(tarball);
      await cw.finish();
      const timer = setTimeout(() => conn.stream.destroy(new Error('no answer in time')), this.o.uploadMs ?? DOWNLOAD_MS);
      let rep: { ok?: boolean; error?: string };
      try {
        rep = await readLine<{ ok?: boolean; error?: string }>(conn.reader);
      } finally {
        clearTimeout(timer);
      }
      if (!rep.ok) throw new Error(rep.error ?? 'the machine refused it');
    } finally {
      conn.reader.release();
      closeStream(conn.stream);
    }
  }
}
