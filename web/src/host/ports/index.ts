import type { HostMode } from '../contract';
import type { BrowserHostPort } from './browser';
import type { CloseConfirmPort } from './closeConfirm';
import type { ForwardsPort, ProfilesPort } from './extensions';
import type { FileDropPort } from './fileDrop';
import type { FolderQueuePort } from './folderQueue';
import type { FullDiskAccessPort } from './fullDiskAccess';
import type { HapticsPort } from './haptics';
import type { MaterialPort } from './material';
import type { MenuPort } from './menu';
import type { NotificationsPort } from './notifications';
import type { SpeechPort } from './speech';
import type { VaultPort } from './vault';
import type { WindowPort } from './window';

export type { BrowserHostPort } from './browser';
export type { CloseConfirmPort } from './closeConfirm';
export type { ForwardsPort, ProfilesPort } from './extensions';
export type { FileDropPort } from './fileDrop';
export type { FolderQueuePort } from './folderQueue';
export type { FullDiskAccessPort } from './fullDiskAccess';
export type { HapticsPort } from './haptics';
export type { MaterialPort } from './material';
export type { MenuPort } from './menu';
export type { NotificationsPort } from './notifications';
export { SPEECH_WS_PATH, type SpeechPort } from './speech';
export type { VaultPort, VaultVerifyUser } from './vault';
export type { WindowPort } from './window';

export type HostKind = 'desktop' | 'browser';

/** Domain-split host adapter ports implemented by desktop (Electron preload)
 * and browser hosts. UI code accesses host services exclusively through these
 * ports. */
export interface HostPorts {
  readonly kind: HostKind;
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
  /** Embedded browser pane host integration (extended in Step 2 with native views). */
  readonly browser: BrowserHostPort;
  /** Step 2 extension point: browser identity pools & desktop Web Apps. */
  readonly profiles: ProfilesPort;
  /** Step 2 / Step 3 extension point: host-managed loopback port forwarding. */
  readonly forwards: ForwardsPort;
}
