import type { HostMode } from '@workspace/desktop-contract';
import type { HostPorts } from './ports';

/** Capability availability snapshot derived from the active host adapter ports.
 * UI code consults hostCaps() to decide which host-backed controls and surfaces
 * to render. */
export interface HostCaps {
  /** Active hub mode ('local' integrated hub vs 'remote' hub). */
  readonly mode: HostMode;
  /** True when this window is a detached secondary tab window. */
  readonly detached: boolean;
  readonly menu: boolean;
  readonly closeConfirm: boolean;
  readonly windows: boolean;
  readonly titlebar: boolean;
  readonly zoom: boolean;
  readonly metrics: boolean;
  readonly notifications: boolean;
  readonly badge: boolean;
  readonly material: boolean;
  readonly haptics: boolean;
  readonly fileDrop: boolean;
  readonly folderQueue: boolean;
  readonly fullDiskAccess: boolean;
  readonly vaultVerify: boolean;
  readonly speech: boolean;
  readonly browser: boolean;
  readonly nativeBrowser: boolean;
  readonly browserKeyUp: boolean;
  readonly webApps: boolean;
  readonly profiles: boolean;
  readonly isolatedVscode: boolean;
  readonly hubs: boolean;
  readonly forwards: boolean;
  /** Downloads can be shown in the file manager and opened. */
  readonly downloads: boolean;
  /** Desktop shell diagnostics ring buffer is available. */
  readonly diagnostics: boolean;
}

/** Computes a capability snapshot from a HostPorts implementation. */
export function capsOf(ports: HostPorts): HostCaps {
  return {
    mode: ports.mode,
    detached: ports.window.detached,
    menu: ports.menu.available,
    closeConfirm: ports.closeConfirm.available,
    windows: ports.window.canOpenTab,
    titlebar: Boolean(ports.window.titlebar),
    zoom: ports.window.canZoom,
    metrics: ports.window.canSampleMetrics,
    notifications: ports.notifications.available,
    badge: ports.notifications.canSetBadge,
    material: ports.material.available,
    haptics: ports.haptics.available,
    fileDrop: ports.fileDrop.available,
    folderQueue: ports.folderQueue.available,
    fullDiskAccess: ports.fullDiskAccess.available,
    vaultVerify: ports.vault.available,
    speech: ports.speech.available,
    browser: ports.browser.available,
    nativeBrowser: ports.browser.nativeView,
    browserKeyUp: ports.browser.canTrackKeyUp,
    webApps: ports.profiles.available,
    profiles: ports.profiles.available,
    isolatedVscode: ports.vscode.available,
    hubs: ports.hubs.available,
    forwards: ports.forwards.available,
    downloads: ports.downloads.available,
    diagnostics: ports.diagnostics.available,
  };
}
