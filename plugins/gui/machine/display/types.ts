// Shared constants, types and error definitions for the virtual display.
import type { Logger } from '../../../../backend/shared/lib/log.ts';
import type { GUIErrorDetail } from '../../../../backend/shared/proto/agentproto/index.ts';
import type { GPUPaths } from '../gpu.ts';

/** The display server exits this long after its last client left. */
export const IDLE_SECONDS = 60;
/** The virtual screen; windows larger than it still work, but input
 * reaches only the part on the screen. */
export const WIDTH = 2560;
export const HEIGHT = 1440;
/** Leaves the low numbers to real X servers. */
export const FIRST_DISPLAY = 20;
/** Downloads left by a killed agent are removed after this. */
export const STAGING_RETENTION_MS = 60 * 60_000;
/** Unpacked packages unused for this long are removed. */
export const VERSION_RETENTION_MS = 14 * 24 * 60 * 60_000;

export const linux = process.platform === 'linux';

/** run/gui.json. */
export interface State {
  display: number;
  pid?: number;
  bin?: string;
  /** The kind of the server pid; the GPU a GPU display draws with: its
   * render node, NVIDIA minor and UUID. */
  kind?: string;
  node?: string;
  minor?: number;
  gpu?: string;
}

export interface DisplayOptions {
  home: string;
  /** This host's directory of the instance, and its run directory. */
  host: string;
  run: string;
  /** The instance's terminal core's socket. */
  hcSocket: string;
  environ: () => Record<string, string>;
  logger: Logger;
  /** The GUI helper's path (placed on first use). */
  helper: () => Promise<string>;
  /** The installed GPU selection library, '' without one. */
  pickPath?: () => Promise<string>;
  /** Where X servers put their sockets and lock files (tests give their own). */
  xTmp?: string;
  gpu?: GPUPaths;
  /** PATH to look programs up in (tests give their own). */
  path?: string;
  /** Whether the machine is Linux (tests on other systems). */
  linux?: boolean;
  /** Current user's uid and passwd file (tests give their own). */
  uid?: number;
  passwd?: string;
}

/** A problem with the X11 socket directory (/tmp/.X11-unix) carrying both a
 * self-contained English message and structured details for localized UI hints. */
export class X11DirError extends Error {
  readonly detail: GUIErrorDetail;

  constructor(message: string, detail: GUIErrorDetail) {
    super(message);
    this.detail = detail;
  }
}

/** The GPU display a machine could run: Xwayland, the render node, whether
 * NVIDIA's driver runs it, and its minor. */
export interface GPUDisplay {
  bin: string;
  node: string;
  nvidia: boolean;
  minor?: number;
  uuid?: string;
}

export interface VGL {
  run: string;
  preload: string;
  gpu: boolean;
}
