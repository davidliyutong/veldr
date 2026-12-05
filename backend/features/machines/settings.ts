// How machines get their build (the section machines, which the web UI
// shows among the advanced settings): whether a machine downloads its
// build from the release itself, also per machine, for sites that forbid
// machines to reach it (the hub uploads it then).
import { bool, defineModule, enumOf } from '#kernel/config/settings/index.ts';

export const DOWNLOAD = 'machines.download';
export const TRANSPORT = 'machines.transport';
export const TRANSPORT_MODES = ['auto', 'quic', 'yamux'] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];
export const TERMINAL_CORE = 'machines.terminalCore';
export const TERMINAL_CORES = ['auto', 'internal', 'herdr-core'] as const;

export const settings = defineModule({
  sections: [{ id: 'machines', order: 95, domain: 'system' }],
  settings: {
    [DOWNLOAD]: bool({
      owner: 'backend',
      default: true,
      scope: 'machine',
      section: 'machines',
      order: 10,
      flag: 'machine-download',
      usage:
        "whether a machine downloads its build (the TypeScript machine executable of the hub's release) from the release itself, checked by its digest; else, and when it cannot, the hub uploads it",
    }),
    [TRANSPORT]: enumOf(TRANSPORT_MODES, {
      owner: 'backend',
      // yamux until QUIC has had a release of opt-in use (docs/features/02).
      default: 'yamux',
      section: 'machines',
      scope: 'remote-machine',
      order: 55,
      // The connection's own: the next one uses it.
      effect: 'reconnect',
      advanced: true,
    }),
    // Which terminal core a machine starts when none runs (docs/features/21):
    // auto is the node's own wherever its build has a pty-holder. A core that
    // runs is kept whatever this says; stopping it ends its terminals.
    [TERMINAL_CORE]: enumOf(TERMINAL_CORES, {
      owner: 'backend',
      default: 'auto',
      section: 'machines',
      scope: 'machine',
      order: 60,
      effect: 'coreStart',
      advanced: true,
      usage:
        "the terminal core a machine starts when none runs: auto (the node's own, one pty-holder per terminal, where the build carries one), internal, or herdr-core (the external core, kept for one release); a running core is kept until it is stopped",
    }),
  },
});
