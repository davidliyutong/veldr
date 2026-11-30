import type { SwipeKey } from '../contract';

/** Embedded browser guest integration (currently Electron <webview> events;
 * Step 2 extends this port with native WebContentsView placement, navigation,
 * and DevTools commands). */
export interface BrowserHostPort {
  /** Whether the host supports embedded arbitrary-origin browser panes. */
  readonly available: boolean;
  /** True once the host uses native WebContentsView (Step 2 extension point). */
  readonly nativeView: boolean;
  /** Whether the host relays modifier key-up events from embedded browser guests. */
  readonly canTrackKeyUp: boolean;
  /** Subscribes to popup URLs requested by embedded browser guests. */
  onOpen(fn: (url: string) => void): () => void;
  /** Subscribes to swipe/push-to-talk modifier key releases inside browser guests. */
  onKeyUp(fn: (key: SwipeKey) => void): () => void;
}
