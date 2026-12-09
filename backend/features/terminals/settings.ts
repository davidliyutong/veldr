// The terminals feature's backend settings: whether new terminals on SSH
// machines inherit SSH_CONNECTION/SSH_CLIENT (terminal.sshEnv) and which
// terminal core a machine starts when none runs (machines.terminalCore).
import { bool, defineModule, enumOf } from '#kernel/config/settings/index.ts';

/** Read by the hub: whether the new terminals of an ssh machine get the
 * variables of its ssh session (SSH_CONNECTION, SSH_CLIENT). */
export const SSH_ENV = 'terminal.sshEnv';

/** Which terminal core a machine starts when none runs (docs/features/21):
 * auto is the node's own wherever its build has a pty-holder. A core that
 * runs is kept whatever this says; stopping it ends its terminals. */
export const TERMINAL_CORE = 'machines.terminalCore';
export const TERMINAL_CORES = ['auto', 'internal', 'herdr-core'] as const;

// Declared identically to UI's 'terminal' and features/machines' 'machines'
// sections; Settings' definitions() deduplicates matching section records
// (just as PURPOSES_SECTION is shared across providers, chat and ai).
export const TERMINAL_SECTION = { id: 'terminal', order: 30, domain: 'terminal' } as const;
export const MACHINES_SECTION = { id: 'machines', order: 95, domain: 'system' } as const;

export const settings = defineModule({
  sections: [TERMINAL_SECTION, MACHINES_SECTION],
  settings: {
    [SSH_ENV]: bool({
      owner: 'backend',
      default: true,
      scope: 'remote-machine',
      section: 'terminal',
      group: 'behavior',
      order: 105,
    }),
    [TERMINAL_CORE]: enumOf(TERMINAL_CORES, {
      owner: 'backend',
      default: 'auto',
      section: 'machines',
      scope: 'machine',
      order: 60,
      effect: 'coreStart',
      advanced: true,
      usage:
        "the terminal core a machine starts when none runs: auto (the node's own, one pty-holder per terminal, where the build carries one), internal, or herdr-core (the external core, kept as a fallback); a running core is kept until it is stopped",
    }),
  },
});
