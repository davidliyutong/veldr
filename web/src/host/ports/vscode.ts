import type { ViewRect, VscodeOpenArgs, VscodeReparentArgs, VscodeViewCrash, VscodeViewFocus } from '../contract';

/** Isolated-origin VS Code pane host port (a WebContentsView per hub and
 * machine; `available: false` in a window without it, which shows no VS
 * Code pane). */
export interface VscodeHostPort {
  /** True when VS Code panes run in isolated-origin native WebContentsViews. */
  readonly available: boolean;
  /** Registers a VS Code WebContentsView bound to `(hubId, machineId)` (lazily created on first show). */
  open(opts: VscodeOpenArgs): Promise<boolean>;
  /** Positions a VS Code view in CSS pixels relative to the window viewport; `null` hides it. */
  place(viewId: string, rect: ViewRect | null): void;
  /** Destroys a VS Code view immediately. */
  destroy(viewId: string): void;
  /** Moves keyboard focus into a visible VS Code view. */
  focus(viewId: string): void;
  /** Moves an existing VS Code view into another app window without reloading. */
  reparent(args: VscodeReparentArgs): Promise<boolean>;
  /** Subscribes to main-process focus reports for isolated VS Code views (for bridge window matching). */
  onFocus(fn: (focus: VscodeViewFocus) => void): () => void;
  /** Subscribes to main-process renderer crash / main-frame load failure reports. */
  onCrash(fn: (crash: VscodeViewCrash) => void): () => void;
}
