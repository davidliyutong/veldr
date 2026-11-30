// Desktop CDP browser automation controller (PLAN.md §10):
//   - Attaches `webContents.debugger.attach('1.3')` on demand per operation and
//     ALWAYS detaches cleanly on completion, timeout, error, view teardown, or
//     user takeover (never left attached while idle).
//   - Operates ONLY on WebContentsViews owned/tracked by BrowserHost, enforcing
//     `safeWebUrl` (http(s) only, never Hub origins, never granting port forwards).
//   - Supported structured actions: navigate, snapshot, click, type, press_key
//     (pressKey), scroll, wait_for_selector (waitForSelector), screenshot.
//   - Immediate user takeover at ANY time: real user pointer/keyboard input on
//     a controlled view OR explicit `takeOver(viewId)` immediately aborts any
//     in-flight CDP op (`user_takeover`), detaches `webContents.debugger`,
//     locks out further agent automation on that view until `reauthorize(viewId)`,
//     and emits a takeover event.
import type {
  BrowserHostAutomationEvent,
  BrowserWebContentsLike,
  TrackedBrowserViewHandle,
  TrackedBrowserViewSummary,
} from './browserHost';
import {
  MAX_EXTRACTED_ELEMENTS,
  MAX_EXTRACTED_LABEL_CHARS,
  MAX_EXTRACTED_TITLE_CHARS,
  sanitizeExtractedText,
  sanitizeExtractedUrl,
} from './browserExtractor';
import { safeWebUrl } from './policy';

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

class TakeoverAbortError extends Error {
  readonly code = 'user_takeover' as const;
  constructor(
    readonly viewId: string,
    readonly reason: TakeoverReason,
  ) {
    super(`user took control of browser view ${viewId} (${reason})`);
  }
}

class CdpOpError extends Error {
  constructor(
    readonly code: CdpErrorCode,
    message: string,
  ) {
    super(message);
  }
}

type SyntheticInputKind = 'mouseDown' | 'mouseUp' | 'mouseWheel' | 'keyDown' | 'keyUp' | 'char';

interface ActiveCdpOp {
  readonly viewId: string;
  readonly action: CdpActionName;
  readonly wc: BrowserWebContentsLike;
  readonly abortController: AbortController;
  readonly expectedSynthetic: Map<SyntheticInputKind, number>;
  expectedSyntheticKey?: string;
  frameId?: string;
  isolatedContextId?: number;
}

const USER_POINTER_EVENTS = new Set([
  'mouseDown',
  'mouseUp',
  'mouseWheel',
  'contextMenu',
  'gestureTapDown',
  'gestureScrollBegin',
  'touchStart',
]);

const USER_KEY_EVENTS = new Set(['keyDown', 'rawKeyDown', 'char']);

const MODIFIER_BITS: Record<string, number> = {
  Alt: 1,
  Control: 2,
  Meta: 4,
  Shift: 8,
};

interface KeyDef {
  key: string;
  code: string;
  keyCode: number;
  text?: string;
}

const NAMED_KEYS: Record<string, KeyDef> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  F1: { key: 'F1', code: 'F1', keyCode: 112 },
  F2: { key: 'F2', code: 'F2', keyCode: 113 },
  F3: { key: 'F3', code: 'F3', keyCode: 114 },
  F4: { key: 'F4', code: 'F4', keyCode: 115 },
  F5: { key: 'F5', code: 'F5', keyCode: 116 },
  F6: { key: 'F6', code: 'F6', keyCode: 117 },
  F7: { key: 'F7', code: 'F7', keyCode: 118 },
  F8: { key: 'F8', code: 'F8', keyCode: 119 },
  F9: { key: 'F9', code: 'F9', keyCode: 120 },
  F10: { key: 'F10', code: 'F10', keyCode: 121 },
  F11: { key: 'F11', code: 'F11', keyCode: 122 },
  F12: { key: 'F12', code: 'F12', keyCode: 123 },
};

function resolveKeyDef(rawKey: string): KeyDef | undefined {
  if (!rawKey || rawKey.length > 32) return undefined;
  if (rawKey in NAMED_KEYS) return NAMED_KEYS[rawKey];
  if (rawKey.length === 1 && !/[\x00-\x1f\x7f]/.test(rawKey)) {
    const ch = rawKey;
    const upper = ch.toUpperCase();
    const isLetter = /^[A-Z]$/.test(upper);
    const isDigit = /^[0-9]$/.test(ch);
    const code = isLetter ? `Key${upper}` : isDigit ? `Digit${ch}` : '';
    return { key: ch, code, keyCode: upper.charCodeAt(0), text: ch };
  }
  return undefined;
}

/** Fixed read-only isolated-world snapshot script: collects visible interactive
 * elements with deterministic `e1..eN` refs and CSS selectors while strictly
 * excluding form input values, checked states, passwords, hidden inputs,
 * hidden DOM, cookies, and web storage. */
const CDP_SNAPSHOT_SCRIPT = `(() => {
  'use strict';
  const MAX_ELEMENTS = ${MAX_EXTRACTED_ELEMENTS};
  const MAX_TEXT = ${MAX_SNAPSHOT_TEXT_BYTES};
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'META', 'LINK', 'HEAD', 'TITLE', 'IFRAME', 'OBJECT', 'EMBED']);
  const FORM_TAGS = new Set(['INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'OPTGROUP', 'DATALIST', 'OUTPUT']);
  const INTERACTIVE_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT', 'SUMMARY']);
  const INTERACTIVE_ROLES = new Set(['button', 'link', 'tab', 'menuitem', 'checkbox', 'radio', 'switch', 'textbox', 'combobox', 'searchbox']);

  const isHidden = (el) => {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const tag = String(cur.tagName || '').toUpperCase();
      if (SKIP_TAGS.has(tag)) return true;
      if (cur.hasAttribute && (cur.hasAttribute('hidden') || cur.hasAttribute('inert'))) return true;
      if (cur.getAttribute && String(cur.getAttribute('aria-hidden') || '').toLowerCase() === 'true') return true;
      if (tag === 'INPUT') {
        const t = String((cur.getAttribute && cur.getAttribute('type')) || 'text').toLowerCase();
        if (t === 'hidden' || t === 'password') return true;
      }
      if (cur.style && (cur.style.display === 'none' || cur.style.visibility === 'hidden' || cur.style.visibility === 'collapse')) return true;
      if (typeof getComputedStyle === 'function') {
        try {
          const cs = getComputedStyle(cur);
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return true;
        } catch {}
      }
      cur = cur.parentElement;
    }
    return false;
  };

  const cssEscape = (s) => String(s).replace(/([^A-Za-z0-9_-])/g, '\\\\$1');
  const buildSelector = (el) => {
    const id = el.getAttribute && el.getAttribute('id');
    if (id && /^[A-Za-z][A-Za-z0-9_:-]{0,63}$/.test(id)) return '#' + cssEscape(id);
    const parts = [];
    let cur = el;
    let depth = 0;
    while (cur && cur.nodeType === 1 && depth < 6) {
      const tag = String(cur.tagName || '').toLowerCase();
      if (!tag || tag === 'html' || tag === 'body') break;
      let seg = tag;
      if (cur.parentElement && cur.parentElement.children) {
        const sibs = Array.from(cur.parentElement.children).filter((c) => c.tagName === cur.tagName);
        if (sibs.length > 1) seg += ':nth-of-type(' + (sibs.indexOf(cur) + 1) + ')';
      }
      parts.unshift(seg);
      cur = cur.parentElement;
      depth++;
    }
    return parts.join(' > ') || String(el.tagName || '').toLowerCase();
  };

  const visibleText = (node, cap) => {
    const out = [];
    let n = 0;
    const walk = (cur) => {
      if (!cur || n >= cap) return;
      if (cur.nodeType === 3) {
        const s = String(cur.nodeValue || '').replace(/\\s+/g, ' ');
        if (s.trim()) { out.push(s); n += s.length; }
        return;
      }
      if (cur.nodeType !== 1) return;
      const tag = String(cur.tagName || '').toUpperCase();
      if (FORM_TAGS.has(tag) || isHidden(cur)) return;
      for (const ch of (cur.childNodes || [])) walk(ch);
    };
    walk(node);
    return out.join(' ').replace(/\\s+/g, ' ').trim();
  };

  const elements = [];
  const root = document.body || document.documentElement;
  if (root) {
    const walk = (el) => {
      if (!el || el.nodeType !== 1 || elements.length >= MAX_ELEMENTS) return;
      if (isHidden(el)) return;
      const tag = String(el.tagName || '').toUpperCase();
      const role = String((el.getAttribute && el.getAttribute('role')) || '').toLowerCase();
      if (INTERACTIVE_TAGS.has(tag) || INTERACTIVE_ROLES.has(role)) {
        const ref = 'e' + (elements.length + 1);
        const type = tag === 'INPUT' || tag === 'BUTTON' ? String((el.getAttribute && el.getAttribute('type')) || (tag === 'INPUT' ? 'text' : '')).toLowerCase() : '';
        const name = FORM_TAGS.has(tag)
          ? String((el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('title') || el.getAttribute('name'))) || '').trim()
          : String((el.getAttribute && el.getAttribute('aria-label')) || visibleText(el, 200) || '').trim();
        const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
        elements.push({
          ref,
          tag: tag.toLowerCase(),
          ...(role ? { role } : {}),
          ...(type ? { type } : {}),
          ...(name ? { name: name.slice(0, 200) } : {}),
          selector: buildSelector(el),
          ...(rect ? { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), width: Math.round(rect.width), height: Math.round(rect.height) } : {}),
          ...(el.disabled === true || (el.hasAttribute && el.hasAttribute('disabled')) ? { disabled: true } : {}),
        });
      }
      if (FORM_TAGS.has(tag)) return;
      for (const ch of (el.children || [])) walk(ch);
    };
    walk(root);
  }
  return {
    url: typeof location !== 'undefined' ? String(location.href || '') : '',
    title: typeof document !== 'undefined' ? String(document.title || '') : '',
    text: root ? visibleText(root, MAX_TEXT) : '',
    elements,
  };
})()`;

function buildLocateElementScript(selector: string, focusOnly: boolean, selectAll = false): string {
  const escaped = JSON.stringify(selector);
  return `(() => {
    'use strict';
    const el = document.querySelector(${escaped});
    if (!el) return { ok: false, error: 'selector_not_found' };
    if (el.hasAttribute && (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true')) {
      return { ok: false, error: 'element_hidden' };
    }
    if (typeof getComputedStyle === 'function') {
      const cs = getComputedStyle(el);
      if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) {
        return { ok: false, error: 'element_hidden' };
      }
    }
    if (typeof el.scrollIntoView === 'function') {
      try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch {}
    }
    if (${focusOnly ? 'true' : 'false'} && typeof el.focus === 'function') {
      el.focus();
    }
    if (${selectAll ? 'true' : 'false'} && typeof el.select === 'function') {
      try { el.select(); } catch {}
    }
    const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { left: 0, top: 0, width: 1, height: 1 };
    return {
      ok: true,
      x: Math.round(r.left + r.width / 2),
      y: Math.round(r.top + r.height / 2),
      width: Math.round(r.width),
      height: Math.round(r.height),
    };
  })()`;
}

function buildCheckSelectorScript(selector: string, requireVisible: boolean): string {
  const escaped = JSON.stringify(selector);
  return `(() => {
    'use strict';
    const el = document.querySelector(${escaped});
    if (!el) return { found: false };
    if (!${requireVisible ? 'true' : 'false'}) return { found: true };
    let cur = el;
    while (cur && cur.nodeType === 1) {
      if (cur.hasAttribute && (cur.hasAttribute('hidden') || cur.getAttribute('aria-hidden') === 'true')) return { found: false };
      if (typeof getComputedStyle === 'function') {
        const cs = getComputedStyle(cur);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse')) return { found: false };
      }
      cur = cur.parentElement;
    }
    const r = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : { width: 1, height: 1 };
    return { found: r.width > 0 && r.height > 0 };
  })()`;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error('aborted'));
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    t.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function decodedBase64Bytes(b64: string): number {
  const clean = b64.replace(/\s+/g, '');
  if (!clean) return 0;
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - pad);
}

/** Manages on-demand CDP 1.3 automation and immediate user takeover across
 * BrowserHost-owned WebContentsViews. */
export class BrowserCdpController {
  private readonly now: () => number;
  private readonly defaultActionTimeoutMs: number;
  private readonly waitPollIntervalMs: number;
  private readonly activeOps = new Map<string, ActiveCdpOp>();
  /** Views currently unfreezing/starting an `act()` call (prevents concurrent race before `activeOps` is registered). */
  private readonly startingOps = new Set<string>();
  private readonly takenOver = new Map<string, CdpTakeoverState>();
  /** Views that have been operated by an agent (or explicitly re-authorized), so
   * subsequent real user pointer/keyboard input triggers immediate takeover. */
  private readonly agentControlledViews = new Set<string>();
  /** Last snapshot `ref -> selector` table per viewId (cleared on navigate/takeover/close). */
  private readonly snapshotRefs = new Map<string, Map<string, string>>();
  private readonly eventListeners = new Set<(ev: CdpTakeoverEvent) => void>();
  private readonly unsubHost: () => void;

  constructor(private readonly opts: BrowserCdpControllerOptions) {
    this.now = opts.now ?? Date.now;
    this.defaultActionTimeoutMs = Math.min(MAX_CDP_ACTION_TIMEOUT_MS, Math.max(200, opts.actionTimeoutMs ?? DEFAULT_CDP_ACTION_TIMEOUT_MS));
    this.waitPollIntervalMs = Math.max(5, opts.waitPollIntervalMs ?? DEFAULT_CDP_WAIT_POLL_MS);
    this.unsubHost = opts.host.onAutomationEvent((ev) => this.handleHostEvent(ev));
  }

  /** Subscribes to takeover, re-authorization, and view-close events. */
  onEvent(listener: (ev: CdpTakeoverEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emitEvent(ev: CdpTakeoverEvent): void {
    for (const fn of [...this.eventListeners]) {
      try {
        fn(ev);
      } catch {
        // listener errors never disrupt takeover enforcement
      }
    }
  }

  private handleHostEvent(ev: BrowserHostAutomationEvent): void {
    if (ev.kind === 'view_destroyed') {
      this.startingOps.delete(ev.viewId);
      const active = this.activeOps.get(ev.viewId);
      if (active) {
        this.activeOps.delete(ev.viewId);
        active.abortController.abort(new CdpOpError('not_found', 'browser view was closed'));
        this.detachSafely(active.wc);
        this.opts.host.setAutomationActive?.(ev.viewId, false);
      }
      const hadState = this.takenOver.delete(ev.viewId) || this.agentControlledViews.delete(ev.viewId);
      this.snapshotRefs.delete(ev.viewId);
      if (hadState || active) {
        this.emitEvent({ kind: 'view_closed', viewId: ev.viewId, reason: 'destroyed', at: this.now() });
      }
      return;
    }

    if (ev.kind === 'devtools_opened') {
      if (this.activeOps.has(ev.viewId) || this.startingOps.has(ev.viewId) || this.agentControlledViews.has(ev.viewId)) {
        this.takeOver(ev.viewId, 'devtools');
      }
      return;
    }

    if (ev.kind === 'before_input') {
      if (!USER_KEY_EVENTS.has(ev.inputType)) return;
      const syntheticKind: SyntheticInputKind = ev.inputType === 'char' ? 'char' : 'keyDown';
      if (this.consumeExpectedSynthetic(ev.viewId, syntheticKind, ev.key)) return;
      if (this.activeOps.has(ev.viewId) || this.startingOps.has(ev.viewId) || this.agentControlledViews.has(ev.viewId)) {
        this.takeOver(ev.viewId, 'user_input');
      }
      return;
    }

    if (ev.kind === 'input_event') {
      if (!USER_POINTER_EVENTS.has(ev.inputType)) return;
      const syntheticKind =
        ev.inputType === 'mouseDown' || ev.inputType === 'mouseUp' || ev.inputType === 'mouseWheel'
          ? (ev.inputType as SyntheticInputKind)
          : undefined;
      if (syntheticKind && this.consumeExpectedSynthetic(ev.viewId, syntheticKind)) return;
      if (this.activeOps.has(ev.viewId) || this.startingOps.has(ev.viewId) || this.agentControlledViews.has(ev.viewId)) {
        this.takeOver(ev.viewId, 'user_input');
      }
    }
  }

  private expectSynthetic(op: ActiveCdpOp, kind: SyntheticInputKind, count = 1): void {
    op.expectedSynthetic.set(kind, (op.expectedSynthetic.get(kind) ?? 0) + count);
  }

  private clearSynthetic(op: ActiveCdpOp, kind: SyntheticInputKind): void {
    op.expectedSynthetic.delete(kind);
  }

  private consumeExpectedSynthetic(viewId: string, kind: SyntheticInputKind, key?: string): boolean {
    const op = this.activeOps.get(viewId);
    if (!op) return false;
    const remaining = op.expectedSynthetic.get(kind) ?? 0;
    if (remaining <= 0) return false;
    if (kind === 'keyDown' && op.expectedSyntheticKey !== undefined && key !== op.expectedSyntheticKey) {
      return false;
    }
    if (remaining === 1) op.expectedSynthetic.delete(kind);
    else op.expectedSynthetic.set(kind, remaining - 1);
    return true;
  }

  private detachSafely(wc: BrowserWebContentsLike | undefined): void {
    if (!wc) return;
    try {
      if (!wc.isDestroyed() && wc.debugger.isAttached()) {
        wc.debugger.detach();
      }
    } catch {
      // already detached or destroyed
    }
  }

  /** Immediately gives control of `viewId` to the user:
   *  1. Aborts any in-flight agent CDP operation (`error: 'user_takeover'`),
   *  2. Detaches `webContents.debugger` immediately,
   *  3. Locks out further agent automation on `viewId` until `reauthorize(viewId)`,
   *  4. Emits a `user_takeover` event. */
  takeOver(viewId: string, reason: TakeoverReason = 'explicit'): CdpTakeoverState {
    const at = this.now();
    const existing = this.takenOver.get(viewId);
    const state: CdpTakeoverState = existing ?? { viewId, takenOver: true, reason, takenOverAt: at };
    this.takenOver.set(viewId, state);
    this.snapshotRefs.delete(viewId);

    const active = this.activeOps.get(viewId);
    if (active) {
      this.activeOps.delete(viewId);
      active.abortController.abort(new TakeoverAbortError(viewId, reason));
      this.detachSafely(active.wc);
      this.opts.host.setAutomationActive?.(viewId, false);
    } else {
      const tracked = this.opts.host.getTrackedView(viewId);
      this.detachSafely(tracked?.webContents);
    }

    if (!existing || active) {
      this.emitEvent({ kind: 'user_takeover', viewId, reason, at });
    }
    return state;
  }

  /** Clears a user-takeover lockout after explicit user re-authorization. */
  reauthorize(viewId: string): CdpTakeoverStatusResult {
    const tracked = this.opts.host.getTrackedView(viewId);
    if (!tracked) {
      const lock = this.takenOver.get(viewId);
      return {
        status: 'unavailable',
        code: 'not_found',
        viewId,
        takenOver: Boolean(lock?.takenOver),
        ...(lock?.reason ? { reason: lock.reason } : {}),
        ...(lock?.takenOverAt !== undefined ? { takenOverAt: lock.takenOverAt } : {}),
      };
    }
    const wasLocked = this.takenOver.delete(viewId);
    if (wasLocked) {
      this.emitEvent({ kind: 'takeover_cleared', viewId, reason: 'reauthorized', at: this.now() });
    }
    return {
      status: 'ok',
      viewId,
      takenOver: false,
      ...(this.activeOps.get(viewId) ? { activeAction: this.activeOps.get(viewId)!.action } : {}),
    };
  }

  /** Returns the current takeover & active-automation status of `viewId`. */
  takeoverStatus(viewId: string): CdpTakeoverStatusResult {
    const tracked = this.opts.host.getTrackedView(viewId);
    const lock = this.takenOver.get(viewId);
    if (!tracked) {
      return {
        status: 'unavailable',
        code: 'not_found',
        viewId,
        takenOver: Boolean(lock?.takenOver),
        ...(lock?.reason ? { reason: lock.reason } : {}),
        ...(lock?.takenOverAt !== undefined ? { takenOverAt: lock.takenOverAt } : {}),
      };
    }
    return {
      status: 'ok',
      viewId,
      takenOver: Boolean(lock?.takenOver),
      ...(lock?.reason ? { reason: lock.reason } : {}),
      ...(lock?.takenOverAt !== undefined ? { takenOverAt: lock.takenOverAt } : {}),
      ...(this.activeOps.get(viewId) ? { activeAction: this.activeOps.get(viewId)!.action } : {}),
    };
  }

  /** Executes a single structured CDP automation action on a BrowserHost-tracked view. */
  async act(
    viewId: string,
    rawAction: CdpActionInputName | string,
    params: Record<string, unknown> = {},
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<CdpActionResult> {
    const action = normalizeCdpAction(rawAction);
    if (!action) {
      return {
        status: 'error',
        code: 'invalid_params',
        message: `unsupported CDP action: ${String(rawAction)}`,
        viewId,
        action: 'snapshot',
      };
    }
    if (!viewId || typeof viewId !== 'string') {
      return { status: 'error', code: 'not_found', message: 'invalid viewId', viewId: String(viewId ?? ''), action };
    }

    // Immediate lockout check BEFORE attaching debugger.
    const locked = this.takenOver.get(viewId);
    if (locked?.takenOver) {
      return {
        status: 'user_takeover',
        code: 'user_takeover',
        message: 'user took control of browser view; re-authorization required',
        viewId,
        action,
      };
    }

    // Pre-validate navigate URL BEFORE attaching debugger (http(s) only, never Hub origins, never grants forwards).
    if (action === 'navigate') {
      const targetUrl = typeof params.url === 'string' ? params.url : '';
      if (!safeWebUrl(targetUrl, this.opts.origin)) {
        return {
          status: 'error',
          code: 'invalid_url',
          message: 'navigate requires a safe external http(s) URL (Hub origins and non-http schemes are forbidden)',
          viewId,
          action,
        };
      }
    }

    const tracked = this.opts.host.getTrackedView(viewId);
    if (!tracked) {
      return {
        status: 'error',
        code: 'not_found',
        message: 'browser view is not tracked by BrowserHost',
        viewId,
        action,
      };
    }
    if (this.activeOps.has(viewId) || this.startingOps.has(viewId)) {
      return {
        status: 'error',
        code: 'view_busy',
        message: 'another CDP action is already running on this view',
        viewId,
        action,
      };
    }

    this.startingOps.add(viewId);
    let wc: BrowserWebContentsLike | undefined;
    let op: ActiveCdpOp;
    let opAbort: AbortController;
    let requestedTimeout: number;
    try {
      if (tracked.state === 'frozen') {
        try {
          await tracked.ensureUnfrozen();
        } catch (err) {
          return {
            status: 'error',
            code: 'action_failed',
            message: err instanceof Error ? err.message : 'failed to unfreeze browser view',
            viewId,
            action,
          };
        }
      }
      // Re-check busy, lockout, and live WebContents after potential async unfreeze.
      if (this.activeOps.has(viewId)) {
        return {
          status: 'error',
          code: 'view_busy',
          message: 'another CDP action is already running on this view',
          viewId,
          action,
        };
      }
      if (this.takenOver.get(viewId)?.takenOver) {
        return {
          status: 'user_takeover',
          code: 'user_takeover',
          message: 'user took control of browser view; re-authorization required',
          viewId,
          action,
        };
      }
      const fresh = this.opts.host.getTrackedView(viewId);
      wc = fresh?.webContents;
      if (!fresh || !wc || wc.isDestroyed()) {
        return {
          status: 'error',
          code: 'not_found',
          message: 'browser view has no live WebContents',
          viewId,
          action,
        };
      }

      // Refuse automation on any view currently showing an unsafe or Hub origin.
      const currentUrl = wc.getURL() || fresh.url;
      if (currentUrl && !safeWebUrl(currentUrl, this.opts.origin)) {
        return {
          status: 'error',
          code: 'invalid_url',
          message: 'refused automation on unsafe or Hub-origin view',
          viewId,
          action,
        };
      }

      requestedTimeout =
        action === 'wait_for_selector' && typeof params.timeoutMs === 'number' && Number.isFinite(params.timeoutMs)
          ? Math.min(MAX_CDP_WAIT_TIMEOUT_MS, Math.max(50, Math.round(params.timeoutMs)))
          : typeof opts?.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs)
            ? Math.min(MAX_CDP_ACTION_TIMEOUT_MS, Math.max(50, Math.round(opts.timeoutMs)))
            : this.defaultActionTimeoutMs;

      opAbort = new AbortController();
      op = {
        viewId,
        action,
        wc,
        abortController: opAbort,
        expectedSynthetic: new Map(),
      };
      this.activeOps.set(viewId, op);
      this.agentControlledViews.add(viewId);
      this.opts.host.setAutomationActive?.(viewId, true);
    } finally {
      this.startingOps.delete(viewId);
    }

    const onExternalAbort = () => {
      opAbort.abort(opts?.signal?.reason ?? new CdpOpError('action_failed', 'operation aborted'));
    };
    if (opts?.signal) {
      if (opts.signal.aborted) onExternalAbort();
      else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const onDebuggerDetach = (_ev: unknown, reason: string) => {
      if (this.activeOps.get(viewId) !== op) return;
      if (reason === 'replaced_with_devtools' || reason === 'canceled_by_user') {
        this.takeOver(viewId, reason === 'replaced_with_devtools' ? 'devtools' : 'user_input');
      } else {
        opAbort.abort(new CdpOpError('action_failed', `debugger detached: ${reason}`));
      }
    };
    wc.debugger.on?.('detach', onDebuggerDetach);

    const timer = setTimeout(() => {
      opAbort.abort(new CdpOpError('timeout', `CDP action '${action}' timed out after ${requestedTimeout}ms`));
    }, requestedTimeout);
    timer.unref?.();

    let attachedHere = false;
    try {
      if (opAbort.signal.aborted) throw opAbort.signal.reason;
      try {
        if (!wc.debugger.isAttached()) {
          wc.debugger.attach(CDP_PROTOCOL_VERSION);
          attachedHere = true;
        }
      } catch (e) {
        throw new CdpOpError('debugger_attach_failed', `failed to attach CDP debugger: ${(e as Error).message}`);
      }

      const data = await this.runActionRace(op, action, params, requestedTimeout);
      if (opAbort.signal.aborted) throw opAbort.signal.reason;
      return { status: 'ok', viewId, action, data };
    } catch (err) {
      if (err instanceof TakeoverAbortError || this.takenOver.get(viewId)?.takenOver) {
        return {
          status: 'user_takeover',
          code: 'user_takeover',
          message: err instanceof Error ? err.message : 'user took control of browser view',
          viewId,
          action,
        };
      }
      if (err instanceof CdpOpError) {
        return { status: 'error', code: err.code, message: err.message, viewId, action };
      }
      return {
        status: 'error',
        code: 'action_failed',
        message: err instanceof Error ? err.message : String(err),
        viewId,
        action,
      };
    } finally {
      clearTimeout(timer);
      if (opts?.signal) opts.signal.removeEventListener('abort', onExternalAbort);
      wc.debugger.off?.('detach', onDebuggerDetach);
      if (this.activeOps.get(viewId) === op) {
        this.activeOps.delete(viewId);
      }
      this.opts.host.setAutomationActive?.(viewId, false);
      // ALWAYS detach on completion/error/timeout/takeover so debugger is never left attached while idle.
      if (attachedHere || wc.debugger.isAttached()) {
        this.detachSafely(wc);
      }
    }
  }

  /** Aborts all active operations, detaches debuggers, and unsubscribes from BrowserHost. */
  dispose(): void {
    this.unsubHost();
    for (const [viewId, op] of [...this.activeOps.entries()]) {
      this.activeOps.delete(viewId);
      op.abortController.abort(new CdpOpError('unavailable', 'desktop browser controller disposed'));
      this.detachSafely(op.wc);
      this.opts.host.setAutomationActive?.(viewId, false);
    }
    this.startingOps.clear();
    this.takenOver.clear();
    this.agentControlledViews.clear();
    this.snapshotRefs.clear();
    this.eventListeners.clear();
  }

  private async sendCdp<T = Record<string, unknown>>(op: ActiveCdpOp, method: string, params?: Record<string, unknown>): Promise<T> {
    if (op.abortController.signal.aborted) throw op.abortController.signal.reason;
    if (op.wc.isDestroyed()) throw new CdpOpError('not_found', 'browser view destroyed');
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(op.abortController.signal.reason ?? new Error('aborted'));
      if (op.abortController.signal.aborted) {
        onAbort();
        return;
      }
      op.abortController.signal.addEventListener('abort', onAbort, { once: true });
      op.wc.debugger.sendCommand(method, params).then(
        (res) => {
          op.abortController.signal.removeEventListener('abort', onAbort);
          if (op.abortController.signal.aborted) {
            reject(op.abortController.signal.reason);
            return;
          }
          resolve((res ?? {}) as T);
        },
        (err) => {
          op.abortController.signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private async ensureIsolatedContext(op: ActiveCdpOp): Promise<number> {
    if (op.isolatedContextId !== undefined) return op.isolatedContextId;
    const tree = await this.sendCdp<{ frameTree?: { frame?: { id?: string } } }>(op, 'Page.getFrameTree');
    const frameId = tree.frameTree?.frame?.id;
    if (!frameId) throw new CdpOpError('action_failed', 'unable to resolve main frame id');
    op.frameId = frameId;
    const world = await this.sendCdp<{ executionContextId?: number }>(op, 'Page.createIsolatedWorld', {
      frameId,
      worldName: CDP_ISOLATED_WORLD_NAME,
      grantUniveralAccess: false,
    });
    if (typeof world.executionContextId !== 'number') {
      throw new CdpOpError('action_failed', 'failed to create isolated execution world');
    }
    op.isolatedContextId = world.executionContextId;
    return world.executionContextId;
  }

  private async evalIsolated<T>(op: ActiveCdpOp, expression: string): Promise<T> {
    const contextId = await this.ensureIsolatedContext(op);
    const res = await this.sendCdp<{ result?: { value?: T }; exceptionDetails?: { text?: string } }>(op, 'Runtime.evaluate', {
      contextId,
      expression,
      returnByValue: true,
      awaitPromise: false,
      userGesture: false,
    });
    if (res.exceptionDetails) {
      throw new CdpOpError('action_failed', res.exceptionDetails.text || 'isolated script evaluation failed');
    }
    return res.result?.value as T;
  }

  private resolveSelectorParam(viewId: string, params: Record<string, unknown>): string | undefined {
    const ref = typeof params.ref === 'string' && params.ref.trim() ? params.ref.trim() : undefined;
    if (ref) {
      const mapped = this.snapshotRefs.get(viewId)?.get(ref);
      if (!mapped) throw new CdpOpError('invalid_params', `unknown snapshot ref: ${ref}`);
      return mapped;
    }
    const sel = typeof params.selector === 'string' && params.selector.trim() ? params.selector.trim() : undefined;
    if (sel !== undefined) {
      if (sel.length > MAX_SELECTOR_LEN || /[\x00-\x1f\x7f]/.test(sel)) {
        throw new CdpOpError('invalid_params', 'invalid CSS selector');
      }
      return sel;
    }
    return undefined;
  }

  private async runActionRace(
    op: ActiveCdpOp,
    action: CdpActionName,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    switch (action) {
      case 'navigate':
        return this.actionNavigate(op, params);
      case 'snapshot':
        return this.actionSnapshot(op, params);
      case 'click':
        return this.actionClick(op, params);
      case 'type':
        return this.actionType(op, params);
      case 'press_key':
        return this.actionPressKey(op, params);
      case 'scroll':
        return this.actionScroll(op, params);
      case 'wait_for_selector':
        return this.actionWaitForSelector(op, params, timeoutMs);
      case 'screenshot':
        return this.actionScreenshot(op, params);
    }
  }

  private async actionNavigate(op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const url = typeof params.url === 'string' ? params.url : '';
    if (!safeWebUrl(url, this.opts.origin)) {
      throw new CdpOpError('invalid_url', 'navigate requires a safe external http(s) URL');
    }
    this.snapshotRefs.delete(op.viewId);
    await this.sendCdp(op, 'Page.enable');
    const nav = await this.sendCdp<{ frameId?: string; errorText?: string }>(op, 'Page.navigate', { url });
    if (nav.errorText) {
      throw new CdpOpError('action_failed', `navigation failed: ${nav.errorText}`);
    }
    const liveUrl = op.wc.getURL() || url;
    if (!safeWebUrl(liveUrl, this.opts.origin)) {
      op.wc.stop();
      throw new CdpOpError('invalid_url', 'navigation redirected to an unsafe or Hub origin');
    }
    const cleanUrl = sanitizeExtractedUrl(liveUrl, this.opts.origin) || sanitizeExtractedUrl(url, this.opts.origin);
    const title = sanitizeExtractedText(op.wc.getTitle(), MAX_EXTRACTED_TITLE_CHARS).text;
    return {
      url: cleanUrl,
      title,
      ...(nav.frameId ? { frameId: nav.frameId } : {}),
    };
  }

  private async actionSnapshot(op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const maxElements =
      typeof params.maxElements === 'number' && Number.isInteger(params.maxElements) && params.maxElements > 0
        ? Math.min(MAX_EXTRACTED_ELEMENTS, params.maxElements)
        : MAX_EXTRACTED_ELEMENTS;
    const raw = (await this.evalIsolated<Record<string, unknown>>(op, CDP_SNAPSHOT_SCRIPT)) ?? {};

    // Optionally inspect AXTree if supported, strictly stripping any `value` fields.
    let axNodeCount = 0;
    try {
      const ax = await this.sendCdp<{ nodes?: Array<Record<string, unknown>> }>(op, 'Accessibility.getFullAXTree', { depth: 4 });
      if (Array.isArray(ax.nodes)) {
        axNodeCount = ax.nodes.length;
      }
    } catch {
      // Accessibility domain optional when unsupported
    }

    const rawUrl = typeof raw.url === 'string' && raw.url ? raw.url : op.wc.getURL();
    const url = sanitizeExtractedUrl(rawUrl, this.opts.origin);
    if (!url) throw new CdpOpError('invalid_url', 'refused snapshot of unsafe or Hub-origin view');
    const title = sanitizeExtractedText(typeof raw.title === 'string' ? raw.title : op.wc.getTitle(), MAX_EXTRACTED_TITLE_CHARS).text;
    const { text, truncated } = sanitizeExtractedText(typeof raw.text === 'string' ? raw.text : '', MAX_SNAPSHOT_TEXT_BYTES);

    const refMap = new Map<string, string>();
    const elements: Array<Record<string, unknown>> = [];
    if (Array.isArray(raw.elements)) {
      for (const item of raw.elements) {
        if (elements.length >= maxElements) break;
        if (!item || typeof item !== 'object') continue;
        const rec = item as Record<string, unknown>;
        const tag =
          typeof rec.tag === 'string'
            ? rec.tag
                .toLowerCase()
                .replace(/[^a-z0-9-]/g, '')
                .slice(0, 32)
            : '';
        const type =
          typeof rec.type === 'string'
            ? rec.type
                .toLowerCase()
                .replace(/[^a-z0-9-]/g, '')
                .slice(0, 32)
            : undefined;
        if (!tag || (tag === 'input' && (type === 'password' || type === 'hidden'))) continue;
        const ref = typeof rec.ref === 'string' && /^e\d{1,4}$/.test(rec.ref) ? rec.ref : `e${elements.length + 1}`;
        const selector = typeof rec.selector === 'string' ? rec.selector.slice(0, MAX_SELECTOR_LEN) : undefined;
        if (selector) refMap.set(ref, selector);
        const role =
          typeof rec.role === 'string'
            ? rec.role
                .toLowerCase()
                .replace(/[^a-z0-9-]/g, '')
                .slice(0, 64)
            : undefined;
        const name =
          typeof rec.name === 'string'
            ? sanitizeExtractedText(rec.name, MAX_EXTRACTED_LABEL_CHARS).text.slice(0, MAX_EXTRACTED_LABEL_CHARS)
            : undefined;
        elements.push({
          ref,
          tag,
          ...(role ? { role } : {}),
          ...(type ? { type } : {}),
          ...(name ? { name } : {}),
          ...(selector ? { selector } : {}),
          ...(typeof rec.x === 'number' && typeof rec.y === 'number' ? { x: Math.round(rec.x), y: Math.round(rec.y) } : {}),
          ...(rec.disabled === true ? { disabled: true } : {}),
        });
      }
    }
    this.snapshotRefs.set(op.viewId, refMap);

    return {
      url,
      title,
      text,
      truncated,
      elements,
      ...(axNodeCount > 0 ? { axNodeCount } : {}),
    };
  }

  private async actionClick(op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const selector = this.resolveSelectorParam(op.viewId, params);
    const button = params.button === 'right' || params.button === 'middle' ? params.button : 'left';
    const clickCount =
      typeof params.clickCount === 'number' && Number.isInteger(params.clickCount) && params.clickCount >= 1 && params.clickCount <= 3
        ? params.clickCount
        : 1;

    let x: number;
    let y: number;
    if (selector) {
      const loc = await this.evalIsolated<{ ok?: boolean; error?: string; x?: number; y?: number }>(
        op,
        buildLocateElementScript(selector, false),
      );
      if (!loc?.ok || typeof loc.x !== 'number' || typeof loc.y !== 'number') {
        throw new CdpOpError('action_failed', loc?.error || `element not found for selector: ${selector}`);
      }
      x = loc.x;
      y = loc.y;
    } else if (typeof params.x === 'number' && typeof params.y === 'number' && Number.isFinite(params.x) && Number.isFinite(params.y)) {
      if (params.x < 0 || params.y < 0 || params.x > 100_000 || params.y > 100_000) {
        throw new CdpOpError('invalid_params', 'click coordinates out of bounds');
      }
      x = Math.round(params.x);
      y = Math.round(params.y);
    } else {
      throw new CdpOpError('invalid_params', 'click requires selector, ref, or finite (x, y) coordinates');
    }

    await this.sendCdp(op, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none' });
    this.expectSynthetic(op, 'mouseDown', 1);
    try {
      await this.sendCdp(op, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount });
    } finally {
      this.clearSynthetic(op, 'mouseDown');
    }
    this.expectSynthetic(op, 'mouseUp', 1);
    try {
      await this.sendCdp(op, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount });
    } finally {
      this.clearSynthetic(op, 'mouseUp');
    }

    return { clicked: true, x, y, button, clickCount, ...(selector ? { selector } : {}) };
  }

  private async actionType(op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const text = typeof params.text === 'string' ? params.text : '';
    if (!text) throw new CdpOpError('invalid_params', 'type requires non-empty text');
    if (Buffer.byteLength(text, 'utf8') > MAX_TYPE_BYTES) {
      throw new CdpOpError('invalid_params', `text exceeds ${MAX_TYPE_BYTES} bytes`);
    }
    const clear = params.clear === true;
    const selector = this.resolveSelectorParam(op.viewId, params);
    if (selector) {
      const loc = await this.evalIsolated<{ ok?: boolean; error?: string; x?: number; y?: number }>(
        op,
        buildLocateElementScript(selector, true, clear),
      );
      if (!loc?.ok) {
        throw new CdpOpError('action_failed', loc?.error || `element not found for selector: ${selector}`);
      }
      if (clear) {
        op.expectedSyntheticKey = 'Backspace';
        this.expectSynthetic(op, 'keyDown', 1);
        try {
          await this.sendCdp(op, 'Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          });
        } finally {
          op.expectedSyntheticKey = undefined;
          this.clearSynthetic(op, 'keyDown');
        }
        await this.sendCdp(op, 'Input.dispatchKeyEvent', {
          type: 'keyUp',
          key: 'Backspace',
          code: 'Backspace',
          windowsVirtualKeyCode: 8,
          nativeVirtualKeyCode: 8,
        });
      }
    }

    // Only expect synthetic char events during insertText; any real Escape/keyDown triggers takeover!
    this.expectSynthetic(op, 'char', text.length);
    try {
      await this.sendCdp(op, 'Input.insertText', { text });
    } finally {
      this.clearSynthetic(op, 'char');
    }
    return { typed: true, length: text.length, ...(selector ? { selector } : {}) };
  }

  private async actionPressKey(op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawKey = typeof params.key === 'string' ? params.key : '';
    const keyDef = resolveKeyDef(rawKey);
    if (!keyDef) throw new CdpOpError('invalid_params', `unsupported key: ${rawKey}`);

    let modifiersMask = 0;
    const modifiers: string[] = [];
    if (Array.isArray(params.modifiers)) {
      for (const m of params.modifiers) {
        if (typeof m !== 'string' || !(m in MODIFIER_BITS)) {
          throw new CdpOpError('invalid_params', `unsupported modifier: ${String(m)}`);
        }
        modifiersMask |= MODIFIER_BITS[m]!;
        modifiers.push(m);
      }
    }

    op.expectedSyntheticKey = keyDef.key;
    this.expectSynthetic(op, 'keyDown', 1);
    if (keyDef.text) this.expectSynthetic(op, 'char', 1);
    try {
      await this.sendCdp(op, 'Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: keyDef.key,
        code: keyDef.code,
        windowsVirtualKeyCode: keyDef.keyCode,
        nativeVirtualKeyCode: keyDef.keyCode,
        modifiers: modifiersMask,
        ...(keyDef.text && modifiersMask === 0 ? { text: keyDef.text } : {}),
      });
    } finally {
      op.expectedSyntheticKey = undefined;
      this.clearSynthetic(op, 'keyDown');
      this.clearSynthetic(op, 'char');
    }
    await this.sendCdp(op, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: keyDef.key,
      code: keyDef.code,
      windowsVirtualKeyCode: keyDef.keyCode,
      nativeVirtualKeyCode: keyDef.keyCode,
      modifiers: modifiersMask,
    });

    return { pressed: true, key: keyDef.key, modifiers };
  }

  private async actionScroll(op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const deltaX = typeof params.deltaX === 'number' ? params.deltaX : 0;
    const deltaY = typeof params.deltaY === 'number' ? params.deltaY : 300;
    if (
      !Number.isFinite(deltaX) ||
      !Number.isFinite(deltaY) ||
      Math.abs(deltaX) > MAX_SCROLL_DELTA ||
      Math.abs(deltaY) > MAX_SCROLL_DELTA
    ) {
      throw new CdpOpError('invalid_params', `scroll deltas must be finite within [-${MAX_SCROLL_DELTA}, ${MAX_SCROLL_DELTA}]`);
    }
    let x = typeof params.x === 'number' && Number.isFinite(params.x) && params.x >= 0 ? Math.round(params.x) : 100;
    let y = typeof params.y === 'number' && Number.isFinite(params.y) && params.y >= 0 ? Math.round(params.y) : 100;
    const selector = this.resolveSelectorParam(op.viewId, params);
    if (selector) {
      const loc = await this.evalIsolated<{ ok?: boolean; error?: string; x?: number; y?: number }>(
        op,
        buildLocateElementScript(selector, false),
      );
      if (!loc?.ok || typeof loc.x !== 'number' || typeof loc.y !== 'number') {
        throw new CdpOpError('action_failed', loc?.error || `element not found for selector: ${selector}`);
      }
      x = loc.x;
      y = loc.y;
    }

    this.expectSynthetic(op, 'mouseWheel', 1);
    try {
      await this.sendCdp(op, 'Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x,
        y,
        deltaX: Math.round(deltaX),
        deltaY: Math.round(deltaY),
      });
    } finally {
      this.clearSynthetic(op, 'mouseWheel');
    }
    return { scrolled: true, x, y, deltaX: Math.round(deltaX), deltaY: Math.round(deltaY) };
  }

  private async actionWaitForSelector(
    op: ActiveCdpOp,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const selector = this.resolveSelectorParam(op.viewId, params);
    if (!selector) throw new CdpOpError('invalid_params', 'wait_for_selector requires a non-empty selector');
    const requireVisible = params.visible !== false;
    const started = this.now();
    const deadline = started + Math.min(MAX_CDP_WAIT_TIMEOUT_MS, Math.max(50, timeoutMs));
    const script = buildCheckSelectorScript(selector, requireVisible);

    for (;;) {
      if (op.abortController.signal.aborted) throw op.abortController.signal.reason;
      const check = await this.evalIsolated<{ found?: boolean }>(op, script);
      if (check?.found) {
        return { found: true, selector, elapsedMs: Math.max(0, this.now() - started) };
      }
      const remaining = deadline - this.now();
      if (remaining <= 0) {
        return { found: false, selector, elapsedMs: Math.max(0, this.now() - started) };
      }
      await abortableSleep(Math.min(this.waitPollIntervalMs, remaining), op.abortController.signal);
    }
  }

  private async actionScreenshot(op: ActiveCdpOp, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const format = params.format === 'jpeg' ? 'jpeg' : 'png';
    const quality =
      format === 'jpeg' && typeof params.quality === 'number' && Number.isFinite(params.quality)
        ? Math.min(100, Math.max(1, Math.round(params.quality)))
        : format === 'jpeg'
          ? 80
          : undefined;
    const fullPage = params.fullPage === true;
    const maxBytes =
      typeof params.maxBytes === 'number' && Number.isInteger(params.maxBytes) && params.maxBytes > 0
        ? Math.min(MAX_SCREENSHOT_BYTES, params.maxBytes)
        : MAX_SCREENSHOT_BYTES;

    const res = await this.sendCdp<{ data?: string }>(op, 'Page.captureScreenshot', {
      format,
      ...(quality !== undefined ? { quality } : {}),
      ...(fullPage ? { captureBeyondViewport: true } : {}),
    });
    const dataBase64 = typeof res.data === 'string' ? res.data : '';
    if (!dataBase64) throw new CdpOpError('action_failed', 'empty screenshot returned by CDP');
    const byteLength = decodedBase64Bytes(dataBase64);
    if (byteLength > maxBytes) {
      throw new CdpOpError('screenshot_too_large', `screenshot size ${byteLength} exceeds max ${maxBytes} bytes`);
    }
    return { format, dataBase64, byteLength };
  }
}
