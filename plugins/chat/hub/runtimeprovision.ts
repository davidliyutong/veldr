// The hub's part in getting the managed `js-runtime` to a machine whose
// chat host started as the built-in one for want of a runtime (the open
// action's needsRuntime). It runs in the background and no request waits for
// it: the machine's next host is the one that uses it. The machine downloads
// the pinned archive itself; when it cannot, or the hub is offline, the hub
// takes it from the seed directories, the deps artifacts, its cache or its
// own download, and uploads it.
import { createHash } from 'node:crypto';
import { rm, utimes } from 'node:fs/promises';
import { join } from 'node:path';
import {
  JS_RUNTIME,
  JS_RUNTIME_BIN_NAME,
  MAX_JS_RUNTIME_ARCHIVE,
  jsRuntimePlatformFromMachine,
  jsRuntimeUrlOf,
  type JsRuntimeArtifact,
  type JsRuntimePlatform,
  type JsRuntimeRelease,
} from '../../../backend/plugin-api/artifacts.ts';
import { ChunkWriter, readLine } from '../../../backend/plugin-api/agentproto.ts';
import { waitForResult } from '../../../backend/plugin-api/async.ts';
import { downloadArtifactResumable, pruneCache } from '../../../backend/plugin-api/downloads.ts';
import { readRegular } from '../../../backend/plugin-api/filesystem.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import type { Machine } from '../../../backend/plugin-api/machines.ts';
import { createOutboundFetch, redactURLs, shownURL, type FetchLike } from '../../../backend/plugin-api/network.ts';
import type { Context } from '../../../backend/plugin-api/plugin.ts';
import { closeStream } from '../../../backend/plugin-api/streams.ts';
import { chatProtocol } from '../protocol.ts';

export interface RuntimeProvisionOptions {
  readonly transport: Pick<Context, 'call' | 'open'>;
  /** Ends with the hub's plugin, and every job with it. */
  readonly signal: AbortSignal;
  /** Operator seed directories (`--seed-dir`), searched first. */
  readonly seedDirs?: readonly string[];
  /** Dynamic deps ArtifactStore directories (`deps.artifactDirs('js-runtime')`). */
  readonly extraSeedDirs?: () => readonly string[];
  /** Hub cache directory for downloaded js-runtime archives. */
  readonly cacheDir: string;
  /** Disable all outbound downloads (`--offline`). */
  readonly offline?: boolean;
  readonly logger: Logger;
  /** Static release pin override (tests). */
  readonly release?: JsRuntimeRelease;
  /** Dynamic pin resolver (`() => deps.resolve('js-runtime').pin`). */
  readonly resolveRelease?: () => JsRuntimeRelease;
  readonly downloadMs?: number;
  readonly machineMs?: number;
  readonly uploadMs?: number;
  readonly now?: () => number;
  readonly fetch?: FetchLike;
}

/** How long a machine is left alone after a failure, twice as long after
 * each further one. */
export const RUNTIME_RETRY_MS = 5 * 60_000;
export const RUNTIME_RETRY_MAX_MS = 6 * 60 * 60_000;
const DOWNLOAD_MS = 10 * 60_000;
/** Bounds a job: the machine's download, the hub's, and its upload. */
const JOB_MS = 45 * 60_000;

/** What is kept of a machine; nothing of one that got its runtime. */
type Job =
  | { readonly state: 'running'; readonly stop: AbortController; readonly done: Promise<boolean> }
  | { readonly state: 'failed'; readonly key: string; readonly until: number; readonly waitMs: number };

interface HubArchive {
  readonly bytes: Buffer;
  readonly source: 'seed' | 'cache' | 'download';
}

const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function archiveKey(version: string, platform: JsRuntimePlatform, art: JsRuntimeArtifact): string {
  return JSON.stringify([version, platform, art.name, art.sha256]);
}

export class RuntimeProvision {
  private readonly o: RuntimeProvisionOptions;
  private readonly staticRelease: JsRuntimeRelease;
  private readonly jobs = new Map<string, Job>();
  private readonly loads = new Map<string, Promise<HubArchive>>();

  constructor(o: RuntimeProvisionOptions) {
    this.o = o;
    this.staticRelease = o.release ?? JS_RUNTIME;
  }

  get release(): JsRuntimeRelease {
    return this.o.resolveRelease ? this.o.resolveRelease() : this.staticRelease;
  }

  private get now(): number {
    return (this.o.now ?? Date.now)();
  }

  /** Drops what is kept of a removed machine and ends its job. */
  forget(id: string): void {
    const job = this.jobs.get(id);
    this.jobs.delete(id);
    if (job?.state === 'running') job.stop.abort(new Error('the machine was removed'));
  }

  /** Gets the pinned runtime to machine m unless a job for it runs or one
   * failed lately for the same archive. Settles with the job, true when m
   * has a runtime; never rejects. */
  prepare(m: Machine): Promise<boolean> {
    if (this.o.signal.aborted) return Promise.resolve(false);
    const st = m.state();
    const plat = jsRuntimePlatformFromMachine(st.info) ?? jsRuntimePlatformFromMachine(st.platform);
    if (!plat) return Promise.resolve(false);
    const rel = this.release;
    const key = JSON.stringify([rel.version, plat, rel.artifacts]);
    const last = this.jobs.get(m.id);
    if (last?.state === 'running') return last.done;
    const again = last?.state === 'failed' && last.key === key ? last : undefined;
    if (again && this.now < again.until) return Promise.resolve(false);

    const stop = new AbortController();
    const signal = AbortSignal.any([this.o.signal, stop.signal, AbortSignal.timeout(JOB_MS)]);
    const run = async (): Promise<boolean> => {
      let next: Job | undefined;
      try {
        await this.provision(m, rel, plat, signal);
        return true;
      } catch (e) {
        const waitMs = again ? Math.min(2 * again.waitMs, RUNTIME_RETRY_MAX_MS) : RUNTIME_RETRY_MS;
        next = { state: 'failed', key, until: this.now + waitMs, waitMs };
        if (!this.o.signal.aborted && !stop.signal.aborted)
          this.o.logger(`chat: ${m.label}: no js-runtime, its chat host stays the built-in one: ${redactURLs(messageOf(e))}`);
        return false;
      } finally {
        if (this.jobs.get(m.id) === job) {
          if (next) this.jobs.set(m.id, next);
          else this.jobs.delete(m.id);
        }
      }
    };
    const job: Job = { state: 'running', stop, done: Promise.resolve().then(run) };
    this.jobs.set(m.id, job);
    return job.done;
  }

  private async provision(m: Machine, rel: JsRuntimeRelease, platform: JsRuntimePlatform, signal: AbortSignal): Promise<void> {
    const art = rel.artifacts[platform];
    const makeWirePin = (p: JsRuntimePlatform, a: JsRuntimeArtifact) => ({
      version: rel.version,
      platform: p,
      file: a.name,
      sha256: a.sha256,
      ...(a.sizeBytes !== undefined ? { sizeBytes: a.sizeBytes } : {}),
      entry: JS_RUNTIME_BIN_NAME,
    });
    const wirePin = art ? makeWirePin(platform, art) : undefined;
    const url = art && !this.o.offline ? jsRuntimeUrlOf(art, rel) : undefined;
    const res = await this.o.transport.call(
      m,
      chatProtocol,
      'runtime',
      { ...(url ? { url } : {}), ...(wirePin ? { pin: wirePin } : {}) },
      { signal, timeoutMs: this.o.machineMs },
    );
    if (res.ready) return;
    const targetPlat = jsRuntimePlatformFromMachine(res.platform) ?? platform;
    const targetArt = rel.artifacts[targetPlat];
    if (!targetArt) throw new Error(`js-runtime ${rel.version} has no archive for ${targetPlat}`);
    const targetPin = makeWirePin(targetPlat, targetArt);
    if (targetPlat !== platform) {
      const targetUrl = !this.o.offline ? jsRuntimeUrlOf(targetArt, rel) : undefined;
      const retry = await this.o.transport.call(
        m,
        chatProtocol,
        'runtime',
        { ...(targetUrl ? { url: targetUrl } : {}), pin: targetPin },
        { signal, timeoutMs: this.o.machineMs },
      );
      if (retry.ready) return;
    }

    const archive = await this.archive(rel, targetPlat, targetArt, signal);
    await this.upload(m, archive.bytes, targetPin, signal);
  }

  /** Resolves and verifies the archive on the Hub (seed dir -> ArtifactStore -> cache -> online download). */
  archive(rel: JsRuntimeRelease, platform: JsRuntimePlatform, art: JsRuntimeArtifact, signal?: AbortSignal): Promise<HubArchive> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const key = archiveKey(rel.version, platform, art);
    let pending = this.loads.get(key);
    if (!pending) {
      const owner = new AbortController();
      const ms = (this.o.downloadMs ?? DOWNLOAD_MS) + 60_000;
      const timer = setTimeout(() => owner.abort(new Error(`js-runtime archive timed out after ${Math.round(ms / 1000)} s`)), ms);
      pending = waitForResult(this.resolveArchive(rel, art, owner.signal), owner.signal).finally(() => {
        clearTimeout(timer);
        if (this.loads.get(key) === pending) this.loads.delete(key);
      });
      this.loads.set(key, pending);
    }
    return waitForResult(pending, signal);
  }

  private async resolveArchive(rel: JsRuntimeRelease, art: JsRuntimeArtifact, signal: AbortSignal): Promise<HubArchive> {
    const verify = (b: Buffer): Buffer => {
      const got = sha256Hex(b);
      if (got !== art.sha256) throw new Error(`${art.name}: sha256 ${got} does not match pinned ${art.sha256}`);
      return b;
    };

    const extraSeeds = this.o.extraSeedDirs?.().filter((d) => Boolean(d && d.trim())) ?? [];
    for (const dir of [...(this.o.seedDirs ?? []), ...extraSeeds]) {
      signal.throwIfAborted();
      const p = join(dir, art.name);
      try {
        const b = await readRegular(p, MAX_JS_RUNTIME_ARCHIVE);
        signal.throwIfAborted();
        if (!b) continue;
        return { bytes: verify(b), source: 'seed' };
      } catch (e) {
        signal.throwIfAborted();
        this.o.logger(`chat: seed ${p} refused: ${messageOf(e)}`);
      }
    }

    signal.throwIfAborted();
    await pruneCache(this.o.cacheDir);
    signal.throwIfAborted();
    const cached = join(this.o.cacheDir, art.name);
    try {
      const b = await readRegular(cached, MAX_JS_RUNTIME_ARCHIVE);
      signal.throwIfAborted();
      if (b) {
        verify(b);
        const now = new Date();
        await utimes(cached, now, now).catch(() => {});
        return { bytes: b, source: 'cache' };
      }
    } catch (e) {
      signal.throwIfAborted();
      this.o.logger(`chat: cached ${cached} refused: ${messageOf(e)}`);
      await rm(cached, { force: true });
    }

    if (this.o.offline) {
      throw new Error(`hub is offline and has no ${art.name} in --seed-dir or cache`);
    }

    const url = jsRuntimeUrlOf(art, rel);
    await downloadArtifactResumable({
      url,
      dest: cached,
      maxBytes: MAX_JS_RUNTIME_ARCHIVE,
      expectedSha256: art.sha256,
      computeSha256: true,
      fetch: this.o.fetch ?? createOutboundFetch({ policy: { kind: 'artifact', offline: this.o.offline } }),
      signal,
      timeoutMs: this.o.downloadMs ?? DOWNLOAD_MS,
      keepPartOnError: true,
      fileMode: 0o600,
      dirMode: 0o700,
    });
    signal.throwIfAborted();
    const loaded = await readRegular(cached, MAX_JS_RUNTIME_ARCHIVE);
    if (!loaded) throw new Error(`cached ${shownURL(url)} disappeared`);
    return { bytes: verify(loaded), source: 'download' };
  }

  private async upload(
    m: Machine,
    archive: Buffer,
    pin: { version: string; platform: JsRuntimePlatform; file: string; sha256: string; sizeBytes?: number; entry: string },
    signal: AbortSignal,
  ): Promise<void> {
    const { conn } = await this.o.transport.open(m, chatProtocol, 'runtimeUpload', { pin }, { signal });
    try {
      const cw = new ChunkWriter(conn.stream);
      await cw.write(archive);
      await cw.finish();
      const timer = setTimeout(() => conn.stream.destroy(new Error('no answer in time')), this.o.uploadMs ?? DOWNLOAD_MS);
      let rep: { ok?: boolean; error?: string };
      try {
        rep = await readLine<{ ok?: boolean; error?: string }>(conn.reader);
      } finally {
        clearTimeout(timer);
      }
      if (!rep.ok) throw new Error(rep.error ?? 'the machine refused the js-runtime upload');
    } finally {
      conn.reader.release();
      closeStream(conn.stream);
    }
  }
}
