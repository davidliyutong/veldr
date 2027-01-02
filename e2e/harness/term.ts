// A client of the hub's terminal protocol (/api/v1/term) over hublink
// (`client.sock` + Noise IK) for checks the page draws on a canvas: the
// terminals' records, their screens and the layout document. Reads only,
// as a test's observer.

import type { ChannelClient, HublinkClient } from './hublink';
import { waitFor } from './wait';

export type TerminalRecord = Record<string, unknown> & { address: string; state?: string; name?: string };

type Msg = Record<string, unknown> & { t: string };

/** What the hub detected of a terminal's coding agent (its records'
 * members, null when unknown). */
export interface AgentState {
  agent: string | null;
  agent_status: string | null;
  agent_session: string | null;
  agent_session_source: string | null;
}

export class TermClient {
  private readonly ch: ChannelClient;
  /** The agents of the machine's terminals, from the subscription's
   * snapshot and its agent events (terminal.list is herdr-core's own). */
  private readonly agents = new Map<string, AgentState>();
  private rid = 0;
  private waiting = new Map<number, { resolve: (m: Msg) => void; reject: (err: Error) => void }>();
  private opened: Promise<void>;
  private ready: Promise<void>;
  private onReady = () => {};
  private closed = false;

  readonly m: string;

  /** A client of the terminals of machine m (the local one by default) over hublink. */
  constructor(client: Pick<HublinkClient, 'openChannel'>, m = 'local') {
    this.m = m;
    let resolveOpen!: () => void;
    let rejectOpen!: (err: Error) => void;
    this.ready = new Promise((resolve) => (this.onReady = resolve));
    this.opened = new Promise((resolve, reject) => {
      resolveOpen = resolve;
      rejectOpen = reject;
    });
    // Avoid unhandled rejection if the channel closes before any call() awaits `opened`.
    this.opened.catch(() => {});

    this.ch = client.openChannel('/api/v1/term', {
      open: () => {
        this.ch.send(JSON.stringify({ t: 'sub', m: this.m }));
        resolveOpen();
      },
      message: (data) => {
        if (typeof data !== 'string') return;
        const msg = JSON.parse(data) as Msg;
        if (msg.t === 'backend' && msg.state === 'ready' && msg.m === this.m) this.onReady();
        if (msg.t === 'snapshot' && msg.m === this.m && Array.isArray(msg.terminals))
          for (const r of msg.terminals as TerminalRecord[]) this.agents.set(r.address, agentOf(r));
        if (msg.t === 'event' && msg.type === 'agent' && msg.m === this.m && typeof msg.terminal === 'string')
          this.agents.set(msg.terminal, agentOf(msg.data as Record<string, unknown>));
        if (msg.t === 'res' && typeof msg.rid === 'number') {
          const w = this.waiting.get(msg.rid);
          if (w) {
            this.waiting.delete(msg.rid);
            w.resolve(msg);
          }
        }
      },
      close: (code, reason) => {
        this.closed = true;
        const err = new Error(`terminal protocol closed (${code}): ${reason || 'closed'}`);
        rejectOpen(err);
        for (const [, w] of this.waiting) w.reject(err);
        this.waiting.clear();
      },
    });
  }

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}, m = this.m): Promise<T> {
    await this.opened;
    await this.ready;
    if (this.closed) throw new Error(`${method}: channel closed`);
    const rid = ++this.rid;
    const res = await new Promise<Msg>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(rid);
        reject(new Error(`${method}: no answer`));
      }, 15_000);
      this.waiting.set(rid, {
        resolve: (x) => {
          clearTimeout(timer);
          resolve(x);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ch.send(JSON.stringify({ t: 'call', rid, m, method, params }));
    });
    const err = res.error as { kind?: string; message?: string } | undefined;
    if (err) throw new Error(`${method}: ${err.kind} ${err.message ?? ''}`);
    return res.result as T;
  }

  /** The agent the hub last told of in a terminal. */
  agent(terminal: string): AgentState {
    return this.agents.get(terminal) ?? agentOf({});
  }

  async terminals(): Promise<TerminalRecord[]> {
    const r = await this.call<{ terminals?: TerminalRecord[] } | TerminalRecord[]>('terminal.list');
    return (Array.isArray(r) ? r : r.terminals) ?? [];
  }

  async live(): Promise<TerminalRecord[]> {
    return (await this.terminals()).filter((t) => t.state === 'live');
  }

  /** The screen of a terminal as text. */
  async screen(terminal: string): Promise<string> {
    const r = await this.call<{ text?: string }>('terminal.read', { terminal });
    return r.text ?? '';
  }

  /** Waits until the screen of the terminal matches. */
  async waitScreen(terminal: string, re: RegExp, timeout = 10_000): Promise<string> {
    let last = '';
    try {
      return await waitFor(
        async () => {
          last = await this.screen(terminal);
          return re.test(last) ? last : '';
        },
        { what: `${re} on ${terminal}`, timeout },
      );
    } catch (e) {
      throw new Error(`${(e as Error).message}\nscreen:\n${last}`);
    }
  }

  /** The machine's layout document. */
  async layout(): Promise<Layout> {
    const r = await this.call<{ value?: Layout; doc?: Layout } & Layout>('doc.get', { name: 'layout' });
    return (r.value ?? r.doc ?? r) as Layout;
  }

  close() {
    this.closed = true;
    this.ch.close();
  }
}

export interface LayoutTab {
  name?: string;
  pinned?: boolean;
  root?: unknown;
  [k: string]: unknown;
}
export interface Layout {
  workspaces?: { name?: string; cwd?: string; tabs?: LayoutTab[]; [k: string]: unknown }[];
  [k: string]: unknown;
}

const agentOf = (r: Record<string, unknown>): AgentState => {
  const v = (k: string) => (typeof r[k] === 'string' ? (r[k] as string) : null);
  return {
    agent: v('agent'),
    agent_status: v('agent_status'),
    agent_session: v('agent_session'),
    agent_session_source: v('agent_session_source'),
  };
};

/** The terminal addresses of a layout node, in order. */
export function leafTerminals(node: unknown): string[] {
  if (!node || typeof node !== 'object') return [];
  const n = node as Record<string, unknown>;
  if (Array.isArray(n.children)) return n.children.flatMap(leafTerminals);
  return typeof n.terminal === 'string' ? [n.terminal] : [];
}
