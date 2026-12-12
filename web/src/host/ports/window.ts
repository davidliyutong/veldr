import type { DesktopPresenceState, DesktopTitlebar, OpenTabWindowOptions, ProcessUsage } from '../contract';

/** Window chrome, detached secondary tab windows, zoom, process metrics, and desktop presence. */
export interface WindowPort {
  /** True when this page is a detached secondary tab window rather than the main window. */
  readonly detached: boolean;
  /** Whether the host supports native secondary tab windows (tear-off tabs). */
  readonly canOpenTab: boolean;
  /** Whether the host applies the application zoom setting (desktop only). */
  readonly canZoom: boolean;
  /** Whether the host reports Electron app process usage metrics. */
  readonly canSampleMetrics: boolean;
  /** Whether the host pushes OS/sub-view desktop presence snapshots. */
  readonly canTrackPresence: boolean;
  /** Integrated native titlebar metadata and fullscreen observer (macOS main window). */
  readonly titlebar?: DesktopTitlebar;
  /** Opens or focuses a standalone detached tab window. */
  openTab(opts: OpenTabWindowOptions): Promise<boolean>;
  /** Brings the main window forward (e.g. when docking a detached tab back). */
  focusMain(): void;
  /** Reports whether screen coordinate (screenX, screenY) lies inside the main window. */
  isOverMain(screenX: number, screenY: number): Promise<boolean>;
  /** Samples the desktop app's process usage, or undefined when unavailable. */
  metrics(): Promise<ProcessUsage[] | undefined>;
  /** Subscribes to OS/shell desktop presence updates (idle time, window/subview focus, screen lock). */
  onPresence(fn: (state: DesktopPresenceState) => void): () => void;
}
