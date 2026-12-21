import type { OpenedFolders } from '@workspace/desktop-contract';

/** Folders opened with the application (macOS Dock icon drops, Linux Open With).
 * Available only in the desktop app's main window in integrated (local) mode. */
export interface FolderQueuePort {
  /** Whether the host queues OS-opened folders for workspace creation. */
  readonly available: boolean;
  /** Subscribes to batches of folders opened with the app (including launch-time drops). */
  onOpenFolders(fn: (opened: OpenedFolders) => void): () => void;
}
