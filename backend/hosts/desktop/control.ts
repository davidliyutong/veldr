// Control-channel wire types between the desktop shell's main process and the
// built-in hub process (and remote hubs' browser control channel over hublink):
// startup config, hub <-> desktop RPC envelopes, and `desktopControlOverChannel`.
//
// Zero Node APIs: imported directly by both the hub (`backend/`) and the
// desktop shell (`desktop/`).
import type { DesktopRpcEvent, DesktopRpcRequest, DesktopRpcResponse } from '../../kernel/desktop-control';
export * from '../../kernel/desktop-control';
import type { ChannelHead, RequestHead } from '../../shared/proto/hublink/bridgewire';

/** What the hub of the desktop app is started with: what the command
 * line's hub gets as flags, and what the app holds for it. */
export interface HubStart {
  /** The hub's instance (`desktop`, or a development one): its ssh
   * control directory. */
  instance: string;
  /** The namespace of the machines' nodes, whose data directory on this
   * host holds the hub's files (settings, machines, vault, database),
   * shared with every hub of the namespace. */
  nodeInstance: string;
  /** Connects the local machine only (development instances). */
  localMachineOnly: boolean;
  /** The app's origin, https://<slug>.localhost: the one origin the
   * hub's guard allows besides its own. */
  origin: string;
  /** The key with which the shell signs the user's answers to the
   * system's prompts (the vault's desktop proofs). */
  verifyKey: string;
  /** Optional directory override for payloads (development / tests); a
   * compiled hub reads its embedded archive by default. */
  payload?: string;
  /** Directory of Stage 1 machine archives and SHA256SUMS. */
  agentDir?: string;
  /** Directories with code-server releases and extensions (offline). */
  seedDirs?: string[];
  /** Optional directory containing Hub-only native AI runtime executables. */
  aiRuntimeDir?: string;
}

/** The main process's messages to the hub; request and channel carry a
 * bridged stream port. */
export type ToHub =
  | ToSupervisor
  | { t: 'start'; start: HubStart }
  | { t: 'request'; head: RequestHead }
  | { t: 'channel'; head: ChannelHead }
  | { t: 'rpc_res'; res: DesktopRpcResponse }
  | { t: 'rpc_event'; event: DesktopRpcEvent };

export type ToSupervisor = { t: 'workspace'; details?: boolean } | { t: 'restartWorkspace'; generation: number } | { t: 'stop' };

/** The hub process's: started, or why not, plus hub->desktop RPC calls. */
export type { WorkspaceReport } from '../../shared/host/report.ts';
import type { WorkspaceReport } from '../../shared/host/report.ts';
export type FromSupervisor =
  { t: 'workspaceBusy' } | { t: 'workspacePaused'; generation: number } | { t: 'workspace'; report: WorkspaceReport };

export type FromHub = FromSupervisor | { t: 'ready' } | { t: 'failed'; message: string } | { t: 'rpc'; req: DesktopRpcRequest };
