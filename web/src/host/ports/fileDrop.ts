/** Resolving dropped or picked OS File objects to paths on the local computer.
 * Available only in the desktop app's integrated (local) mode; in remote mode
 * and in browsers, dropped files always upload instead. */
export interface FileDropPort {
  /** Whether the host can resolve local disk paths for dropped File handles. */
  readonly available: boolean;
  /** Returns the file's path on disk, or '' when unavailable or synthetic. */
  pathForFile(file: File): string;
}
