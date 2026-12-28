// Program windows (docs/features/14-gui-windows.md): windows of programs
// on remote Linux machines in browser windows. The hub prepares each
// machine's virtual display through its agent and attaches to its window
// manager (manager.ts), routes windows, frames and input between the agent
// and the browser windows showing them (router.ts, routes.ts), tells every
// page each machine's state (/ws "gui" messages) and gives new terminals
// the display's environment (paneEnv, which the terminals feature adds to
// the terminal core's terminal.run). The machine's side is the agent's op
// gui (agent.ts).
//
// Its switch is gui.enabled, which machines can have of their own: the
// feature applies it per machine, so its routes are always there.
import { declarations } from './declarations.ts';
import { defineHubPlugin, type HubPlugin } from '../../../backend/plugin-api/plugin.ts';
import { manifest } from '../manifest.gen.ts';
import { cores, launchEnv } from '../../terminals/hub/contract.ts';
import { launchEnv as chatLaunch } from '../../chat/hub/contract.ts';
import type { DisplayAgent } from './agent.ts';
import type { Shells } from './enable.ts';
import { Manager } from './manager.ts';
import { routes } from './routes.ts';
import type { Limits, Timing } from './timing.ts';

export interface GUIOptions {
  /** The video encoder this build carries for a platform (Payloads.encoder;
   * musl's for a node on musl, Info.libc); without it windows are sent as
   * pictures. */
  encoder?: (os: string, arch: string, libc?: string) => Promise<{ gz: Uint8Array; digest: string }>;
  /** The shells of a machine's terminals, while its terminal core is
   * connected (the terminals feature's shells), for enabling the display
   * in open terminals. */
  shells?: (machine: string) => Shells | undefined;
  /** The machines' side; their agents by default. */
  agent?: DisplayAgent;
  timing?: Partial<Timing>;
  limits?: Partial<Limits>;
  now?: () => number;
}

export type GuiPlugin = HubPlugin & { manager(): Manager | undefined };

export function guiPlugin(o: GUIOptions = {}): GuiPlugin {
  let mgr: Manager | undefined;
  const def = defineHubPlugin(manifest, declarations, (ctx) => {
    const terminals = ctx.required(cores);
    const now = o.now ?? Date.now;
    const m = new Manager({
      machines: ctx.machines,
      offline: ctx.host.offline,
      settings: ctx.settings,
      audit: ctx.audit,
      logger: ctx.logger,
      publish: (state) => {
        if (!ctx.signal.aborted) ctx.pages.broadcast({ t: 'gui', state });
      },
      agent: o.agent,
      encoder: o.encoder ?? ctx.host.payloads?.encoder,
      timing: o.timing,
      limits: o.limits,
      now,
    });
    mgr = m;
    ctx.contribute(launchEnv, {
      pane: (machine, opts) => m.paneEnv(machine, opts),
      ready: (machine, ready) => m.terminalReady(machine, ready),
    });
    ctx.contribute(chatLaunch, {
      pane: (id) => {
        const machine = ctx.machines.get(id);
        return machine ? m.paneEnv(machine) : undefined;
      },
    });
    routes(ctx, m, { shells: o.shells ?? terminals.shells, now });
    ctx.pages.onOpen((p) => {
      for (const state of m.states()) p.send({ t: 'gui', state });
    });
    ctx.machines.onForget((id) => m.forget(id));
    ctx.start((signal) => m.run(signal));
    ctx.dispose(() => {
      mgr = undefined;
    });
  });
  return Object.assign(def, { manager: () => mgr });
}
