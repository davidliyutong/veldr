import type { DesktopPluginBridge, HostMode } from '@workspace/desktop-contract';
import type { BrowserHostPort } from './browser';
import type { CloseConfirmPort } from './closeConfirm';
import type { DiagnosticsPort } from './diagnostics';
import type { DownloadsPort } from './downloads';
import type { ForwardsPort, HubsPort, ProfilesPort } from './extensions';
import type { FileDropPort } from './fileDrop';
import type { FolderQueuePort } from './folderQueue';
import type { FullDiskAccessPort } from './fullDiskAccess';
import type { HapticsPort } from './haptics';
import type { MaterialPort } from './material';
import type { MenuPort } from './menu';
import type { NotificationsPort } from './notifications';
import type { SpeechPort } from './speech';
import type { VaultPort } from './vault';
import type { VscodeHostPort } from './vscode';
import type { WindowPort } from './window';

export type { BrowserHostPort } from './browser';
export type { CloseConfirmPort } from './closeConfirm';
export type { DiagnosticsPort } from './diagnostics';
export type { DownloadsPort } from './downloads';
export type { ForwardsPort, HubsPort, ProfilesPort } from './extensions';
export type { FileDropPort } from './fileDrop';
export type { FolderQueuePort } from './folderQueue';
export type { FullDiskAccessPort } from './fullDiskAccess';
export type { HapticsPort } from './haptics';
export type { MaterialPort } from './material';
export type { MenuPort } from './menu';
export type { NotificationsPort } from './notifications';
export { SPEECH_WS_PATH, type SpeechPort } from './speech';
export type { VaultPort, VaultVerifyUser } from './vault';
export type { VscodeHostPort } from './vscode';
export type { WindowPort } from './window';

/** Domain-split host adapter ports implemented by the desktop (Electron preload)
 * host. UI code accesses host services exclusively through these ports. */
export interface HostPorts {
  readonly plugin?: (id: string) => DesktopPluginBridge | undefined;
  readonly mode: HostMode;
  readonly menu: MenuPort;
  readonly closeConfirm: CloseConfirmPort;
  readonly window: WindowPort;
  readonly notifications: NotificationsPort;
  readonly material: MaterialPort;
  readonly haptics: HapticsPort;
  readonly fileDrop: FileDropPort;
  readonly folderQueue: FolderQueuePort;
  readonly fullDiskAccess: FullDiskAccessPort;
  readonly vault: VaultPort;
  readonly speech: SpeechPort;
  /** Embedded browser pane host integration (native WebContentsView on desktop). */
  readonly browser: BrowserHostPort;
  /** Desktop browser identity partitions & Web Apps whitelist management. */
  readonly profiles: ProfilesPort;
  /** Isolated-origin VS Code WebContentsView host integration (desktop). */
  readonly vscode: VscodeHostPort;
  /** Paired remote Hubs management & switching (desktop main window). */
  readonly hubs: HubsPort;
  /** Step 3 extension point: host-managed loopback port forwarding (remote mode). */
  readonly forwards: ForwardsPort;
  /** Where downloads were saved on this computer, shown or opened (desktop). */
  readonly downloads: DownloadsPort;
  /** Bounded desktop shell diagnostics (available even when hub is offline). */
  readonly diagnostics: DiagnosticsPort;
}
