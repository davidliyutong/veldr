/** macOS Full Disk Access helpers (System Settings, Finder reveal, app relaunch).
 * Available only in the desktop app's main window on macOS in local mode. */
export interface FullDiskAccessPort {
  /** Whether Full Disk Access system helpers are available on this host. */
  readonly available: boolean;
  /** Opens System Settings at Privacy & Security > Full Disk Access. */
  openFullDiskAccess(): void;
  /** Reveals the local terminal core's program in Finder: the veldr-holder of
   * the node's own core, or herdr-core. */
  revealTerminalCore(kind: 'internal' | 'herdr-core'): void;
  /** Quits and relaunches the desktop app so new grants apply. */
  relaunch(): void;
}
