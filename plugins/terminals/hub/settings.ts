// The terminals feature's backend settings: whether new terminals on SSH
// machines inherit SSH_CONNECTION/SSH_CLIENT (terminal.sshEnv) and which
// terminal core a machine starts when none runs (machines.terminalCore).
import { z } from '../../../backend/shared/vendor/zod.ts';
import { HistoryLimits, intervalSeconds } from '../shared/contract.ts';
import { bool, defineModule, int, enumOf } from '../../../backend/plugin-api/settings.ts';

/** Read by the hub: whether the new terminals of an ssh machine get the
 * variables of its ssh session (SSH_CONNECTION, SSH_CLIENT). */
export const SSH_ENV = 'terminal.sshEnv';

/** Which terminal core a machine starts when none runs (docs/features/21):
 * auto is the node's own wherever its build has a veldr-holder. A core that
 * runs is kept whatever this says; stopping it ends its terminals. */
export const TERMINAL_CORE = 'machines.terminalCore';
export const TERMINAL_CORES = ['auto', 'internal'] as const;

// Declared identically to UI's 'terminal' and features/machines' 'machines'
// sections; Settings' definitions() deduplicates matching section records
// (just as PURPOSES_SECTION is shared across providers, chat and ai).
export const TERMINAL_SECTION = { id: 'terminal', order: 30, domain: 'terminal' } as const;
export const MACHINES_SECTION = { id: 'machines', order: 95, domain: 'system' } as const;

const core = enumOf(TERMINAL_CORES, {
  owner: 'backend',
  default: 'auto',
  section: 'machines',
  scope: 'machine',
  order: 60,
  effect: 'coreStart',
  advanced: true,
  usage:
    'a running terminal service stays in use. Packaged builds start the built-in service when none runs. Automatic also supports development builds without a bundled process holder',
});

const section = 'history';

/** The bounds of the number settings. */
export const LIMITS = {
  interval: [intervalSeconds.min, intervalSeconds.max],
  lines: [HistoryLimits.minLines, HistoryLimits.maxLines],
  maxTerminals: [HistoryLimits.minTerminals, HistoryLimits.maxTerminals],
  maxTotalMB: [HistoryLimits.minTotalBytes / 2 ** 20, HistoryLimits.maxTotalBytes / 2 ** 20],
  days: [HistoryLimits.minDays, HistoryLimits.maxDays],
} as const satisfies Record<string, readonly [number, number]>;

const number = (key: keyof typeof LIMITS, def: number, step: number, order: number) =>
  int({
    owner: 'backend',
    default: def,
    min: LIMITS[key][0],
    max: LIMITS[key][1],
    step,
    scope: 'machine',
    section,
    order,
    // Snapshots' limits matter only while snapshots are taken.
    requires: [{ key: 'history.capture', values: [true] }],
  });

export const settings = defineModule({
  sections: [TERMINAL_SECTION, MACHINES_SECTION, { id: section, order: 71, domain: 'terminal' }],
  settings: {
    /** The machine writes snapshots of its terminals' output. Off by
     * default: the output can hold secrets. */
    'history.capture': bool({
      owner: 'backend',
      default: false,
      scope: 'machine',
      section,
      order: 10,
      flag: 'history-capture',
      usage:
        "keep snapshots of the terminals' output on each machine's disk (in the agent's data directory there), to show what a terminal held after its terminal core started again; the output can hold secrets such as keys and passwords printed in a terminal; true or false; also per machine in the UI",
    }),
    /** Seconds between two snapshots of a terminal. */
    'history.interval': number('interval', intervalSeconds.default, 10, 20),
    /** The most lines a terminal's snapshot keeps. */
    'history.lines': number('lines', 2000, 100, 30),
    /** The most terminals a machine keeps snapshots of. */
    'history.maxTerminals': number('maxTerminals', 32, 1, 40),
    /** The most megabytes the snapshots of a machine take. */
    'history.maxTotalMB': number('maxTotalMB', 64, 1, 50),
    /** The days a snapshot is kept. */
    'history.days': number('days', 7, 1, 60),

    [SSH_ENV]: bool({
      owner: 'backend',
      default: true,
      scope: 'remote-machine',
      section: 'terminal',
      group: 'behavior',
      order: 105,
    }),
    [TERMINAL_CORE]: {
      ...core,
      // Older files and clients can name the external core. Canonicalize
      // at the boundary without rewriting unrelated JSONC or comments.
      schema: z.preprocess((v) => (v === 'herdr-core' ? 'internal' : v), core.schema),
    },
  },
});
