// One stream per machine and plugin. Only the plugin decodes node events
// and constructs client messages.
import { readLine } from '#shared/proto/agentproto/index.ts';
import { writeLine } from '#shared/lib/streamio.ts';
import { HubFileAction, isLocalHubPathDenied } from './access/hubstate.ts';
import { Fail } from './fail.ts';
import type { FeatureContext } from './feature.ts';
import type { Machine } from './machines/machine.ts';
import { closeStream, type AgentStream } from './machines/transport/session.ts';
import type { Page } from './pages.ts';

export interface Watcher<M> {
  send(machine: string, message: M): void;
}

export class WatchUnsupported extends Error {}

export interface WatchOptions {
  ready(id: string): boolean;
  protectedPath?(id: string, path: string): boolean;
  open(id: string, signal: AbortSignal): Promise<AgentStream>;
  maxPerPage?: number;
  maxPerMachine?: number;
  retryMs?: number;
  maxRetryMs?: number;
}

type Observation<M> = { kind: 'refused'; message: M } | { kind: 'watching'; degraded?: boolean; change?: M };

interface Protocol<M> {
  maxPerPage: number;
  maxPerMachine: number;
  maxPath: number;
  status(path: string, state: 'watching' | 'denied' | 'offline' | 'limit' | 'unsupported', degraded?: boolean): M;
  // Malformed frames end the stream. A known but irrelevant event is ignored.
  decode(raw: unknown): ({ path: string } & Observation<M>) | 'ignore' | undefined;
}

interface PathState<M> {
  pages: Set<Watcher<M>>;
  observation?: Observation<M>;
  // A poll can advance a directory revision while a stream is down.
  last?: M;
}

type Connection =
  | { kind: 'idle' | 'unsupported' }
  | { kind: 'retry'; timer: ReturnType<typeof setTimeout> }
  | { kind: 'opening'; owner: AbortController }
  | { kind: 'connected'; owner: AbortController; conn: AgentStream };

interface Subscription<M> {
  id: string;
  connection: Connection;
  paths: Map<string, PathState<M>>;
  pages: Map<Watcher<M>, Set<string>>;
}

function disconnect(connection: Connection) {
  switch (connection.kind) {
    case 'retry':
      clearTimeout(connection.timer);
      break;
    case 'opening':
    case 'connected':
      connection.owner.abort();
      break;
  }
}

export class PathWatches<M> {
  private readonly machines = new Map<string, Subscription<M>>();
  private readonly options: WatchOptions & Required<Pick<WatchOptions, 'maxPerPage' | 'maxPerMachine' | 'retryMs' | 'maxRetryMs'>>;
  private readonly protocol: Protocol<M>;

  constructor(options: WatchOptions, protocol: Protocol<M>) {
    this.protocol = protocol;
    this.options = {
      maxPerPage: protocol.maxPerPage,
      maxPerMachine: protocol.maxPerMachine,
      retryMs: 1000,
      maxRetryMs: 30_000,
      ...options,
    };
  }

  followed(id: string) {
    return [...(this.machines.get(id)?.paths.keys() ?? [])];
  }

  set(page: Watcher<M>, id: string, keys: readonly unknown[]) {
    const { status, maxPath } = this.protocol;
    const want = new Set<string>();
    const replies: M[] = [];
    for (const key of keys) {
      if (typeof key !== 'string' || !key.length || key.length > maxPath || want.has(key)) continue;
      if (want.size >= this.options.maxPerPage) replies.push(status(key, 'limit'));
      else if (this.options.protectedPath?.(id, key)) replies.push(status(key, 'denied'));
      else want.add(key);
    }

    let s = this.machines.get(id);
    if (!s && want.size) {
      s = { id, connection: { kind: 'idle' }, paths: new Map(), pages: new Map() };
      this.machines.set(id, s);
    }
    if (s) {
      const previous = s.pages.get(page);
      for (const path of previous ?? []) if (!want.has(path)) this.unsubscribe(s, page, path);
      for (const path of want) {
        if (previous?.has(path)) continue;
        let entry = s.paths.get(path);
        if (!entry) {
          if (s.paths.size >= this.options.maxPerMachine) {
            want.delete(path);
            replies.push(status(path, 'limit'));
            continue;
          }
          entry = { pages: new Set() };
          s.paths.set(path, entry);
          this.write(s, { add: [path] });
        }
        entry.pages.add(page);
        const known = entry.observation;
        if (s.connection.kind === 'unsupported') replies.push(status(path, 'unsupported'));
        else if (known?.kind === 'refused') replies.push(known.message);
        else if (known?.kind === 'watching') {
          replies.push(status(path, 'watching', known.degraded));
          if (entry.last !== undefined) replies.push(entry.last);
        }
      }
      if (want.size) s.pages.set(page, want);
      else s.pages.delete(page);
      if (!s.paths.size) this.forget(id);
      else if (s.connection.kind === 'idle') void this.connect(s);
    }
    for (const msg of replies) page.send(id, msg);
  }

  drop(page: Watcher<M>) {
    for (const s of this.machines.values()) this.release(s, page);
  }

  private release(s: Subscription<M>, page: Watcher<M>) {
    const paths = s.pages.get(page);
    if (!paths) return;
    s.pages.delete(page);
    for (const path of paths) this.unsubscribe(s, page, path);
    if (!s.paths.size) this.forget(s.id);
  }

  private unsubscribe(s: Subscription<M>, page: Watcher<M>, path: string) {
    const entry = s.paths.get(path);
    if (!entry?.pages.delete(page) || entry.pages.size) return;
    s.paths.delete(path);
    this.write(s, { remove: [path] });
  }

  forget(id: string) {
    const s = this.machines.get(id);
    if (!s) return;
    this.machines.delete(id);
    s.paths.clear();
    s.pages.clear();
    disconnect(s.connection);
  }

  close() {
    for (const id of this.machines.keys()) this.forget(id);
  }

  machineChanged(id: string) {
    const s = this.machines.get(id);
    if (!s || s.connection.kind === 'connected' || s.connection.kind === 'opening') return;
    disconnect(s.connection);
    void this.connect(s);
  }

  protected unwatched(id: string, path: string) {
    const s = this.machines.get(id);
    const entry = s?.paths.get(path);
    if (!s || !entry || entry.observation?.kind === 'watching') return;
    return {
      get last() {
        return entry.last;
      },
      publish: (msg: M) => {
        if (s.paths.get(path) !== entry || entry.observation?.kind === 'watching') return;
        entry.last = msg;
        this.tell(s, entry, msg);
      },
    };
  }

  private tell(s: Subscription<M>, entry: PathState<M>, msg: M) {
    for (const page of entry.pages) page.send(s.id, msg);
  }

  private reset(s: Subscription<M>, state: 'unsupported' | 'offline') {
    for (const [path, entry] of s.paths) {
      entry.observation = undefined;
      this.tell(s, entry, this.protocol.status(path, state));
    }
  }

  private write(s: Subscription<M>, cmd: { add: string[] } | { remove: string[] }) {
    if (s.connection.kind !== 'connected') return;
    const { stream } = s.connection.conn;
    void writeLine(stream, cmd).catch(() => stream.destroy());
  }

  private async connect(s: Subscription<M>, retry = this.options.retryMs) {
    const { id } = s;
    if (!this.options.ready(id)) {
      s.connection = { kind: 'idle' };
      return;
    }
    const owner = new AbortController();
    s.connection = { kind: 'opening', owner };
    let conn: AgentStream | undefined;
    const stop = () => conn?.stream.destroy();
    try {
      conn = await this.options.open(id, owner.signal);
      if (owner.signal.aborted) return;
      s.connection = { kind: 'connected', owner, conn };
      owner.signal.addEventListener('abort', stop, { once: true });
      const opened = Date.now();
      this.write(s, { add: [...s.paths.keys()] });
      try {
        while (!owner.signal.aborted) {
          const frame = await readLine<unknown>(conn.reader);
          if (owner.signal.aborted) break;
          const event = this.protocol.decode(frame);
          if (!event) break;
          if (event !== 'ignore') this.observe(s, event);
        }
      } finally {
        if (Date.now() - opened >= 10_000) retry = this.options.retryMs;
      }
    } catch (error) {
      if (owner.signal.aborted) return;
      if (!conn && error instanceof WatchUnsupported) {
        s.connection = { kind: 'unsupported' };
        this.reset(s, 'unsupported');
        return;
      }
    } finally {
      if (conn) {
        owner.signal.removeEventListener('abort', stop);
        conn.reader.release();
        closeStream(conn.stream);
      }
    }
    if (owner.signal.aborted) return;
    const timer = setTimeout(() => void this.connect(s, Math.min(2 * retry, this.options.maxRetryMs)), retry);
    s.connection = { kind: 'retry', timer };
    if (conn) this.reset(s, 'offline');
  }

  private observe(s: Subscription<M>, event: Observation<M> & { path: string }) {
    const { path } = event;
    const entry = s.paths.get(path);
    if (!entry) return;
    const previous = entry.observation;
    entry.observation = event;
    if (event.kind === 'refused') {
      this.tell(s, entry, event.message);
      return;
    }
    if (previous?.kind !== 'watching' || !!previous.degraded !== !!event.degraded)
      this.tell(s, entry, this.protocol.status(path, 'watching', event.degraded));
    if (event.change !== undefined) {
      entry.last = event.change;
      this.tell(s, entry, event.change);
    }
  }
}

export function watchPaths<W extends Pick<PathWatches<unknown>, 'set' | 'drop' | 'forget' | 'machineChanged' | 'close'>>(
  ctx: FeatureContext,
  field: string,
  Watches: new (options: WatchOptions) => W,
  open: (machine: Machine, signal: AbortSignal) => Promise<{ conn: AgentStream }>,
): W {
  const watches = new Watches({
    ready: (id) => !!ctx.machines.get(id)?.ready,
    protectedPath(id, path) {
      const machine = ctx.machines.get(id);
      return !machine || isLocalHubPathDenied({ machine, action: HubFileAction.Read, paths: [path], settingsPath: ctx.settings.path });
    },
    async open(id, signal) {
      const m = ctx.machines.get(id);
      if (!m) throw new Error('unknown machine');
      try {
        return (await open(m, signal)).conn;
      } catch (e) {
        if (e instanceof Fail && e.code === 'bad_params' && e.message.includes('unknown action')) throw new WatchUnsupported(e.message);
        throw e;
      }
    },
  });
  const pages = new WeakMap<Page, Watcher<unknown>>();
  ctx.pages.on(ctx.id + '.watch', (page, msg) => {
    const paths = msg[field];
    if (typeof msg.m !== 'string' || !Array.isArray(paths) || !ctx.enabled()) return;
    let watcher = pages.get(page);
    if (!watcher) {
      watcher = {
        send: (m, data) => page.send({ t: 'plugin', plugin: ctx.id, m, data }),
      };
      pages.set(page, watcher);
    }
    watches.set(watcher, msg.m, paths);
  });
  ctx.pages.onOpen((page) => () => {
    const watcher = pages.get(page);
    if (watcher) watches.drop(watcher);
  });
  ctx.machines.subscribe({ state: (st) => watches.machineChanged(st.id) });
  ctx.onForget((m) => watches.forget(m));
  ctx.onEnabledChange((enabled) => {
    if (!enabled) watches.close();
  });
  ctx.service('watches', async (signal) => {
    if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done, { once: true }));
    watches.close();
  });
  return watches;
}
