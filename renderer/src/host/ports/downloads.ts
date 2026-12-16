// Files the app's windows downloaded from machines, on this computer
// (contract/downloads.ts): where each was saved, shown in the system's file
// manager or opened. Absent outside the desktop app (nothing then knows
// where the browser saved a file).
import type { DownloadOpenResult, DownloadResumeResult, DownloadRevealResult, DownloadSaved } from '@workspace/desktop-contract';

export interface DownloadsPort {
  /** True when the host records where downloads were saved. */
  readonly available: boolean;
  /** The downloads of `ids` the host saw saved and still finds there. */
  saved(ids: string[]): Promise<DownloadSaved[]>;
  /** Shows a download in the system's file manager. */
  reveal(id: string): Promise<DownloadRevealResult>;
  /** Opens a download with its default application; a program is shown
   * instead, never run. */
  open(id: string): Promise<DownloadOpenResult>;
  /** Resumes an interrupted download in place through Electron's DownloadItem. */
  resume(id: string): Promise<DownloadResumeResult>;
}
