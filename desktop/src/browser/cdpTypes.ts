// Shared constants, types, errors, and action normalization for CDP browser automation.
import type { BrowserHostAutomationEvent, BrowserWebContentsLike, TrackedBrowserViewHandle, TrackedBrowserViewSummary } from './hostTypes';

export const CDP_PROTOCOL_VERSION = '1.3';
export const CDP_ISOLATED_WORLD_NAME = 'collab-cdp-isolated';
export const DEFAULT_CDP_ACTION_TIMEOUT_MS = 15_000;
export const MAX_CDP_ACTION_TIMEOUT_MS = 30_000;
export const MAX_CDP_WAIT_TIMEOUT_MS = 30_000;
export const DEFAULT_CDP_WAIT_TIMEOUT_MS = 10_000;
export const DEFAULT_CDP_WAIT_POLL_MS = 100;
export const MAX_TYPE_BYTES = 16 * 1024;
export const MAX_SELECTOR_LEN = 512;
export const MAX_SCROLL_DELTA = 10_000;
export const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_SNAPSHOT_TEXT_BYTES = 32 * 1024;

export const CDP_ACTIONS = ['navigate', 'snapshot', 'click', 'type', 'press_key', 'scroll', 'wait_for_selector', 'screenshot'] as const;

export type CdpActionName = (typeof CDP_ACTIONS)[number];
export type CdpActionInputName = CdpActionName | 'pressKey' | 'waitForSelector';

export type CdpErrorCode =
  | 'unavailable'
  | 'unsupported'
  | 'user_takeover'
  | 'not_found'
  | 'invalid_url'
  | 'invalid_params'
  | 'view_busy'
  | 'timeout'
  | 'debugger_attach_failed'
  | 'screenshot_too_large'
  | 'action_failed';

export type TakeoverReason = 'user_input' | 'explicit' | 'devtools';

export interface CdpTakeoverState {
  readonly viewId: string;
  readonly takenOver: boolean;
  readonly reason?: TakeoverReason;
  readonly takenOverAt?: number;
}

export interface CdpTakeoverStatusResult {
  status: 'ok' | 'unavailable';
  code?: 'not_found' | 'unavailable';
  viewId: string;
  takenOver: boolean;
  reason?: TakeoverReason;
  takenOverAt?: number;
  activeAction?: CdpActionName;
}

export interface CdpTakeoverEvent {
  kind: 'user_takeover' | 'takeover_cleared' | 'view_closed';
  viewId: string;
  reason?: TakeoverReason | 'reauthorized' | 'destroyed';
  at: number;
}

export interface CdpActionResult {
  status: 'ok' | 'user_takeover' | 'error';
  code?: CdpErrorCode;
  message?: string;
  viewId: string;
  action: CdpActionName;
  data?: Record<string, unknown>;
}

export interface BrowserCdpHostLike {
  listViews(): TrackedBrowserViewSummary[];
  getTrackedView(viewId: string): TrackedBrowserViewHandle | undefined;
  onAutomationEvent(listener: (ev: BrowserHostAutomationEvent) => void): () => void;
  setAutomationActive?(viewId: string, active: boolean): void;
}

export interface BrowserCdpControllerOptions {
  host: BrowserCdpHostLike;
  /** The app's own Hub origin (strictly refused by `safeWebUrl`). */
  origin: string;
  now?: () => number;
  actionTimeoutMs?: number;
  waitPollIntervalMs?: number;
}

/** Normalizes camelCase desktop names (`pressKey`, `waitForSelector`) and
 * snake_case MCP names (`press_key`, `wait_for_selector`) into canonical form. */
export function normalizeCdpAction(raw: string): CdpActionName | undefined {
  if (raw === 'pressKey') return 'press_key';
  if (raw === 'waitForSelector') return 'wait_for_selector';
  return (CDP_ACTIONS as readonly string[]).includes(raw) ? (raw as CdpActionName) : undefined;
}

export class TakeoverAbortError extends Error {
  readonly code = 'user_takeover' as const;
  constructor(
    readonly viewId: string,
    readonly reason: TakeoverReason,
  ) {
    super(`user took control of browser view ${viewId} (${reason})`);
  }
}

export class CdpOpError extends Error {
  constructor(
    readonly code: CdpErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export type SyntheticInputKind = 'mouseDown' | 'mouseUp' | 'mouseWheel' | 'keyDown' | 'keyUp' | 'char';

export interface ActiveCdpOp {
  readonly viewId: string;
  readonly action: CdpActionName;
  readonly wc: BrowserWebContentsLike;
  readonly abortController: AbortController;
  readonly expectedSynthetic: Map<SyntheticInputKind, number>;
  expectedSyntheticKey?: string;
  frameId?: string;
  isolatedContextId?: number;
}

export const USER_POINTER_EVENTS = new Set([
  'mouseDown',
  'mouseUp',
  'mouseWheel',
  'contextMenu',
  'gestureTapDown',
  'gestureScrollBegin',
  'touchStart',
]);

export const USER_KEY_EVENTS = new Set(['keyDown', 'rawKeyDown', 'char']);
