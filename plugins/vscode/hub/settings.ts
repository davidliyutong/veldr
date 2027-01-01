// Where machines get code-server from, also per machine (one is offline,
// another has its own): the settings of the section codeServer, which the
// web UI shows under VS Code.
import { posix } from 'node:path';
import { defineModule, enumOf, text } from '../../../backend/plugin-api/settings.ts';

/** How a machine gets code-server (codeServer.install). */
export const Install = {
  /** The hub resolves, verifies and uploads the release. */
  Push: 'push',
  /** The machine downloads the release, verified against the hub's
   * digest; falls back to Push. */
  Download: 'download',
  /** A code-server already on the machine; falls back to Push when there
   * is none. */
  Existing: 'existing',
} as const;
export type Install = (typeof Install)[keyof typeof Install];

export const INSTALL = 'codeServer.install';
export const PATH = 'codeServer.path';

export const settings = defineModule({
  sections: [{ id: 'codeServer', order: 65, domain: 'plugins', plugin: 'vscode' }],
  settings: {
    [INSTALL]: enumOf([Install.Push, Install.Download, Install.Existing], {
      owner: 'backend',
      default: Install.Push,
      scope: 'machine',
      section: 'codeServer',
      order: 10,
    }),
    [PATH]: text({
      owner: 'backend',
      default: '',
      scope: 'machine',
      section: 'codeServer',
      order: 20,
      check: (s) => (s !== '' && !posix.isAbsolute(s) && !s.startsWith('~/') ? 'must be an absolute or ~/ path' : undefined),
      // Only the machine's own code-server is looked for there.
      requires: [{ key: INSTALL, values: [Install.Existing] }],
      advanced: true,
    }),
  },
});
