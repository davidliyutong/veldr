/** Native application menu commands and disabled-item synchronization. */
export interface MenuPort {
  /** Whether the host provides an application menu command bridge. */
  readonly available: boolean;
  /** Whether this window may update disabled menu item state (main window only). */
  readonly canSetDisabled: boolean;
  /** Subscribes to commands triggered from the native application menu. */
  onCommand(fn: (command: string) => void): () => void;
  /** Tells the host which menu commands cannot run right now. */
  setDisabledCommands(commands: string[]): void;
}
