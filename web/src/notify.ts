// Agent attention & unified notification dispatcher:
// - Routes OS notifications through the shell's native Notification bridge
//   (the main window's), or the page's Web Notification API in a window
//   without that port (a detached tab's, which may take usage alerts).
// - Suppresses duplicate OS/Web notifications via tags and focus checks
//   (never spamming when the window or target pane is already focused).
// - Counts blocked agents (terminals, plugin panes, and unopened chats) on the
//   app's icon (the Badging API) and in the window title.

import { agentStatus, emitAgentActivity, onAgentActivity, type AgentStatusEvent } from './lib/machine';

export { onAgentActivity };
import { useTerms } from './state/terms';
import { useStore, type ToastKind } from './state/store';
import { actions, terminalPlace } from './actions';
import { t } from './i18n';
import { APP_NAME } from './brand';
import { getPrefs, usePrefs } from './prefs';
import { followViewsSeen, paneFocused, terminalOnScreen } from './seen';
import { mutedAgents, playSound, soundFor } from './sound';
import { onViewStatus, viewFingerprint, viewOpenTarget, viewPaneOf, viewStatus, viewUnopened } from './plugins/registry';
import { isAttentionDismissed, subscribeDismissed } from './dismissedAttention';
import { showPanel } from './panelPanes';
import { host, hostCaps, type NotificationTarget } from './host';
import { isDetachedWindow } from './detachedWindow';
import { parseGuiPath } from './gui/state';
import * as L from './term/layout';

/** True only in the main application window (false in detached tab windows and
 * standalone GUI program windows, which own their own titles and must not
 * update global badge counts or mark main-window panes seen). */
function isMainWindowPage(): boolean {
  if (isDetachedWindow()) return false;
  return typeof location === 'undefined' || !parseGuiPath(location.pathname);
}

export type { NotificationTarget };

export interface NotifyOptions {
  /** Notification title. */
  title: string;
  /** Optional body text. */
  body?: string;
  /** Deduplication tag: a new notification with the same tag replaces the previous one. */
  tag?: string;
  /** Target to focus or open when clicked. */
  target?: NotificationTarget;
  /** Native OS urgency hint (Linux/Electron). */
  urgency?: 'normal' | 'critical' | 'low';
  /** Whether the OS notification should be silent (defaults to true when app audio handles sound). */
  silent?: boolean;
  /** Fallback in-app toast message when the window is visible and focused (suppressed if focused on target). */
  visibleToast?: string;
  visibleToastKind?: ToastKind;
  /** Also show visibleToast when an OS/Web notification could not be displayed in the background. */
  toastFallback?: boolean;
  /** Default true: suppresses OS/Web notification while the window is visible and focused. */
  suppressWhenFocused?: boolean;
}

let asked = false;
const activeWeb = new Map<string, Notification>();
const activeDesktopTags = new Set<string>();
const permListeners = new Set<() => void>();

function notifyPermListeners() {
  for (const fn of [...permListeners]) fn();
}

/** Subscribes to notification permission changes initiated by this app. */
export function onPermissionChange(fn: () => void): () => void {
  permListeners.add(fn);
  return () => {
    permListeners.delete(fn);
  };
}

/** Current notification permission state for UI feedback. */
export function notificationPermission(): NotificationPermission | 'desktop' | 'unsupported' {
  if (hostCaps().notifications) return 'desktop';
  if (typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

/** Asks for the page's Notification permission when notifications.system is
 * on (once per session on first pointer gesture, or immediately when
 * force=true from an explicit user action in Settings), in a window without
 * the shell's notification port. */
export async function requestNotifyPermission(opts?: { force?: boolean }): Promise<NotificationPermission | 'unsupported'> {
  if (hostCaps().notifications) return 'granted';
  if (typeof Notification === 'undefined') return 'unsupported';
  if (!getPrefs().notifySystem) return Notification.permission;
  if (Notification.permission !== 'default') return Notification.permission;
  if (asked && !opts?.force) return Notification.permission;
  asked = true;
  try {
    const res = await Notification.requestPermission();
    notifyPermListeners();
    return res;
  } catch {
    notifyPermListeners();
    return Notification.permission;
  }
}

/** The pane an agent notification is about: its terminal, else the
 * plugin's pane it points to (ViewStatusDef.paneOf) while that is in the
 * machine's layout; undefined when no pane shows it. */
export function notifiedPane(m: string, ev: AgentStatusEvent): string | undefined {
  if (ev.terminal) return ev.terminal;
  const pane = viewPaneOf(m, ev);
  const layout = useTerms.getState().machines[m]?.layout;
  const leaf = pane && layout ? L.findLeaf(layout, pane) : null;
  return leaf && L.isPluginLeaf(leaf) ? pane : undefined;
}

/** Routes focus to a notification's target (pane, chat without/with an open pane, or sidebar panel). */
export function focusNotificationTarget(target: NotificationTarget) {
  if (typeof window !== 'undefined') window.focus?.();
  switch (target.kind) {
    case 'pane':
      actions.focusPane(target.machine, target.pane);
      break;
    case 'chat': {
      const pane = viewPaneOf(target.machine, { chat: target.chat });
      if (pane) actions.focusPane(target.machine, pane);
      else viewOpenTarget(target);
      break;
    }
    case 'panel':
      showPanel(target.panel);
      break;
  }
}

/** Closes an active OS/Web notification by tag, if tracked. */
export function closeNotification(tag: string) {
  if (!tag) return;
  const native = host().notifications;
  if (native.available) {
    activeDesktopTags.delete(tag);
    native.close(tag);
  }
  const existing = activeWeb.get(tag);
  if (existing) {
    activeWeb.delete(tag);
    try {
      existing.close();
    } catch {}
  }
}

function isPageVisible(): boolean {
  return typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus();
}

function isTargetFocused(target: NotificationTarget | undefined): boolean {
  if (!target) return false;
  if (target.kind === 'pane') return paneFocused(target.machine, target.pane);
  if (target.kind === 'chat') {
    const pane = viewPaneOf(target.machine, { chat: target.chat });
    return !!pane && paneFocused(target.machine, pane);
  }
  if (target.kind === 'panel') return useStore.getState().panel === target.panel;
  return false;
}

function showWebNotification(opts: NotifyOptions): boolean {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
  if (opts.tag) {
    const prev = activeWeb.get(opts.tag);
    if (prev) {
      activeWeb.delete(opts.tag);
      try {
        prev.close();
      } catch {}
    }
  }
  const init: NotificationOptions = {
    body: opts.body,
    tag: opts.tag,
    ...(opts.silent !== undefined ? { silent: opts.silent } : {}),
  };
  const n = new Notification(opts.title, init);
  if (opts.tag) {
    activeWeb.set(opts.tag, n);
    n.onclose = () => {
      if (activeWeb.get(opts.tag!) === n) activeWeb.delete(opts.tag!);
    };
  }
  n.onclick = () => {
    window.focus();
    if (opts.target) focusNotificationTarget(opts.target);
    if (opts.tag && activeWeb.get(opts.tag) === n) activeWeb.delete(opts.tag);
    n.close();
  };
  return true;
}

function showFallbackToast(opts: NotifyOptions, visible: boolean, targetFocused: boolean, suppress: boolean) {
  if (!opts.visibleToast) return;
  if (visible && suppress && targetFocused) return;
  if (!visible && !opts.toastFallback) return;
  const s = useStore.getState();
  // The toast leads where the notification would: Show goes to its pane or chat.
  const target = opts.target;
  const show = target && !targetFocused ? { label: t('notify.show'), run: () => focusNotificationTarget(target) } : undefined;
  s.toast(opts.visibleToast, show, undefined, opts.visibleToastKind);
}

/** Unified notification dispatcher: chooses the shell's native notifications
 * where the window has the port and the page's Web Notifications elsewhere,
 * suppresses OS notifications when focused (per settings), and falls back
 * cleanly when unavailable or denied. */
export async function dispatchNotification(opts: NotifyOptions): Promise<boolean> {
  const prefs = getPrefs();
  const visible = isPageVisible();
  const targetFocused = visible && isTargetFocused(opts.target);
  const suppress = opts.suppressWhenFocused ?? true;

  if (prefs.notifySystem && !(suppress && visible)) {
    const native = host().notifications;
    if (native.available) {
      const shown = await native
        .show({
          title: opts.title,
          ...(opts.body !== undefined ? { body: opts.body } : {}),
          ...(opts.tag !== undefined ? { tag: opts.tag } : {}),
          ...(opts.silent !== undefined ? { silent: opts.silent } : {}),
          ...(opts.urgency !== undefined ? { urgency: opts.urgency } : {}),
          ...(opts.target !== undefined ? { target: opts.target } : {}),
        })
        .catch(() => false);
      if (shown) {
        if (opts.tag) activeDesktopTags.add(opts.tag);
        return true;
      }
      // Fall back to Web Notification if Electron native failed or is unsupported.
      if (showWebNotification(opts)) return true;
      showFallbackToast(opts, visible, targetFocused, suppress);
      return false;
    }
    if (showWebNotification(opts)) return true;
  }

  showFallbackToast(opts, visible, targetFocused, suppress);
  return false;
}

/** How long a pane that was announced blocked stays quiet when it is
 * blocked again before the user looked at it: an agent that keeps failing
 * and retrying (a quota reached) announces it once. */
export const REALERT_MS = 10 * 60_000;

const announcedBlocked = new Map<string, number>();

/** Whether a blocked agent at key is announced now; false while the last
 * announcement is recent and the user has not looked at it since. */
export function firstBlocked(key: string, now: number): boolean {
  const at = announcedBlocked.get(key);
  if (at !== undefined && now - at < REALERT_MS) return false;
  announcedBlocked.set(key, now);
  return true;
}

/** The user looked at the pane or chat at key: its next block is announced. */
export function lookedAt(key: string) {
  announcedBlocked.delete(key);
}

/** sound: the hub chose this page to play sounds (see soundClient). */
export function notifyAgent(m: string, ev: AgentStatusEvent, sound: boolean) {
  emitAgentActivity(m, ev);
  if (ev.agent_status !== 'blocked' && ev.agent_status !== 'done') return;
  const s = useStore.getState();
  const pane = notifiedPane(m, ev);
  const chatId = !ev.terminal && typeof ev.chat === 'string' && ev.chat ? ev.chat : undefined;
  const key = pane ? `${m}|${pane}` : chatId ? `${m}|chat:${chatId}` : undefined;
  // A muted tab or workspace makes no sound and no notification, nor does a
  // terminal that is none of the machine's panes.
  const layout = useTerms.getState().machines[m]?.layout;
  if (pane && layout && L.paneMuted(layout, pane)) return;
  if (ev.terminal && L.unplaced(layout, ev.terminal)) return;
  if (ev.agent_status === 'blocked' && key && !firstBlocked(key, Date.now())) return;
  // Where the agent is: its machine, workspace and tab.
  const label = [s.machines[m]?.label ?? m, pane && terminalPlace(m, pane)].filter(Boolean).join(' · ');
  const who = ev.display_agent || ev.agent || t('notify.anAgent');
  const title = t(ev.agent_status === 'blocked' ? 'notify.blocked' : 'notify.done', { who });
  const visible = isPageVisible();
  const prefs = getPrefs();
  const kind = soundFor(ev, {
    chosen: sound,
    enabled: prefs.notifySound,
    muted: mutedAgents(prefs.notifySoundMuted),
    // A plugin's pane is on screen when the user looks at it: it is shown
    // and focused (seen.ts marks it seen then).
    onScreen: ev.terminal ? terminalOnScreen(m, ev.terminal) : !!pane && paneFocused(m, pane),
    focused: visible,
  });
  if (kind) playSound(kind);

  const agent = typeof ev.agent === 'string' && ev.agent ? ev.agent : undefined;
  const target: NotificationTarget | undefined = pane
    ? { kind: 'pane', machine: m, pane }
    : chatId
      ? { kind: 'chat', machine: m, chat: chatId, ...(agent ? { agent } : {}) }
      : undefined;
  const tag = key;

  void dispatchNotification({
    title,
    body: ev.title ? `${label}\n${ev.title}` : label,
    tag,
    target,
    urgency: ev.agent_status === 'blocked' ? 'critical' : 'normal',
    // App audio handles sound via soundFor/playSound; avoid double or unmuted OS chimes.
    silent: true,
    visibleToast: ev.agent_status === 'blocked' ? `${title} · ${label}` : undefined,
  });
}

/** Wires desktop native notification click routing and clears stale notifications
 * for the pane currently focused by the user. */
export function initNotifications(): () => void {
  const offs: Array<() => void> = [];
  const native = host().notifications;
  if (native.available) {
    offs.push(native.onClick((target) => focusNotificationTarget(target)));
  }
  const clearFocused = () => {
    if (!isPageVisible()) return;
    const m = useStore.getState().machineId;
    const layout = m ? useTerms.getState().machines[m]?.layout : undefined;
    const pane = layout ? L.focusedPane(layout) : undefined;
    if (!m || !pane || !paneFocused(m, pane)) return;
    const tag = `${m}|${pane}`;
    lookedAt(tag);
    if (activeWeb.has(tag) || activeDesktopTags.has(tag)) closeNotification(tag);
  };
  const clearMuted = () => {
    const tm = useTerms.getState().machines;
    for (const tag of new Set([...activeWeb.keys(), ...activeDesktopTags])) {
      const sep = tag.indexOf('|');
      if (sep <= 0) continue;
      const m = tag.slice(0, sep);
      const pane = tag.slice(sep + 1);
      const layout = tm[m]?.layout;
      if (layout && L.paneMuted(layout, pane)) closeNotification(tag);
    }
  };
  offs.push(
    useTerms.subscribe(() => {
      clearFocused();
      clearMuted();
    }),
    useStore.subscribe((st, prev) => {
      if (st.machineId !== prev.machineId || st.zoomed !== prev.zoomed) clearFocused();
    }),
  );
  if (typeof window !== 'undefined') {
    window.addEventListener('focus', clearFocused);
    document.addEventListener('visibilitychange', clearFocused);
    offs.push(() => {
      window.removeEventListener('focus', clearFocused);
      document.removeEventListener('visibilitychange', clearFocused);
    });
  }
  if (typeof document !== 'undefined') updateBadge(true);
  return () => {
    for (const off of offs) off();
  };
}

/** The count shown on the app's icon and in the title: the blocked agents
 * (terminals', plugins' panes', and unopened chats'), excluding muted tabs
 * and workspaces; none when the setting is off. */
export function badgeCount(blocked: number, enabled: boolean): number {
  return enabled ? blocked : 0;
}

type BadgeNavigator = Navigator & { setAppBadge?(n: number): Promise<void>; clearAppBadge?(): Promise<void> };

let shown = -1;

export function updateBadge(force = false) {
  if (!isMainWindowPage()) return;
  const s = useStore.getState();
  let blocked = 0;
  const tm = useTerms.getState().machines;
  for (const id of s.order) {
    if (s.machines[id]?.status !== 'ready') continue;
    const mt = tm[id];
    const layout = mt?.layout;
    if (!mt?.backend || mt.backend.phase === 'ready') {
      for (const r of Object.values(mt?.terminals ?? {})) {
        if (
          agentStatus(r) === 'blocked' &&
          !L.unplaced(layout, r.address) &&
          !(layout && L.paneMuted(layout, r.address)) &&
          !isAttentionDismissed({ m: id, terminal: r.address, record: r, status: 'blocked' })
        )
          blocked++;
      }
    }
    for (const { key, view } of layout ? L.layoutViews(layout) : []) {
      if (viewStatus(id, view) === 'blocked' && !(layout && L.paneMuted(layout, key))) {
        const fingerprint = viewFingerprint(id, view);
        if (!isAttentionDismissed({ m: id, terminal: key, view, status: 'blocked', ...(fingerprint ? { fingerprint } : {}) })) blocked++;
      }
    }
    for (const item of viewUnopened(id)) {
      if (item.status === 'blocked' && !isAttentionDismissed({ m: id, terminal: item.id, unopened: item, status: 'blocked' })) blocked++;
    }
  }
  const n = badgeCount(blocked, getPrefs().notifyBadge);
  const title = n ? `(${n}) ${APP_NAME}` : APP_NAME;
  if (document.title !== title) document.title = title;
  if (!force && n === shown) return;
  shown = n;
  host().notifications.setBadgeCount(n);
  const nav = navigator as BadgeNavigator;
  if (n) nav.setAppBadge?.(n).catch(() => {});
  else nav.clearAppBadge?.().catch(() => {});
}

type StoreMachines = ReturnType<typeof useStore.getState>['machines'];

function machinesStatusChanged(next: StoreMachines, prev: StoreMachines): boolean {
  if (next === prev) return false;
  const ids = new Set([...Object.keys(next), ...Object.keys(prev)]);
  for (const id of ids) {
    if (next[id]?.status !== prev[id]?.status) return true;
  }
  return false;
}

type TermsMachines = ReturnType<typeof useTerms.getState>['machines'];

/** True only when a layout changed (muting/placing/closing) or a terminal
 * entered or left the 'blocked' status — skips unrelated terminal churn. */
function termsAffectBadge(next: TermsMachines, prev: TermsMachines): boolean {
  if (next === prev) return false;
  const ids = new Set([...Object.keys(next), ...Object.keys(prev)]);
  for (const id of ids) {
    const a = next[id];
    const b = prev[id];
    if (a === b) continue;
    if (!a || !b || a.layout !== b.layout) return true;
    const ta = a.terminals;
    const tb = b.terminals;
    if (ta === tb) continue;
    const addrs = new Set([...Object.keys(ta), ...Object.keys(tb)]);
    for (const addr of addrs) {
      const ra = ta[addr];
      const rb = tb[addr];
      if (ra === rb) continue;
      if ((!!ra && agentStatus(ra) === 'blocked') !== (!!rb && agentStatus(rb) === 'blocked')) return true;
    }
  }
  return false;
}

if (isMainWindowPage()) {
  // Turning the badge off clears it at once, turning it on shows the count.
  usePrefs.subscribe((st, prev) => {
    if (st.prefs.notifyBadge !== prev.prefs.notifyBadge) updateBadge();
  });

  // Refresh the badge only when a layout or a terminal's blocked state changed.
  useTerms.subscribe((st, prev) => {
    if (typeof document !== 'undefined' && termsAffectBadge(st.machines, prev.machines)) updateBadge();
  });
  useStore.subscribe((st, prev) => {
    if ((st.order !== prev.order || machinesStatusChanged(st.machines, prev.machines)) && typeof document !== 'undefined') updateBadge();
  });
  subscribeDismissed(() => typeof document !== 'undefined' && updateBadge());

  // The plugins' panes change the count as terminals do.
  onViewStatus(() => typeof document !== 'undefined' && updateBadge());
}
// Both main and detached tab windows mark their own visible done plugin views
// seen (seen.ts skips standalone GUI program windows).
if (typeof location === 'undefined' || !parseGuiPath(location.pathname)) {
  followViewsSeen();
}

/** Resets internal notification state (tests). */
export function resetNotifyForTests() {
  announcedBlocked.clear();
  asked = false;
  shown = -1;
  activeDesktopTags.clear();
  for (const n of activeWeb.values()) {
    try {
      n.close();
    } catch {}
  }
  activeWeb.clear();
  permListeners.clear();
}
