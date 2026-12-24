// Hub-side provisioning for the managed `js-runtime` dependency used by
// standalone `chat-host.mjs` (Tier 2). Mirrors SdkProvision and reuses the
// unified ArtifactStore / downloadArtifactResumable / seedDirs / ChunkWriter
// lifecycle.
//
// Resolution flow before starting a machine's chat host:
//   1. Ask the machine's `chat.runtime` action (with `url` when online):
//      - If the machine already has Tier 1 (`node >= 22.13.0` or `bun >= 1.4.0`) or
//        an installed verified Tier 2 runtime, returns immediately.
//      - If online, the machine downloads & verifies the pinned archive itself.
//   2. If the machine could not download (or the Hub is `--offline`), the Hub
//      resolves the archive from `--seed-dir` -> `deps.artifactDirs('js-runtime')`
//      -> Hub cache -> Hub download (`downloadArtifactResumable`, online only),
//      verifies SHA-256, and uploads it via `chat.runtimeUpload`.
//   3. Transitional Tier 3 fallback: if no qualifying runtime can be obtained
//      (e.g. offline without seeded archive, or older node without `runtime`
//      action), logs and returns `false` so the machine cleanly falls back to
//      built-in `<slug> chat-host`.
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
import { SerialQueue, waitForResult } from '../../../backend/plugin-api/async.ts';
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

export const RUNTIME_RECHECK_MS = 60 * 60_000;
export const RUNTIME_FAILURE_MS = 5 * 60_000;
const DOWNLOAD_MS = 10 * 60_000;

interface MachineRuntimeState {
  session: object | null;
  pinKey: string;
  at: number;
  failedAt: number;
  failedSession: object | null;
  failedKey: string;
  readonly lock: SerialQueue;
}

interface HubArchive {
  readonly bytes: Buffer;
  readonly source: 'seed' | 'cache' | 'download';
}

const sha256Hex = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex');
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function archiveKey(version: string, platform: JsRuntimePlatform, art: JsRuntimeArtifact): string {
  return JSON.stringify([version, platform, art.name, art.sha256]);
}

/** Hub-side managed JS runtime provisioner (online machine download + offline
 * verified Hub-to-machine upload, with graceful Tier 3 fallback). */
export class RuntimeProvision {
  private readonly o: RuntimeProvisionOptions;
  private readonly staticRelease: JsRuntimeRelease;
  private readonly states = new Map<string, MachineRuntimeState>();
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

  private state(id: string): MachineRuntimeState {
    let s = this.states.get(id);
    if (!s) {
      s = { session: null, pinKey: '', at: 0, failedAt: 0, failedSession: null, failedKey: '', lock: new SerialQueue() };
      this.states.set(id, s);
    }
    return s;
  }

  forget(id: string): void {
    this.states.delete(id);
  }

  /** Attempts to ensure a qualifying Tier 1 or Tier 2 JS runtime is available
   * on machine `m`. Returns true when Tier 1/2 is ready, or false when falling
   * back to Tier 3 (built-in chat-host). Never throws on unavailability. */
  async ensure(m: Machine, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) return false;
    const st = m.state();
    const plat = jsRuntimePlatformFromMachine(st.info) ?? jsRuntimePlatformFromMachine(st.platform);
    if (!plat) return false;
    const s = this.state(m.id);
    return s.lock.run(async () => {
      const rel = this.release;
      const art = rel.artifacts[plat];
      const key = art ? archiveKey(rel.version, plat, art) : `none:${rel.version}:${plat}`;
      const sess = m.connected ? m.live() : null;
      if (sess && s.session === sess && s.pinKey === key && this.now - s.at < RUNTIME_RECHECK_MS) return true;
      if (sess && s.failedSession === sess && s.failedKey === key && this.now - s.failedAt < RUNTIME_FAILURE_MS) return false;
      try {
        const ok = await this.provision(m, rel, plat, art, signal);
        if (ok) {
          s.session = sess;
          s.pinKey = key;
          s.at = this.now;
          s.failedAt = 0;
          s.failedSession = null;
          return true;
        }
      } catch (e) {
        if (!signal.aborted) {
          this.o.logger(`chat: ${m.label}: js-runtime provisioning fell back to built-in chat-host: ${redactURLs(messageOf(e))}`);
        }
      }
      if (!signal.aborted) {
        s.failedSession = sess;
        s.failedKey = key;
        s.failedAt = this.now;
      }
      return false;
    }, signal);
  }

  private async provision(
    m: Machine,
    rel: JsRuntimeRelease,
    platform: JsRuntimePlatform,
    art: JsRuntimeArtifact | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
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
    if (res.ready) return true;
    const targetPlat = jsRuntimePlatformFromMachine(res.platform) ?? platform;
    const targetArt = rel.artifacts[targetPlat];
    if (!targetArt) return false;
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
      if (retry.ready) return true;
    }

    const archive = await this.archive(rel, targetPlat, targetArt, signal);
    await this.upload(m, archive.bytes, targetPin, signal);
    return true;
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
