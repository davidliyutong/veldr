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
import { Op, type CoreChoice, type PrivacyStatus } from '../../../backend/shared/proto/agentproto/index.ts';
import { TERMINAL_WIRE_PLUGIN } from '../../../backend/shared/lib/layout.ts';
import { machineReply } from '../../../backend/kernel/access/machine-reply.ts';
import { defineFeature, type FeatureDef } from '../../../backend/kernel/feature.ts';
import { ERROR_CODES, WS_EVENTS } from '../protocol.ts';
import { Fail } from '../../../backend/kernel/fail.ts';
import type { Machine } from '../../../backend/kernel/machines/machine.ts';
import type { Machines } from '../../../backend/kernel/machines/manager.ts';
import type { ClientDeps } from './client.ts';
import { readDocOnce, type Backend } from './backend.ts';
import { createTerminalControl, type TerminalControl } from './control.ts';
import { Switchboard } from './switchboard.ts';
import { hcStatus, online, type EnsureResult, type HCSource } from './lifecycle.ts';
import { classifyErrnoName } from '../../../backend/shared/lib/syserr.ts';
import { Code } from './messages.ts';
import { Opens } from './open.ts';
import { SSH_ENV, TERMINAL_CORE, settings } from './settings.ts';
import { shells, type Shells } from './shells.ts';
import { sshEnv } from './sshenv.ts';
import { DEFAULT_TIMING, type Timing } from './timing.ts';

export interface TerminalsOptions {
  /** herdr-core for a machine's platform (Payloads.hc); without it, or
   * when the build has none for the platform, the hub installs nothing
   * and uses the terminal core the machine has. */
  hc?: HCSource;
  /** The herdr-core digests a TypeScript build recorded
   * (Payloads.embeddedHC): a machine build that carries another is not
   * run. */
  embeddedHC?: (os: string, arch: string) => Promise<string | null>;
  /** The variables of a machine's virtual display that new terminals get
   * (program windows, feature 14); none by default. */
  paneEnv?: (m: Machine, o?: { gpu?: string }) => Record<string, string> | undefined;
  /** Optional vault preset environment variables for a workspace's new
   * terminals (feature 30); none by default. */
  workspaceEnv?: ClientDeps['workspaceEnv'];
  /** Told whether a machine's terminal core is ready, at each change of
   * the backend's state (program windows follow it). */
  onReady?: (m: Machine, ready: boolean) => void;
  timing?: Partial<Timing>;
  /** Bytes a client's channel may hold unsent before the client is
   * disconnected (64 MiB). */
  maxBuffered?: number;
}

export interface TerminalsFeature extends FeatureDef {
  /** @internal A machine's backend, once a client followed the machine (tests). */
  existing(machine: string): Backend | undefined;
  /** The shells of a machine's terminals, while its backend is connected. */
  shells(machine: string): Shells | undefined;
  /** Programmatic terminal operations enforcing hidden-terminal exclusion and
   * `lines: 0` screen reads. */
  readonly control: TerminalControl;
  /** A document of a machine's terminal core (doc.get's answer): over its
   * backend's connection while that is ready (watched: onDocChange tells of
   * the document's changes from then on), else over a connection of its own
   * that ends with the read and starts no core. */
  readDoc(machine: string, name: string, signal: AbortSignal): Promise<{ doc: unknown; watched: boolean }>;
  /** Calls fn when a document of a machine's terminal core changed (its
   * name), or, without a name, when any may have: the backend's connection
   * came, went or missed events. Returns what stops it. */
  onDocChange(fn: (machine: string, name?: string) => void): () => void;
  /** Follows a machine for the hub until the function returned is called:
   * its terminals' agents are detected, and told on /ws, while no client
   * follows it; no terminal core is started for it. */
  observe(machine: string): () => void;
}

const ACTIONS = new Set(['start', 'stop', 'restart']);

/** A request's own signal, bounded by ms. */
const bounded = (req: Request, ms: number) => AbortSignal.any([req.signal, AbortSignal.timeout(ms)]);

/** Fails with machine_offline unless the machine has an agent session. */
function mustBeOnline(m: Machine): void {
  if (!online(m)) throw new Fail(Code.Offline, 409, 'machine not connected');
}

export function terminalsFeature(o: TerminalsOptions = {}): TerminalsFeature {
  let board: Switchboard | undefined;
  let machines: Machines | undefined;
  let dialMs = DEFAULT_TIMING.dialMs;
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
  const def = defineFeature({
    id: TERMINAL_WIRE_PLUGIN,
    operation: 'terminal',
    toggle: false,
    audit: 'term',
    settings,
    wsEvents: WS_EVENTS,
    errorCodes: ERROR_CODES,
    setup(ctx) {
      const timing: Timing = { ...DEFAULT_TIMING, ...o.timing };
      machines = ctx.machines;
      dialMs = timing.dialMs;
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
      const h = new Switchboard({
        machines: ctx.machines,
        logger: ctx.logger,
        audit: ctx.audit,
        presence: ctx.presence,
        hc: o.hc,
        ...(o.embeddedHC ? { embeddedHC: o.embeddedHC } : {}),
        paneEnv: o.paneEnv ?? (() => undefined),
        workspaceEnv: o.workspaceEnv,
        // SSH_CONNECTION and SSH_CLIENT as the ssh session of the agent of
        // an ssh machine has them (sshenv.ts).
        sshEnv: (m) => (m.local || !setting(SSH_ENV, m.id) ? null : sshEnv(m.sshConnection)),
        sessions: () => setting('plugins.agents.enabled'),
        onSessionsChange: (changed) =>
          ctx.settings.onChange((changes) => {
            if (changes.some((c) => c.key === 'plugins.agents.enabled' && c.machine === '')) changed();
          }),
        onReady: o.onReady,
        onDoc: docChanged,
        coreChoice,
        timing,
        maxBuffered: o.maxBuffered ?? 64 << 20,
      });
      board = h;

      ctx.route('/api/v1').get('/term', ctx.meta({ kind: 'ws' }), (c) => {
        if (!c.env.upgrade) throw new Fail('upgrade_required', 426);
        const { client, who, deviceClass } = c.var;
        const caller = { client, who, deviceClass, deviceId: c.env.deviceId };
        return c.env.upgrade((ch) => h.connect(ch, caller));
      });

      const api = ctx.route('/api', { operation: 'machines' });
      // The terminal core of a machine: the installed executable's digest,
      // whether a core answers, its version, session and socket.
      api.get('/m/:id/hc', ctx.machine, async (c) => {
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
        return machineReply(ctx, c, async (signal) => {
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
      api.post('/m/:id/hc/:action', ctx.machine, async (c) => {
        const m = c.var.machine;
        const action = c.req.param('action');
        if (!ACTIONS.has(action)) throw new Fail('unknown_action', 404, 'unknown action');
        mustBeOnline(m);
        return machineReply(ctx, c, async (live) => {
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

      // What macOS's Full Disk Access lets the machine's processes do:
      // files, for the agent's own process (on the local machine the
      // hub's), and terminals, for the terminal core's; each granted,
      // denied or unknown, with the terminal core's executable, which a
      // grant for terminals names. The agent only opens and closes
      // protected folders, and in a terminal core that runs; it starts none.
      api.get('/m/:id/privacy', ctx.machine, async (c) => {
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
      ctx.agentStream(Op.TermOpen, (m, conn, hdr) => void opens.serve(m.id, conn, hdr));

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
      ctx.onForget((id) => {
        clearDocTimers(id);
        h.forget(id);
        opens.forget(id);
      });

      ctx.service('backends', async (signal) => {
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
        h.close();
      });
    },
  });
  const control = createTerminalControl((machine) => board?.existing(machine));
  return Object.assign(def, {
    existing: (machine: string) => board?.existing(machine),
    shells: (machine: string) => {
      const b = board?.existing(machine);
      return b?.connection() ? shells(b) : undefined;
    },
    control,
    async readDoc(machine: string, name: string, signal: AbortSignal) {
      const conn = board?.existing(machine)?.connection();
      if (conn) return { doc: await conn.call('doc.get', { name }, { signal }), watched: true };
      const m = machines?.get(machine);
      if (!m) throw new Fail('unknown_machine', 404, `unknown machine ${machine}`);
      mustBeOnline(m);
      return { doc: await readDocOnce(m, name, signal, dialMs), watched: false };
    },
    onDocChange(fn: (machine: string, name?: string) => void) {
      docListeners.add(fn);
      return () => void docListeners.delete(fn);
    },
    observe(machine: string) {
      return board?.observe(machine) ?? (() => {});
    },
  });
}
