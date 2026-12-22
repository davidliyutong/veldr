// How machines get their build (the section machines, which the web UI
// shows among the advanced settings): whether a machine downloads its
// build from the release itself, also per machine, for sites that forbid
// machines to reach it (the hub uploads it then).
import { bool, defineModule, enumOf } from '../config/settings/define.ts';

export const DOWNLOAD = 'machines.download';
export const TRANSPORT = 'machines.transport';
export const TRANSPORT_MODES = ['auto', 'quic', 'yamux'] as const;
export type TransportMode = (typeof TRANSPORT_MODES)[number];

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
      // yamux; QUIC is opted into (docs/features/02).
      default: 'yamux',
      section: 'machines',
      scope: 'remote-machine',
      order: 55,
      // The connection's own: the next one uses it.
      effect: 'reconnect',
      // Its options are said in phrases, too long side by side.
      control: 'select',
      advanced: true,
    }),
  },
});
