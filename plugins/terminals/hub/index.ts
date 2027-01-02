// Terminals: the machines' terminal cores (herdr-core, features 21 and 22)
// for clients that draw terminals themselves. The WebSocket /api/v1/term
// carries calls and events as JSON text messages and terminal bytes as
// binary frames (messages.ts); a backend per machine holds the hub's
// connection to the machine's terminal core (backend.ts). The terminal
// core's status, its start, stop and restart from the UI, and what macOS's
// Full Disk Access lets a machine's processes do are routes of their own.
// The hub reads the cores' documents itself too (readDoc, onDocChange: the
// layout, for the phones' notifications), and follows machines itself
// (observe) so that their terminals' agents are detected while no client
// follows them (the phones' notifications and home list).
import { installHistory, type HistoryOptions } from './history.ts';
import { declarations } from './declarations.ts';
import { Op, type CoreChoice, type PrivacyStatus } from '../../../backend/plugin-api/agentproto.ts';
import { machineReply } from '../../../backend/plugin-api/http.ts';
import { manifest } from '../manifest.gen.ts';
import { observation, launchEnv, cores, layouts, type Cores, type Layouts } from './contract.ts';
import { defineHubPlugin, type HubPlugin } from '../../../backend/plugin-api/plugin.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import type { Machine } from '../../../backend/plugin-api/machines.ts';
import { readDocOnce, type Backend } from './backend.ts';
import { createTerminalControl } from './control.ts';
import { Switchboard } from './switchboard.ts';
import { hcStatus, online, type EnsureResult, type HCSource } from './lifecycle.ts';
import { classifyErrnoName } from '../../../backend/plugin-api/errors.ts';
import { Code } from '../shared/messages.ts';
import { Opens } from './open.ts';
import { SSH_ENV, TERMINAL_CORE } from './settings.ts';
import { shells } from './shells.ts';
import { sshEnv } from './sshenv.ts';
import { DEFAULT_TIMING, type Timing } from './timing.ts';

export interface TerminalsOptions {
  history?: HistoryOptions;
  /** herdr-core for a machine's platform (Payloads.hc); without it, or
   * when the build has none for the platform, the hub installs nothing
   * and uses the terminal core the machine has. */
  hc?: HCSource;
  /** The herdr-core digests a TypeScript build recorded
   * (Payloads.embeddedHC): a machine build that carries another is not
   * run. */
  embeddedHC?: (os: string, arch: string) => Promise<string | null>;
  timing?: Partial<Timing>;
  /** Bytes a client's channel may hold unsent before the client is
   * disconnected (64 MiB). */
  maxBuffered?: number;
}

export type TerminalsPlugin = HubPlugin &
  Pick<Cores, 'shells'> &
  Layouts & {
    existing(machine: string): Backend | undefined;
  };

const ACTIONS = new Set(['start', 'stop', 'restart']);

/** A request's own signal, bounded by ms. */
const bounded = (req: Request, ms: number) => AbortSignal.any([req.signal, AbortSignal.timeout(ms)]);

/** Fails with machine_offline unless the machine has an agent session. */
function mustBeOnline(m: Machine): void {
  if (!online(m)) throw new Fail(Code.Offline, 409, 'machine not connected');
}

export function terminalsPlugin(o: TerminalsOptions = {}): TerminalsPlugin {
  let board: Switchboard | undefined;
  let current: (Cores & Layouts) | undefined;
  const def = defineHubPlugin(manifest, declarations, (ctx) => {
    installHistory(ctx, o.history);
    const docListeners = new Set<(machine: string, name?: string) => void>();
    let passiveDocNotify: ((machine: string, name?: string) => void) | undefined;
    const docChanged = (machine: string, name?: string) => {
      passiveDocNotify?.(machine, name);
      for (const fn of [...docListeners]) {
        try {
          fn(machine, name);
        } catch {
          // a listener's failure is its own
        }
      }
    };
    const timing: Timing = { ...DEFAULT_TIMING, ...o.timing };
    const observers = ctx.contributions(observation);
    const sessionsListeners = new Set<() => void>();
    observers.subscribe(() => {
      for (const changed of sessionsListeners) changed();
    });
    const environment = ctx.contributions(launchEnv);
    // The machines feature's setting; a hub without it starts auto.
    const coreChoice = (m: Machine): CoreChoice => {
      try {
        const v = ctx.settings.string(TERMINAL_CORE, m.id);
        return v === 'internal' ? v : 'auto';
      } catch {
        return 'auto';
      }
    };
    // A setting the hub does not have takes its default: on.
    const setting = (key: string, machine = '') => {
      try {
        return ctx.settings.bool(key, machine);
      } catch {
        return true;
      }
    };
    const paneEnv: Cores['paneEnv'] = (m, options) => {
      for (const entry of environment.current()) {
        const value = entry.current()?.pane?.(m, options);
        if (value) return value;
      }
    };
    const h = new Switchboard({
      signal: ctx.signal,
      machines: ctx.machines,
      logger: ctx.logger,
      audit: ctx.audit,
      presence: ctx.presence,
      hc: o.hc,
      embeddedHC: o.embeddedHC ?? ctx.host.payloads?.embeddedHC,
      paneEnv,
      workspaceEnv: async (m, ws) => {
        const binding = environment.current().find((r) => r.current()?.workspace);
        return binding?.call((api, signal) => api.workspace!(m, ws, signal));
      },
      // SSH_CONNECTION and SSH_CLIENT as the ssh session of the agent of
      // an ssh machine has them (sshenv.ts).
      sshEnv: (m) => (m.local || !setting(SSH_ENV, m.id) ? null : sshEnv(m.sshConnection)),
      sessions: () => !ctx.signal.aborted && observers.current().some((entry) => entry.current()),
      onSessionsChange: (changed) => {
        sessionsListeners.add(changed);
        return () => void sessionsListeners.delete(changed);
      },
      onReady: (m, ready) => {
        if (!ctx.signal.aborted) for (const entry of environment.current()) entry.current()?.ready?.(m, ready);
      },
      onDoc: docChanged,
      coreChoice,
      timing,
      maxBuffered: o.maxBuffered ?? 64 << 20,
    });
    board = h;

    ctx.http.group('/api/v1').get('/term', (c) => {
      if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
      const { client, who, deviceClass } = c.var;
      const caller = { client, who, deviceClass, deviceId: c.env.deviceId };
      return c.env.upgrade((ch) => h.connect(ch, caller));
    });

    const api = ctx.http.group('/api');
    // The terminal core of a machine: the installed executable's digest,
    // whether a core answers, its version, session and socket.
    api.get('/m/:id/hc', async (c) => {
      const inventory = c.req.query('inventory') === '1';
      const m = c.var.machine;
      mustBeOnline(m);
      const read = async (signal: AbortSignal) => {
        try {
          return await hcStatus(m, signal, timing.statusMs, coreChoice(m), inventory);
        } catch {
          throw new Fail('transport', 502);
        }
      };
      const timeout = bounded(c.req.raw, timing.statusMs);
      if (!inventory) return c.json(await read(timeout));
      return machineReply(c, async (signal) => {
        const retired = m.live().retired;
        const result = await read(AbortSignal.any([signal, timeout, retired]));
        if (retired.aborted) throw new Fail('transport', 502);
        return result;
      });
    });

    // Starts, stops or restarts a machine's terminal core. Starting
    // installs the build's executable when the machine has another one;
    // restarting keeps the programs (the core's successor adopts them);
    // stopping ends every program of the core and keeps the core stopped
    // until it is started again, also while clients stay subscribed. The
    // answer is the core's status.
    api.post('/m/:id/hc/:action', async (c) => {
      const m = c.var.machine;
      const action = c.req.param('action');
      if (!ACTIONS.has(action)) throw new Fail('unknown_action', 404, 'unknown action');
      mustBeOnline(m);
      return machineReply(c, async (live) => {
        const signal = AbortSignal.any([live, m.live().retired, AbortSignal.timeout(timing.actionMs)]);
        const b = h.backend(m.id);
        let res: EnsureResult = { code: '' };
        if (action === 'stop') {
          try {
            await b.stopCore(signal);
          } catch (e) {
            res = { code: 'transport', detail: (e as Error)?.message };
          }
        } else res = await b.ensure(action === 'restart', signal, true);
        b.wakeUp();
        ctx.audit.log(c.var.who, `hc.${action}`, { machine: m.id, ...(res.code ? { error: res.code } : {}) });
        if (res.code) {
          const status = classifyErrnoName(res.code, res.detail ?? res.code)?.httpStatus ?? 502;
          throw new Fail(res.code, status, res.detail || res.code, res.detail ? { detail: res.detail } : {});
        }
        try {
          const result = await hcStatus(m, signal, timing.actionMs, coreChoice(m));
          signal.throwIfAborted();
          return result;
        } catch {
          throw new Fail('transport', 502);
        }
      });
    });

    // What macOS's Full Disk Access (files and terminals) and
    // Accessibility let the machine's processes do: files, for the agent's own process (on the local machine the
    // hub's), and terminals, for the terminal core's; each granted,
    // denied or unknown, with the terminal core's executable, which a
    // grant for terminals names. The agent only opens and closes
    // protected folders and asks the system, and in a terminal core that runs; it starts none.
    api.get('/m/:id/privacy', async (c) => {
      const m = c.var.machine;
      mustBeOnline(m);
      let privacy: PrivacyStatus | undefined;
      try {
        privacy = (await m.request({ op: Op.Privacy }, { signal: bounded(c.req.raw, timing.statusMs), timeoutMs: timing.statusMs }))
          .privacy;
      } catch {
        // answered below
      }
      if (!privacy) throw new Fail('transport', 502);
      return c.json(privacy);
    });

    // `<slug> open` in a machine's terminal: its node asks where to show
    // the files, and the window that typed into the terminal last shows
    // them (open.ts).
    const opens = new Opens(h);
    ctx.agentStream(Op.TermOpen, (m, conn, hdr) => opens.serve(m.id, conn, hdr));

    const docTimers = new Map<string, ReturnType<typeof setTimeout>>();
    let docClosed = false;
    const clearDocTimers = (machine?: string) => {
      for (const [k, t] of docTimers) {
        if (machine === undefined || k.startsWith(`${machine}\0`)) {
          clearTimeout(t);
          docTimers.delete(k);
        }
      }
    };
    passiveDocNotify = (machine, name) => {
      if (docClosed) return;
      const key = `${machine}\0${name ?? ''}`;
      if (docTimers.has(key)) return;
      const t = setTimeout(() => {
        docTimers.delete(key);
        if (!docClosed) ctx.broadcast(name ? { t: 'doc', name } : { t: 'doc' }, machine);
      }, 500);
      t.unref?.();
      docTimers.set(key, t);
    };

    // A removed machine's backend goes; one added again starts afresh.
    ctx.machines.onForget((id) => {
      clearDocTimers(id);
      h.forget(id);
      opens.forget(id);
    });

    ctx.start(async (signal) => {
      // A machine that connects (again) ends the wait of its backend; a
      // disabled machine that is enabled again starts its terminal core
      // anew even if it was stopped before being disabled.
      const status = new Map<string, string>(ctx.machines.states().map((st) => [st.id, st.status]));
      const unsubscribe = ctx.machines.subscribe({
        state: (st) => {
          const before = status.get(st.id);
          status.set(st.id, st.status);
          if (before === 'disabled' && st.status !== 'disabled') h.enable(st.id);
          else if (st.status === 'ready' && before !== 'ready') h.wakeUp(st.id);
          else if (st.status === 'disabled' && before !== 'disabled') h.wakeUp(st.id);
        },
      });
      await new Promise<void>((r) => (signal.aborted ? r() : signal.addEventListener('abort', () => r(), { once: true })));
      docClosed = true;
      clearDocTimers();
      unsubscribe();
      await h.close();
    });
    const terminalCores: Cores = {
      paneEnv,
      control: createTerminalControl((machine) => h.existing(machine)),
      shells: (machine: string) => {
        const b = h.existing(machine);
        return b?.connection() ? shells(b) : undefined;
      },
    };
    const documents: Layouts = {
      async readDoc(machine: string, name: string, signal: AbortSignal) {
        const conn = h.existing(machine)?.connection();
        if (conn) return { doc: await conn.call('doc.get', { name }, { signal }), watched: true };
        const m = ctx.machines.get(machine);
        if (!m) throw new Fail('unknown_machine', 404, `unknown machine ${machine}`);
        mustBeOnline(m);
        return { doc: await readDocOnce(m, name, signal, timing.dialMs), watched: false };
      },
      onDocChange(fn: (machine: string, name?: string) => void) {
        docListeners.add(fn);
        return () => void docListeners.delete(fn);
      },
      observe(machine: string) {
        return h.observe(machine);
      },
    };
    ctx.provide(cores, terminalCores);
    ctx.provide(layouts, documents);
    current = { ...terminalCores, ...documents };
    ctx.dispose(() => {
      current = undefined;
      board = undefined;
    });
  });
  // The test harness can inspect the current board without publishing it.
  return Object.assign(def, {
    existing: (machine: string) => board?.existing(machine),
    shells: (machine: string) => current?.shells(machine),
    observe: (machine: string) => current!.observe(machine),
    onDocChange: (fn: Parameters<Layouts['onDocChange']>[0]) => current!.onDocChange(fn),
    readDoc: (...args: Parameters<Layouts['readDoc']>) => current!.readDoc(...args),
  });
}
