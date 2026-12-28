import type { PluginNode } from '../../../packages/hub-contract/src/plugins.ts';
import { ChunkWriter, Op, readLine, type Reply } from '#shared/proto/agentproto/index.ts';
import { closeStream } from '#shared/proto/yamux.ts';
import { waitForResult } from '#shared/lib/wait.ts';
import { digest, type Distribution } from '#shared/plugins/archive.ts';
import { encodeCatalog, SYNC_TIMEOUT } from '#shared/plugins/machine.ts';
import { MACHINE_NATIVE_PLATFORMS, type NativePlatform } from '#shared/plugins/native.ts';
import type { Logger } from '#shared/lib/log.ts';
import { Fail } from '../fail.ts';
import type { Session } from './transport/session.ts';
import type { Machines } from './manager.ts';

type Target = { body: Buffer; code: ReadonlyMap<string, Distribution> };

/** A single writer per transport. In particular, a second ready event for
 * the same machine may describe a new session with an empty admission map. */
export class SessionPackages {
  #desired?: Target;
  #installed?: Target;
  #sync?: Promise<void>;
  #retry?: ReturnType<typeof setTimeout>;
  #backoff = 1000;
  #generation = 0;
  #refresh?: () => void;
  private readonly session: Session;
  constructor(session: Session) {
    this.session = session;
  }

  select(target: Target, log: Logger) {
    if (this.#desired === target || this.session.retired.aborted) return;
    if (!this.#desired)
      this.session.retired.addEventListener(
        'abort',
        () => {
          clearTimeout(this.#retry);
          this.#desired = this.#installed = undefined;
          this.#refresh = undefined;
        },
        { once: true },
      );
    this.#desired = target;
    this.#backoff = 1000;
    const refresh = () => {
      clearTimeout(this.#retry);
      this.#retry = undefined;
      if (!this.#desired || this.#installed === target) return;
      void this.#ensure().catch((err) => {
        if (this.#desired !== target) return;
        log('machine plugin sync: ' + String(err));
        this.#retry = setTimeout(refresh, this.#backoff);
        this.#retry.unref?.();
        this.#backoff = Math.min(60_000, this.#backoff * 2);
      });
    };
    this.#refresh = refresh;
    refresh();
  }

  /** A replacement host could not re-admit its cache. A receipt still
   * in flight from the previous generation no longer proves admission. */
  invalidate() {
    this.#generation++;
    this.#installed = undefined;
    this.#backoff = 1000;
    this.#refresh?.();
  }

  status(node: { id: string; label: string; pid?: number }): PluginNode {
    if (this.session.retired.aborted) return { id: node.id, label: node.label, status: 'offline' };
    const status = this.#retry ? 'retrying' : this.#installed && this.#desired === this.#installed ? 'synced' : 'syncing';
    return {
      ...node,
      status,
      installed: [...(this.#installed?.code.values() ?? [])].map(({ manifest, digest }) => ({
        id: manifest.id,
        version: manifest.version,
        digest,
      })),
    };
  }

  async ready(id: string, expected: string, signal?: AbortSignal) {
    if (this.#desired?.code.get(id)?.digest !== expected) throw new Fail('plugin_unavailable', 503);
    if (this.#installed?.code.get(id)?.digest === expected) return;
    try {
      await waitForResult(this.#ensure(), signal);
    } catch {
      signal?.throwIfAborted();
      throw new Fail('plugin_not_installed', 409);
    }
    if (this.#desired?.code.get(id)?.digest !== expected || this.#installed?.code.get(id)?.digest !== expected)
      throw new Fail('plugin_unavailable', 503);
  }

  async #ensure() {
    while (this.#desired && this.#installed !== this.#desired) {
      const target = this.#desired;
      const generation = this.#generation;
      this.#sync ??= this.#push(target)
        .then(
          () => {
            if (generation === this.#generation && !this.session.retired.aborted) {
              this.#installed = target;
              // A foreground request may repair a failed selection before
              // the scheduled retry. Publish that receipt immediately.
              if (this.#desired === target) {
                clearTimeout(this.#retry);
                this.#retry = undefined;
              }
            }
          },
          (error) => {
            if (generation === this.#generation && this.#desired === target) throw error;
          },
        )
        .finally(() => {
          this.#sync = undefined;
        });
      await this.#sync;
    }
  }

  async #push({ body, code }: Target) {
    const signal = AbortSignal.any([this.session.retired, AbortSignal.timeout(SYNC_TIMEOUT)]);
    const { conn, reply } = await this.session.open(
      { op: Op.PluginSync, params_length: body.length },
      { body, signal, timeoutMs: SYNC_TIMEOUT },
    );
    const abort = () => conn.stream.destroy();
    signal.addEventListener('abort', abort, { once: true });
    try {
      signal.throwIfAborted();
      const need = reply.plugin;
      const needNative = reply.plugin_native ?? [];
      if (!Array.isArray(need) || need.length > code.size || new Set(need).size !== need.length) throw Error('invalid machine inventory');
      if (!Array.isArray(needNative) || needNative.length > code.size) throw Error('invalid machine native inventory');
      const seenNative = new Set<string>();
      for (const item of needNative) {
        if (
          !item ||
          typeof item.id !== 'string' ||
          typeof item.platform !== 'string' ||
          !(MACHINE_NATIVE_PLATFORMS as readonly string[]).includes(item.platform)
        ) {
          throw Error('invalid machine native inventory');
        }
        if (seenNative.has(item.id)) throw Error('invalid machine native inventory');
        seenNative.add(item.id);
      }
      if (!need.length && !needNative.length) return;
      for (const id of need) {
        const bytes = code.get(id)?.modules.machine;
        if (!bytes) throw Error('unknown machine module');
        const writer = new ChunkWriter(conn.stream);
        await writer.write(bytes);
        await writer.finish();
      }
      for (const { id, platform } of needNative) {
        const nativeMap = code.get(id)?.native;
        const bytes = nativeMap && Object.hasOwn(nativeMap, platform) ? nativeMap[platform as NativePlatform] : undefined;
        if (!(bytes instanceof Uint8Array)) throw Error('unknown machine native addon');
        const writer = new ChunkWriter(conn.stream);
        await writer.write(bytes);
        await writer.finish();
      }
      const done = await readLine<Reply>(conn.reader);
      if (!done.ok) throw Error(done.error ?? 'machine plugin sync failed');
    } finally {
      signal.removeEventListener('abort', abort);
      conn.reader.release();
      closeStream(conn.stream);
    }
  }
}

/** Only the effective Hub catalog selects bytes. A pending reload keeps
 * serving its old release, even for a machine that connects in the meantime. */
export function followMachinePackages(machines: Machines, hubId: string, log: Logger) {
  const owner = digest(Buffer.from(hubId));
  let current: Target | undefined;
  const connect = (id: string) => {
    const machine = machines.get(id);
    if (current && machine?.ready && machine.connected)
      machine.live().packages.select(current, (message) => log('machine ' + id + ': ' + message));
  };
  const close = machines.subscribe({
    state: (s) => {
      if (s.status === 'ready') connect(s.id);
    },
  });
  return {
    close,
    update(entries: readonly Distribution[]) {
      if (current && current.code.size === entries.length && entries.every((p) => current!.code.get(p.manifest.id)?.digest === p.digest))
        return;
      const body = encodeCatalog(owner, entries);
      current = { body, code: new Map(entries.map((p) => [p.manifest.id, p])) };
      for (const machine of machines.list()) connect(machine.id);
    },
  };
}
