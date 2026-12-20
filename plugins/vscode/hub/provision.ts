// Preparing code-server on a machine: installing it as the machine's
// setting says (codeServer.install: the hub uploads the release, the
// machine downloads it, or the machine's own code-server), the bridge
// extension and the default extensions, then starting it; stopping and
// releasing it. Each is the agent's op code-server; code-server listens on
// a unix socket of the agent's (cs.sock), which the proxy reaches through
// the agent (proxy.ts). Preparing reports its phase, which the loading page
// and the UI show.
import { SerialQueue } from '../../../backend/plugin-api/async.ts';
import { stat } from 'node:fs/promises';
import { BRIDGE_EXT, SLUG } from '../../../backend/plugin-api/brand.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import { ChunkWriter, Op, readLine, type Header, type Reply } from '../../../backend/plugin-api/agentproto.ts';
import type { Machine } from '../../../backend/plugin-api/machines.ts';
import { AgentError, closeStream, type Session } from '../../../backend/plugin-api/machines.ts';
import {
  extensionFile,
  platformAsset,
  readRegular,
  sha256File,
  tarballFile,
  type Artifacts,
  type CodeServerPinResolution,
} from './artifacts.ts';
import { Install } from './settings.ts';
import type { Timing } from './timing.ts';
import { vsixContentHash } from './vsix.ts';

/** The phases of preparing code-server; the UI translates them. */
export const Phase = {
  Idle: 'idle',
  Check: 'check',
  Download: 'download',
  MachineDownload: 'machine_download',
  Upload: 'upload',
  InstallBridge: 'install_bridge',
  InstallExt: 'install_ext',
  Start: 'start',
  Ready: 'ready',
  Error: 'error',
} as const;
export type Phase = (typeof Phase)[keyof typeof Phase];

/** What the UI is told of preparing code-server on a machine. */
export interface Status {
  phase: Phase;
  /** Qualifies the phase: a version, an extension's id. */
  detail?: string;
  error?: string;
  ready: boolean;
  /** Bytes of the current download or upload. */
  done?: number;
  total?: number;
}

interface MachineState {
  readonly lifetime: AbortController;
  status: Status;
  /** The node can receive start even when we never receive its reply.
   * The cleanup grant names only release, on precisely that connection. */
  remote?: { peer: Session; release: (deadline: AbortSignal) => Promise<void> };
  /** Header.bin of the requests: "" for the release in the agent's
   * directory, else the machine's own code-server in use. */
  bin: string;
  /** The managed release version that was prepared ("" when using an existing machine binary). */
  version: string;
  /** Serializes preparing, stopping and releasing. */
  readonly lock: SerialQueue;
}

export interface ProvisionOptions {
  artifacts: Artifacts;
  logger: Logger;
  timing: Timing;
  /** How a machine gets code-server, and the Header.bin that finds its own
   * (Install.Existing: its codeServer.path, "auto" when empty). */
  install: (machine: string) => { mode: Install; bin: string };
  /** The bridge extension; none when null. */
  bridgeVSIX?: () => Promise<Uint8Array | null>;
}

const session = (m: Machine): Session | null => (m.connected ? m.live() : null);

/** What went wrong, as the UI shows it: an agent's refusal is its text. */
const errorText = (e: unknown) => (e instanceof AgentError && e.reply?.error ? e.reply.error : e instanceof Error ? e.message : String(e));

/** code-server on each machine, as this hub prepared it. */
export class CodeServers {
  private readonly o: ProvisionOptions;
  // Never send an old release to a replacement machine or session.
  private unconfirmed = false;
  private readonly states = new Map<string, MachineState>();

  constructor(o: ProvisionOptions) {
    this.o = o;
  }

  private state(id: string): MachineState {
    let s = this.states.get(id);
    if (!s) {
      s = {
        status: { phase: Phase.Idle, ready: false },
        bin: '',
        version: '',
        lifetime: new AbortController(),
        lock: new SerialQueue(),
      };
      this.states.set(id, s);
    }
    return s;
  }

  /** Changes a machine's status, unless it was forgotten meanwhile. */
  private set(s: MachineState, fn: (st: Status) => Status | void): void {
    if (s.lifetime.signal.aborted) return;
    const next = fn(s.status);
    if (next) s.status = next;
  }

  private phase(s: MachineState, phase: Phase, detail: string): void {
    this.set(s, () => ({ phase, detail, ready: false }));
  }

  /** Runs fn after what runs for the machine already. */
  private async locked(id: string, caller: AbortSignal, fn: (s: MachineState, signal: AbortSignal) => Promise<void>): Promise<void> {
    const s = this.state(id);
    const signal = AbortSignal.any([caller, s.lifetime.signal]);
    return s.lock.run(async () => {
      await fn(s, signal);
      s.lifetime.signal.throwIfAborted();
    }, signal);
  }

  /** The preparation status of a machine; ready on its current session
   * only. */
  status(m: Machine): Status {
    const s = this.state(m.id);
    return { ...s.status, ready: this.ready(m) };
  }

  private readyFor(m: Machine, wantVersion: string): boolean {
    const s = this.states.get(m.id);
    if (!s || !s.status.ready || !s.remote || s.remote.peer !== session(m)) return false;
    return s.bin !== '' || s.version === wantVersion;
  }

  /** Whether code-server is usable on the machine's current agent
   * session (and matches the active pinned version when managed by the hub). */
  ready(m: Machine): boolean {
    return this.readyFor(m, this.o.artifacts.version);
  }

  /** Invalidates ready machines whose managed code-server version no longer
   * matches the active dependency pin. Keeps the release grant intact so idle
   * release still cleans up the old process and the next prepare stops it
   * explicitly before starting the new version. Returns invalidated ids. */
  invalidateOnVersionChange(): string[] {
    const want = this.o.artifacts.version;
    const invalidated: string[] = [];
    for (const [id, s] of this.states) {
      if (s.status.ready && s.bin === '' && s.version !== want) {
        this.invalidate(id);
        invalidated.push(id);
      }
    }
    return invalidated;
  }

  /** The machines whose code-server this hub considers running (including a
   * process invalidated by a version override, so idle cleanup still releases
   * it instead of orphaning it). */
  tracks(id: string): boolean {
    const state = this.states.get(id);
    return !!state?.remote;
  }

  running(): string[] {
    return [...this.states.keys()].filter((id) => this.tracks(id));
  }

  /** Marks code-server as needing a check (a proxied request failed). */
  invalidate(id: string): void {
    const s = this.states.get(id);
    if (s) this.set(s, (st) => (st.ready ? { phase: Phase.Idle, ready: false } : undefined));
  }

  /** Drops what is kept of a removed machine: one added again under the
   * same id is prepared afresh, and a preparation still running for it
   * changes nothing. */
  forget(id: string): void {
    const previous = this.states.get(id);
    this.states.delete(id);
    if (previous?.remote) this.unconfirmed = true;
    previous?.lifetime.abort();
  }

  /** Installs and starts code-server on m unless it is ready; callers
   * wait for each other, and a later one finds it ready. Fails with what
   * went wrong, which the status keeps. */
  ensure(m: Machine, signal: AbortSignal): Promise<void> {
    return this.locked(m.id, signal, async (s, signal) => {
      const pin = this.o.artifacts.snapshotPin();
      if (this.readyFor(m, pin.version)) return;
      const sess = session(m);
      const prevManagedVersion = s.remote && s.remote.peer === sess && s.bin === '' && s.version !== '' ? s.version : '';
      let targetBin = '';
      try {
        if (!sess) throw Error('machine not connected');
        const live = AbortSignal.any([signal, sess.retired]);
        targetBin = await this.prepare(m, s, pin, prevManagedVersion, live, sess);
        live.throwIfAborted();
      } catch (e) {
        this.set(s, (st) => ({ ...st, phase: Phase.Error, error: errorText(e), ready: false }));
        this.o.logger(`code-server on ${m.label}: ${errorText(e)}`);
        throw e;
      }
      s.bin = targetBin;
      s.version = targetBin ? '' : pin.version;
      const stillCurrent = targetBin !== '' || pin.version === this.o.artifacts.version;
      this.set(s, () => (stillCurrent ? { phase: Phase.Ready, ready: true } : { phase: Phase.Idle, ready: false }));
    });
  }

  /** Stops code-server on m to free its memory; the next ensure starts it
   * again. */
  stop(m: Machine, signal: AbortSignal): Promise<void> {
    return this.end(m, 'stop', signal);
  }

  /** Lets code-server on m go after this hub's idle timeout: the machine
   * stops it unless another hub it serves has a VS Code window
   * connected. */
  release(m: Machine, signal: AbortSignal): Promise<void> {
    return this.end(m, 'release', signal);
  }

  private end(m: Machine, action: 'stop' | 'release', signal: AbortSignal): Promise<void> {
    return this.locked(m.id, signal, async (s, signal) => {
      this.set(s, () => ({ phase: Phase.Idle, ready: false }));
      try {
        if (!m.connected) throw new Error('machine not connected');
        if (action === 'release') {
          if (!s.remote) return;
          await s.remote.release(signal);
        } else {
          const peer = m.live();
          await this.request(m, { op: Op.CodeServer, action }, signal, this.o.timing.stopMs);
          if (s.remote && s.remote.peer !== peer) this.unconfirmed = true;
        }
      } catch (error) {
        this.set(s, () => ({ phase: Phase.Error, ready: false, error: errorText(error) }));
        throw error;
      }
      s.remote = undefined;
      s.version = '';
    });
  }

  /** Invoked only after all preparations, proxy sessions and idle releases
   * have drained. The node serializes release with any unfinished start. */
  async releaseAll(deadline: AbortSignal): Promise<void> {
    const results = await Promise.allSettled(
      [...this.states.values()].map(async (s) => {
        if (!s.remote) return;
        await s.remote.release(deadline);
        s.remote = undefined;
      }),
    );
    const errors = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []));
    if (this.unconfirmed) errors.push(Error('code-server connection was lost'));
    if (errors.length) throw new AggregateError(errors, 'code-server release unconfirmed');
  }

  /** The header of a code-server request for m. */
  private header(m: Machine, h: Header): Header {
    return {
      ...h,
      op: Op.CodeServer,
      version: h.version ?? this.o.artifacts.version,
      bin: h.bin ?? this.states.get(m.id)?.bin ?? '',
    };
  }

  private async request(m: Machine, h: Header, signal: AbortSignal, timeoutMs = this.o.timing.requestMs): Promise<Reply> {
    signal.throwIfAborted();
    return m.request(this.header(m, h), { signal, timeoutMs });
  }

  /** Sends body as chunks on a request whose agent answers twice: once
   * before reading it, once after. The stream ends with signal. */
  private async upload(
    m: Machine,
    h: Header,
    body: AsyncIterable<Uint8Array> | Uint8Array,
    signal: AbortSignal,
    progress?: (n: number) => void,
  ): Promise<Reply> {
    signal.throwIfAborted();
    const { conn } = await m.open(this.header(m, h), { signal, timeoutMs: this.o.timing.requestMs });
    const end = () => conn.stream.destroy();
    signal.addEventListener('abort', end, { once: true });
    try {
      const cw = new ChunkWriter(conn.stream);
      let done = 0;
      for await (const b of body instanceof Uint8Array ? [body] : body) {
        signal.throwIfAborted();
        await cw.write(b);
        done += b.length;
        progress?.(done);
      }
      await cw.finish();
      const timer = setTimeout(() => conn.stream.destroy(new Error('no answer in time')), this.o.timing.installMs);
      let rep: Reply;
      try {
        rep = await readLine<Reply>(conn.reader);
      } finally {
        clearTimeout(timer);
      }
      if (!rep.ok) throw new AgentError(rep.error ?? 'failed', rep);
      return rep;
    } catch (e) {
      signal.throwIfAborted();
      throw e;
    } finally {
      signal.removeEventListener('abort', end);
      conn.reader.release();
      closeStream(conn.stream);
    }
  }

  private async prepare(
    m: Machine,
    s: MachineState,
    pin: CodeServerPinResolution,
    prevManagedVersion: string,
    signal: AbortSignal,
    peer: Session,
  ): Promise<string> {
    const info = m.state().info;
    if (!m.connected || !info) throw new Error('machine not connected');
    const { version } = pin;
    const { mode, bin } = this.o.install(m.id);
    let targetBin = '';
    this.phase(s, Phase.Check, version);
    if (mode === Install.Existing) {
      const rep = await this.request(m, { op: Op.CodeServer, action: 'status', version, bin }, signal);
      if (rep.cs?.installed) targetBin = bin;
      else this.o.logger(`code-server on ${m.label}: ${rep.cs?.error ?? 'not found'}; installing a release instead`);
    }
    if (!targetBin) await this.installRelease(m, s, info.os, info.arch, mode === Install.Download, pin, signal);
    try {
      await this.installExtensions(m, s, pin, targetBin, signal);
    } catch (e) {
      // VS Code works without them.
      signal.throwIfAborted();
      this.o.logger(`code-server extensions on ${m.label}: ${errorText(e)}`);
    }
    if (!targetBin && prevManagedVersion !== '' && prevManagedVersion !== version) {
      // Explicitly stop the previous managed version before starting the new
      // one so even older nodes (whose start() returns early on alive+serves)
      // restart onto the new version.
      this.o.logger(`code-server on ${m.label}: switching managed version ${prevManagedVersion} -> ${version}; stopping previous process`);
      await this.request(m, { op: Op.CodeServer, action: 'stop', version, bin: '' }, signal, this.o.timing.stopMs);
      s.remote = undefined;
      s.version = '';
    }
    signal.throwIfAborted();
    if (session(m) !== peer) throw Error('code-server connection was lost');
    this.phase(s, Phase.Start, version);
    if (s.remote && s.remote.peer !== peer) this.unconfirmed = true;
    const timeoutMs = this.o.timing.stopMs;
    s.remote = {
      peer,
      release: async (deadline) => {
        const signal = AbortSignal.any([deadline, peer.retired]);
        signal.throwIfAborted();
        await peer.request({ op: Op.CodeServer, action: 'release', version, bin: targetBin }, { signal, timeoutMs });
      },
    };
    await this.request(m, { op: Op.CodeServer, action: 'start', version, bin: targetBin }, signal, this.o.timing.startMs);
    return targetBin;
  }

  /** Makes sure the release is in the agent's directory: the machine
   * downloads it when allowed, else the hub uploads it. */
  private async installRelease(
    m: Machine,
    s: MachineState,
    os: string,
    arch: string,
    machineDownload: boolean,
    pin: CodeServerPinResolution,
    signal: AbortSignal,
  ): Promise<void> {
    const { version } = pin;
    const rep = await this.request(m, { op: Op.CodeServer, action: 'status', version, bin: '' }, signal);
    if (rep.cs?.installed) return;
    const asset = platformAsset(os, arch);
    const { artifacts } = this.o;
    if (machineDownload && !artifacts.offline) {
      try {
        await this.machineDownload(m, s, asset, pin, signal);
        return;
      } catch (e) {
        signal.throwIfAborted();
        this.o.logger(`code-server download on ${m.label} failed, uploading from the hub instead: ${errorText(e)}`);
      }
    }
    this.phase(s, Phase.Download, version);
    let path: string;
    try {
      path = await artifacts.tarball(asset, {
        signal,
        pin,
        progress: (done, total) => this.set(s, (st) => ({ ...st, done, ...(total > 0 ? { total } : {}) })),
      });
    } catch (e) {
      signal.throwIfAborted();
      throw new Error(`code-server ${asset}: ${errorText(e)}`);
    }
    const { size } = await stat(path);
    // The machine checks the tarball against it before unpacking it: the
    // digest it was verified against, or (a file used unverified) its own.
    const digest = (await artifacts.knownDigest(tarballFile(version, asset), pin)) || (await sha256File(path));
    this.set(s, () => ({ phase: Phase.Upload, detail: version, ready: false, total: size }));
    try {
      await this.upload(m, { op: Op.CodeServer, action: 'install', version, bin: '', digest }, await readRegular(path), signal, (done) =>
        this.set(s, (st) => ({ ...st, done })),
      );
    } catch (e) {
      signal.throwIfAborted();
      throw new Error(`install code-server: ${errorText(e)}`);
    }
  }

  /** Has the machine fetch the release itself, verified against the digest
   * the hub knows; an unknown digest is recorded on first use, as for the
   * hub's own downloads. */
  private async machineDownload(
    m: Machine,
    s: MachineState,
    asset: string,
    pin: CodeServerPinResolution,
    signal: AbortSignal,
  ): Promise<void> {
    const { artifacts } = this.o;
    const { version } = pin;
    const file = tarballFile(version, asset);
    const want = await artifacts.knownDigest(file, pin);
    this.phase(s, Phase.MachineDownload, version);
    // The agent answers once the release is installed, and stops the
    // download when the stream ends.
    const rep = await this.request(
      m,
      { op: Op.CodeServer, action: 'download', version, bin: '', url: artifacts.tarballURL(asset, pin), digest: want },
      signal,
      this.o.timing.machineDownloadMs,
    );
    if (!want && rep.cs?.digest) {
      this.o.logger(
        `warning: no pinned checksum for ${file}; recorded sha256 ${rep.cs.digest} downloaded by ${m.label} (trust on first use)`,
      );
      await artifacts.recordDigest(file, rep.cs.digest);
    }
  }

  /** Whether the marker file name exists in the machine's extensions
   * directory; set creates it. */
  private async marker(m: Machine, name: string, set: boolean, version: string, bin: string, signal: AbortSignal): Promise<boolean> {
    try {
      const rep = await this.request(
        m,
        { op: Op.CodeServer, action: 'marker', version, bin, path: name, ...(set ? { args: ['set'] } : {}) },
        signal,
      );
      return rep.ok;
    } catch {
      return false;
    }
  }

  /** The bridge extension and the default extensions, each installed once
   * per build (a marker remembers it). */
  private async installExtensions(
    m: Machine,
    s: MachineState,
    pin: CodeServerPinResolution,
    bin: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { version } = pin;
    const vsix = await this.o.bridgeVSIX?.();
    if (vsix && vsix.length > 0) {
      const name = `.${BRIDGE_EXT}-${await vsixContentHash(vsix)}`;
      if (!(await this.marker(m, name, false, version, bin, signal))) {
        this.phase(s, Phase.InstallBridge, BRIDGE_EXT);
        try {
          await this.upload(m, { op: Op.CodeServer, action: 'install-ext', version, bin, path: `${BRIDGE_EXT}.vsix` }, vsix, signal);
        } catch (e) {
          throw new Error(`bridge extension: ${errorText(e)}`);
        }
        await this.marker(m, name, true, version, bin, signal);
      }
    }
    const errors: string[] = [];
    for (const ext of this.o.artifacts.extensions) {
      const name = `.${SLUG}-ext-${ext.id}-${ext.version}`;
      if (await this.marker(m, name, false, version, bin, signal)) continue;
      this.phase(s, Phase.InstallExt, ext.id);
      try {
        const path = await this.o.artifacts.extension(ext, { signal, pin });
        await this.upload(
          m,
          { op: Op.CodeServer, action: 'install-ext', version, bin, path: extensionFile(ext) },
          await readRegular(path),
          signal,
        );
      } catch (e) {
        signal.throwIfAborted();
        errors.push(`${ext.id}: ${errorText(e)}`);
        continue;
      }
      await this.marker(m, name, true, version, bin, signal);
    }
    if (errors.length > 0) throw new Error(errors.join('\n'));
  }
}
