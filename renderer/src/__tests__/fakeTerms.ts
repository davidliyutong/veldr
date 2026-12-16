// A scripted hub for the terminal protocol (/api/v1/term) behind the page's
// model (state/terms.ts): machines with terminal records and a layout
// document, calls answered as a terminal core answers them, and every call
// recorded.

import { TermConnection, type Socket } from '@workspace/terminal/connection';
import { onTestFinished } from 'vitest';
import { TermModel, setTermModel, terms, useTerms } from '../state/terms';
import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import type { Layout } from '../core/layout';

export interface FakeMachine {
  terminals: Array<Record<string, unknown> & { address: string }>;
  layout?: unknown;
  version: number;
}

export function readyMachine(
  id: string,
  { label = id, kind = 'ssh', home = '/home/u' }: { label?: string; kind?: MachineState['kind']; home?: string } = {},
): MachineState {
  return {
    id,
    label,
    kind,
    status: 'ready',
    enabled: true,
    updated_at: 0,
    info: { home, version: 'test', os: 'linux', arch: 'x64', hostname: id, user: 'u' },
  };
}

export async function terminalWorkspace(m: string, terminal: string, id: string, cwd: string) {
  const hub = new FakeHub();
  hub.machine(m, [FakeHub.term(terminal, { cwd })], {
    version: 2,
    selected: 0,
    workspaces: [{ id, cwd, name: '', selected: 0, tabs: [{ root: { terminal }, focused: terminal }] }],
  });
  await hub.mount(readyMachine(m));
  return hub;
}

export class FakeHub {
  readonly machines = new Map<string, FakeMachine>();
  readonly calls: Array<{ m: string; method: string; params: Record<string, unknown> }> = [];
  /** Methods answered "refused", as the hub answers one it does not offer. */
  readonly refuse = new Set<string>();
  readonly sent: Array<Record<string, unknown>> = [];
  private socket?: FakeSocket;
  /** The number of the next terminal's address; a terminal core never gives an address twice. */
  next = 1;
  model!: TermModel;

  machine(m: string, terminals: FakeMachine['terminals'] = [], layout?: unknown): FakeMachine {
    const fm = { terminals, layout, version: layout ? 1 : 0 };
    this.machines.set(m, fm);
    return fm;
  }

  /** Editor views in separate tabs, the first selected. */
  static editorLayout(...ids: string[]): Layout {
    const tabs = ids.map((id) => ({ root: { view: { id, plugin: 'files', kind: 'editor' } }, focused: 'view:' + id }));
    return { version: 2, workspaces: [{ id: 'w', name: '', cwd: '', tabs, selected: 0 }], selected: 0 };
  }

  /** A live terminal record. */
  static term(address: string, extra: Record<string, unknown> = {}) {
    return { address, state: 'live', argv: ['/bin/zsh'], cwd: '/home/u', pid: 100, labels: {}, created_ms: 1, ...extra };
  }

  /** Installs a model connected to this hub as the page's. */
  install(): TermModel {
    const conn = new TermConnection(() => (this.socket = new FakeSocket(this)));
    this.model = new TermModel(conn);
    setTermModel(this.model);
    useTerms.setState({ connected: false, machines: {} });
    this.model.start();
    return this.model;
  }

  /** Mount this test's workspace, selecting the first scripted machine.
   * Extra listed machines need no terminal subscription. With no list the
   * existing machine catalog stays intact. A nested mount can end early. */
  async mount(...list: MachineState[]) {
    const prior = terms;
    const snapshot = useTerms.getState();
    const { machines, machinesLoaded, order, machineId, workspaceId, connected } = useStore.getState();
    const model = this.install();
    const release = () => {
      if (terms !== model) return;
      try {
        model.connection.close();
      } finally {
        useStore.setState({ machines, machinesLoaded, order, machineId, workspaceId, connected });
        setTermModel(prior);
        useTerms.setState(snapshot);
      }
    };
    onTestFinished(release);
    const store = useStore.getState();
    if (list.length) store.setMachines(list);
    const [selected] = this.machines.keys();
    if (selected) store.selectMachine(selected);
    for (const m of this.machines.keys()) model.subscribe(m);
    await settle();
    return release;
  }

  push(msg: Record<string, unknown>) {
    this.socket?.deliver(msg);
  }

  /** A terminal's event, as the hub forwards it. */
  event(m: string, type: string, terminal: string, data: unknown = null) {
    this.push({ t: 'event', m, type, terminal, data });
  }

  layout(m: string): Layout | undefined {
    return this.machines.get(m)?.layout as Layout | undefined;
  }

  /** Pause the next layout write before its version check. */
  holdLayoutWrite() {
    const handle = this.handle.bind(this);
    return new Promise<() => void>((resolve) => {
      this.handle = (msg) => {
        if (msg.method !== 'doc.set') return handle(msg);
        this.handle = handle;
        resolve(() => handle(msg));
      };
    });
  }

  handle(msg: Record<string, unknown>) {
    this.sent.push(msg);
    const m = msg.m as string;
    const fm = this.machines.get(m);
    switch (msg.t) {
      case 'sub':
        if (!fm) return this.push({ t: 'backend', m, state: 'error', code: 'machine_offline' });
        this.push({ t: 'backend', m, state: 'ready' });
        this.push({ t: 'snapshot', m, terminals: fm.terminals });
        return;
      case 'call': {
        const params = (msg.params ?? {}) as Record<string, unknown>;
        this.calls.push({ m, method: msg.method as string, params });
        const res = (result: unknown) => this.push({ t: 'res', rid: msg.rid, result });
        const fail = (kind: string) => this.push({ t: 'res', rid: msg.rid, error: { kind } });
        if (!fm) return fail('unavailable');
        if (this.refuse.has(msg.method as string)) return fail('refused');
        switch (msg.method) {
          case 'doc.get':
            return res({ name: 'layout', version: fm.version, value: fm.layout ?? null });
          case 'doc.set':
            if (params.version !== fm.version) return fail('conflict');
            fm.version++;
            fm.layout = JSON.parse(JSON.stringify(params.value));
            res({ name: 'layout', version: fm.version });
            return this.push({ t: 'event', m, type: 'doc', terminal: '', data: { name: 'layout', version: fm.version } });
          case 'terminal.run': {
            const rec = FakeHub.term(`t${this.next++}`, { cwd: params.cwd ?? '/home/u', argv: params.argv ?? ['/bin/zsh'] });
            fm.terminals.push(rec);
            res(rec);
            return this.event(m, 'created', rec.address, rec);
          }
          case 'terminal.kill':
          case 'terminal.rm': {
            const a = params.terminal as string;
            fm.terminals = fm.terminals.filter((r) => r.address !== a);
            res({});
            return this.event(m, 'removed', a);
          }
          default:
            return res({});
        }
      }
      case 'attach':
        return this.push({ t: 'attached', rid: msg.rid, s: 1, terminal: msg.terminal, cols: msg.cols, rows: msg.rows });
    }
  }
}

class FakeSocket implements Socket {
  binaryType = 'arraybuffer';
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;

  constructor(private readonly hub: FakeHub) {
    queueMicrotask(() => this.onopen?.());
  }

  send(data: string | Uint8Array) {
    if (typeof data === 'string') this.hub.handle(JSON.parse(data));
  }

  deliver(msg: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  close() {
    this.onclose?.();
  }
}

/** Resolves after pending promises and messages ran. */
export const settle = () => new Promise((r) => setTimeout(r, 0));
