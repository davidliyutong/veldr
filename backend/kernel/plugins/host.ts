import type { DesktopControlChannel } from '../desktop-control.ts';
import type { SubscriptionExecutionRuntime } from '#shared/contracts/oneshot.ts';
import type { Logger } from '#shared/lib/log.ts';
import type { StateWorkerPool } from '#shared/lib/state-worker-pool.ts';
import type { Audit } from '../audit.ts';
import type { Keybindings } from '../config/keybindings/index.ts';
import type { Settings } from '../config/settings/index.ts';
import type { PresenceArbitrator } from '../devices/presence.ts';
import type { Machines } from '../machines/manager.ts';
import type { HubSSH } from '../machines/transport/hubssh.ts';
import type { Payloads } from '../payloads.ts';
import type { SpawnPty } from '../pty.ts';
import type { Pages } from '../pages.ts';

export interface HostInputs {
  readonly offline: boolean;
  readonly home: () => string;
  readonly controlDir: string;
  readonly hubSSH?: Pick<HubSSH, 'knownHosts' | 'ready' | 'args' | 'spawnConfig'>;
  readonly verifyKey: string;
  readonly pty?: SpawnPty;
  readonly payloads?: Pick<Payloads, 'embeddedHC' | 'encoder'>;
  readonly seedDirs?: readonly string[];
  readonly npmRegistry?: string;
  readonly codeServer?: {
    readonly version?: string;
    readonly tarballURL?: string;
    readonly extensionURL?: string;
    readonly idle?: number;
  };
  readonly aiRuntimeDir?: string;
  readonly desktopControl?: DesktopControlChannel;
  readonly oneShot?: { readonly scratchRoot: string; create(): Promise<SubscriptionExecutionRuntime> };
  /** Domain-scoped worker pool for built-in stores sharing hub-<host>.db. */
  readonly worker?: typeof import('#shared/lib/hub-worker.ts').hubWorker;
  readonly stateWorkerPool?: StateWorkerPool;
}

export interface Kernel {
  machines: Machines;
  settings: Settings;
  keybindings?: Keybindings;
  pages: Pages;
  uiPages: Pages;
  presence: PresenceArbitrator;
  audit: Audit;
  logger: Logger;
  host: HostInputs;
}
