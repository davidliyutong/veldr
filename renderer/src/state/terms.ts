// @state terminal-layout | Machine and layout revision | conflict or reconnection | reread layout and terminal snapshot | dropping UI state never authorizes ending a process | Terminal core document
// @state-input machine-list | Removing a machine drops its subscriptions and layout without ending terminals
// The machines' terminals as the hub's terminal protocol reports them
// (/api/v1/term, docs/features/22-terminal-protocol.md) and their shared
// arrangement, the layout document of each machine: workspaces, tabs and
// split panes. A machine is subscribed once the user turns to it (which
// installs and starts its terminal core), its layout is read before it is
// edited, edits are written one at a time with the version last read, and
// another client's newer version wins a conflict.

import { commandWindow } from '@workspace/ui/window';
import type { SharedLayout } from '@workspace/hub-contract/layout';
import { resumeArgv, type SessionRef } from '@workspace/client-core/agents';
import { tabWindows } from './tabWindows';
import { Presentations } from './presentations';
import { readPresentations, documentOf, documentGuard } from './panes';
import { create } from 'zustand';
import { openChannel } from '../host/transport';
import { TermConnection, type Socket } from '@workspace/terminal/connection';
import { TerminalStore } from '@workspace/terminal/store';
import {
  isLive,
  runningProgram,
  type RunningProgram,
  parseOpen,
  type BackendState,
  type OpenFile,
  type TerminalRecord,
} from '@workspace/terminal/protocol';
import * as L from '../core/layout';
import {
  type WriteOutcome,
  type WriteReceipt,
  LayoutSession,
  visibleLayout,
  type LayoutEntry,
  type LayoutReply,
  type ResumeRequest,
  type ResumeTarget,
} from './layoutSession';
import { nextPlace, settled, SETTLE_MS, type Place } from '../core/terminalPlace';
import { currentDisplay } from '../core/appearance';
import { t } from '../i18n';
import { showToast } from '@workspace/ui/toast';
import { useStore } from './store';
import {
  AGENT_FORGET_MS,
  confirmSession,
  endedWithCore,
  keptWhileRestarting,
  missingOnEmptyCore,
  rememberAgents,
  replaceTerminal,
  resumeSession,
  takeResume,
  withResume,
} from '../core/restore';
import { agentOf, terminalTitle } from '../lib/machine';
import { clearDismissedForMachine } from './dismissedAttention';

export interface MachineTerms {
  backend?: BackendState;
  /** Terminal records by address. */
  terminals: Record<string, TerminalRecord>;
  /** The layout, once it was read from the machine. */
  layout?: L.Layout;
}

export interface TermsState {
  connected: boolean;
  machines: Record<string, MachineTerms>;
  /** Layout per machine; keeps reference identity across terminal metadata updates. */
  layouts: Record<string, L.Layout | undefined>;
}

type BeforeLaunch = (machine: string, workspace: string) => void;
const launchHooks = new Set<BeforeLaunch>();
export function subscribeBeforeLaunch(listener: BeforeLaunch) {
  launchHooks.add(listener);
  return () => void launchHooks.delete(listener);
}

function deriveLayouts(
  machines: Record<string, MachineTerms>,
  prev: Record<string, L.Layout | undefined>,
): Record<string, L.Layout | undefined> {
  let changed = false;
  let prevCount = 0;
  for (const m in prev) {
    if (!Object.hasOwn(prev, m)) continue;
    prevCount++;
    if (!Object.hasOwn(machines, m)) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    let nextCount = 0;
    for (const m in machines) {
      if (!Object.hasOwn(machines, m)) continue;
      nextCount++;
      if (!Object.hasOwn(prev, m) || prev[m] !== machines[m]?.layout) {
        changed = true;
        break;
      }
    }
    if (nextCount !== prevCount) changed = true;
  }
  if (!changed) return prev;
  const next: Record<string, L.Layout | undefined> = {};
  for (const m in machines) {
    if (!Object.hasOwn(machines, m)) continue;
    Object.defineProperty(next, m, { value: machines[m]?.layout, enumerable: true, configurable: true });
  }
  return next;
}

export const useTerms = create<TermsState>(() => ({ connected: false, machines: {}, layouts: {} }));

const rawTermsSetState = useTerms.setState;
useTerms.setState = ((partial, replace) => {
  if (typeof partial === 'function') {
    return rawTermsSetState((state) => {
      const next = partial(state);
      if (next && typeof next === 'object' && 'machines' in next && next.machines && !('layouts' in next)) {
        return { ...next, layouts: deriveLayouts(next.machines, state.layouts) };
      }
      return next;
    }, replace as never);
  }
  if (partial && typeof partial === 'object' && 'machines' in partial && partial.machines && !('layouts' in partial)) {
    const cur = useTerms.getState();
    return rawTermsSetState({ ...partial, layouts: deriveLayouts(partial.machines, cur.layouts) }, replace as never);
  }
  return rawTermsSetState(partial, replace as never);
}) as typeof useTerms.setState;

/** The label of a terminal whose pane was closed: when it ends (Date.now()
 * in ms); empty or absent for one that is not closing. */
export const CLOSING_LABEL = 'closing';

/** The label recording a terminal's chosen NVIDIA GPU UUID so Restart Program
 * preserves the GPU selection. */
export const GPU_LABEL = 'gpu';

export type { ResumeTarget } from './layoutSession';

/** Where a new terminal starts and how it is placed. */
export interface RunOptions {
  /** The workspace whose directory a new tab starts in (the selected one by default). */
  workspace?: string;
  /** A split: the focused terminal's directory first. */
  split?: boolean;
  /** The program, else the machine's shell. */
  argv?: string[];
  resume?: SessionRef;
  cwd?: string;
  /** The NVIDIA GPU (UUID) the pane's programs get when they name none
   * (program windows' gpupick). */
  gpu?: string;
}

/** The directory of the workspace holding terminal address a, when set. */
function workspaceCwdOf(layout: L.Layout, address: string): string | undefined {
  const loc = L.locate(layout, address);
  const cwd = loc && layout.workspaces[loc.workspace]?.cwd;
  return typeof cwd === 'string' && cwd ? cwd : undefined;
}

type CloseOwner = number | 'label';
type Closing = { value: string; current: () => boolean } & (
  { kind: 'waiting'; owner: CloseOwner; timer: ReturnType<typeof setTimeout> } | { kind: 'ending' | 'failed' }
);

export class TermModel {
  readonly connection: TermConnection;
  readonly store = new TerminalStore();
  private readonly layouts = new Map<string, LayoutEntry>();
  private readonly settledListeners = new Set<() => void>();
  private readonly listeners = new Set<(up: boolean) => void>();
  /** Called when a machine's terminals are there (again), by machine. */
  private readonly arrivals = new Map<string, Set<() => void>>();
  private readonly subscribed = new Set<string>();
  private readonly closing = new Map<string, Closing>();
  /** Where each terminal's user is (core/terminalPlace.ts), by machine and address,
   * and the timers of programs that may settle where they were first seen. */
  private readonly places = new Map<string, Place>();
  private readonly settling = new Map<string, ReturnType<typeof setTimeout>>();
  /** When each terminal the layout remembers an agent of was first seen without
   * it, and its forget timer, by machine and address. */
  private readonly agentGone = new Map<string, { since: number; timer: ReturnType<typeof setTimeout> }>();
  private started = false;
  private readonly pendingPublish = new Set<string>();
  private publishRaf: number | undefined;
  private publishTimer: ReturnType<typeof setTimeout> | undefined;
  /** What shows the files a terminal asks to open (onOpen). */
  private opener: ((m: string, terminal: string, files: OpenFile[]) => void) | undefined;

  constructor(connection: TermConnection) {
    this.connection = connection;
    connection.onMessage = (msg) => this.message(msg);
    connection.onConnection = (up) => {
      if (!up) {
        this.cancelScheduledPublish();
        this.pendingPublish.clear();
        for (const m of [...this.layouts.keys()]) this.retireLayout(m, true);
        this.clearClosings();
        this.clearAgentGone();
        for (const m of new Set([...this.subscribed, ...this.store.backends.keys()])) {
          this.store.forget(m);
          this.trackPlaces(m);
        }
      }
      useTerms.setState({ connected: up });
      for (const l of [...this.listeners]) l(up);
      this.publish();
    };
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.connection.start();
  }

  /** Shows the files a terminal's `<slug> open` asks for with fn (the
   * page's one), and tells the hub the page shows them. */
  onOpen(fn: (m: string, terminal: string, files: OpenFile[]) => void): () => void {
    this.opener = fn;
    this.connection.acceptOpens();
    return () => {
      if (this.opener === fn) this.opener = undefined;
    };
  }

  /** Calls fn when the connection comes (true) or goes. */
  onConnection(fn: (up: boolean) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Calls fn whenever a machine's terminals are there: its backend sent
   * their snapshot, the first time and after the machine or its terminal
   * core was away, which ends the streams without ending the connection. */
  onTerminals(m: string, fn: () => void): () => void {
    const set = this.arrivals.get(m) ?? new Set();
    this.arrivals.set(m, set.add(fn));
    return () => {
      set.delete(fn);
      if (!set.size && this.arrivals.get(m) === set) this.arrivals.delete(m);
    };
  }

  /** Follows a machine's terminals: the hub installs and starts its
   * terminal core. Kept for the page's life. */
  subscribe(m: string) {
    if (this.subscribed.has(m)) return;
    this.subscribed.add(m);
    this.connection.subscribe(m);
    this.publish(m);
  }

  isSubscribed(m: string): boolean {
    return this.subscribed.has(m);
  }

  /** The machines followed, in the order they were first followed. */
  subscribedMachines(): string[] {
    return [...this.subscribed];
  }

  /** Clears per-connection sync state when a machine's backend leaves ready
   * (offline, rebooting, disabled), while preserving the loaded layout so
   * workspaces, open file tabs and agent metadata survive until reconnect. */
  private resetMachineSession(m: string) {
    this.retireLayout(m, false);
    this.clearClosings(m);
    this.clearAgentGone(m);
  }

  private clearAgentGone(m?: string) {
    for (const [key, entry] of [...this.agentGone]) {
      if (m !== undefined && !key.startsWith(`${m}\n`)) continue;
      clearTimeout(entry.timer);
      this.agentGone.delete(key);
    }
  }

  private session(m: string) {
    const entry = this.layouts.get(m);
    return entry?.kind === 'live' ? entry : undefined;
  }

  // An offline machine keeps showing its tabs. A disconnected window
  // retains its last document only as a fallback for an empty core.
  private retireLayout(m: string, hide: boolean) {
    const entry = this.layouts.get(m);
    if (!entry) return;
    const prior = entry.kind === 'live' ? entry.previous : entry.layout;
    const layout = prior && prior !== visibleLayout(entry) ? this.display(m).view.restore(prior) : prior;
    if (layout) this.layouts.set(m, { kind: hide || !visibleLayout(entry) ? 'hidden' : 'offline', layout });
    else this.layouts.delete(m);
    if (entry.kind === 'live') {
      entry.retire();
      this.notifySettled();
    }
  }

  /** A machine that is gone: no longer followed. */
  forget(m: string) {
    // Hiding terminals retires the subscription but preserves this device's view.
    if (!Object.hasOwn(useStore.getState().machines, m)) this.displays.get(m)?.view.forget();
    this.displays.delete(m);
    this.resetMachineSession(m);
    this.subscribed.delete(m);
    this.pendingPublish.delete(m);
    if (!this.pendingPublish.size) this.cancelScheduledPublish();
    this.connection.unsubscribe(m);
    this.layouts.delete(m);
    this.store.forget(m);
    this.trackPlaces(m);
    clearDismissedForMachine(m);
    this.publish(m);
  }

  private readonly displays = new Map<string, Presentations>();
  private display(m: string) {
    let value = this.displays.get(m);
    if (!value) this.displays.set(m, (value = new Presentations(m)));
    return value;
  }
  presented(m: string) {
    return this.displays.get(m)?.layout ?? this.layout(m);
  }
  closingPresentations(m: string) {
    return this.displays.get(m)?.closingPanes ?? false;
  }
  presentationKey(m: string, key: string, windowId?: string) {
    return this.displays.get(m)?.replacement(key, windowId) ?? key;
  }
  editTab(m: string, ws: string, index: number, change: (l: L.Layout, index: number) => L.Layout) {
    const tab = this.presented(m)?.workspaces.find((w) => w.id === ws)?.tabs[index];
    if (!tab || L.hasHeld(tab)) return false;
    return this.mutate(m, (l) => {
      const i = l.workspaces.find((w) => w.id === ws)?.tabs.findIndex((t) => t === tab);
      return i === undefined || i < 0 ? l : change(l, i);
    });
  }
  /** Navigation applies to the visible revision even during a refresh.
   * A pane hosted in a separate window only changes focus inside its tab. */
  navigate(m: string, target: { workspace: string; tab?: number } | { pane: string } | { split: string; ratio: number }) {
    const shown = this.presented(m);
    if (!shown) return;
    const before = this.layout(m);
    const display = this.display(m);
    let after = before;
    if ('split' in target) {
      if (before) after = L.setRatio(before, target.split, target.ratio);
    } else {
      let held: string | undefined;
      if ('pane' in target) {
        const { pane } = target;
        if (L.isHeld(pane)) held = pane;
        else if (before) after = L.focusPane(before, pane, !tabWindows(m, shown).has(pane));
      } else {
        const ws = shown.workspaces.find((w) => w.id === target.workspace);
        if (!ws) return;
        const tab = ws.tabs[target.tab ?? ws.selected];
        if (tab && L.hasHeld(tab)) held = tab.focused;
        else if (before && target.tab === undefined) after = L.selectWorkspace(before, ws.id);
        else if (before && tab) {
          const index = before.workspaces.find((w) => w.id === ws.id)?.tabs.findIndex((t) => t.id === tab.id);
          if (index !== undefined) after = L.selectTab(before, ws.id, index);
        }
      }
      if (display.select(held) && after === before) this.publish(m);
    }
    if (before && after && before !== after) this.changeView(m, before, after);
  }

  private changeView(m: string, before: L.Layout, after: L.Layout) {
    const entry = this.layouts.get(m);
    if (!entry || entry.kind === 'hidden') return false;
    const optimistic = entry.kind === 'live' && entry.previous !== before;
    if (entry.kind === 'live') {
      if (!entry.navigate(after)) return false;
    } else entry.layout = after;
    const display = this.display(m);
    display.changing(before, after);
    display.view.remember(after, optimistic ? before : undefined);
    this.publish(m);
    return true;
  }

  followDocument(m: string, key: string, from: string, to: string, fields: Record<string, unknown>) {
    this.display(m).follow(key, from, to, fields);
  }
  refreshDisplay(m: string) {
    this.display(m).project(this.layout(m), this.syncedVersion(m) !== undefined, true);
    this.publish(m);
  }

  /** Apply only the shared portion to the session. Never use the projection
   * as a write base, even if it contains an entire synthetic workspace. */
  async closePresentations(m: string, keys: string[], workspaces: string[] = [], replace?: (layout: L.Layout) => L.Layout) {
    const layout = this.presented(m);
    if (!layout) return false;
    const display = this.display(m);
    const source = this.layout(m);
    const shared = keys.filter((k) => !L.isHeld(k));
    if (!keys.every((key) => L.locate(layout, key))) return false;
    const valid = (l: L.Layout) => shared.every((key) => display.matches(l, key, L.findLeaf(layout, key)!));
    const finish = display.closing(layout, keys);
    const spaces = workspaces.filter((id) => {
      const ws = source?.workspaces.find((w) => w.id === id);
      return (
        ws &&
        ws.tabs.every((t) => L.tabPanes(t).every((k) => shared.includes(k))) &&
        (ws.tabs.length || layout.workspaces.some((w) => w.id === id && !w.tabs.length))
      );
    });
    const write = shared.length > 0 || spaces.length > 0;
    let result: WriteOutcome = 'committed';
    if (write) {
      let replacement: L.Leaf | null = null;
      result = await this.mutateReported(
        m,
        (l) => {
          if (!valid(l)) return l;
          if (replace) {
            const next = replace(l);
            replacement = L.findLeaf(next, shared[0]);
            return next;
          }
          let next = shared.reduce((v, k) => L.closePane(v, k), l);
          for (const id of spaces) next = L.closeWorkspace(next, id);
          return next;
        },
        (l) =>
          replace
            ? L.findLeaf(l, shared[0]) === replacement
            : shared.every((k) => !L.locate(l, k)) && spaces.every((id) => !L.hasWorkspace(l, id)),
      );
    }
    if (this.displays.get(m) !== display) return false;
    finish(result);
    this.refreshDisplay(m);
    this.notifySettled();
    if (result !== 'committed' && this.session(m)?.refused) this.loadLayout(m);
    return result === 'committed' ? { source, panes: shared, workspaces: spaces } : false;
  }
  pinDraft(m: string, uri: string) {
    this.mutate(m, (l) => {
      let next = l;
      for (const { key, view } of L.layoutViews(l))
        if (this.presentationKey(m, key) === key && view.preview === true && documentOf(m, view) === uri && documentGuard(uri))
          next = L.setViewFields(next, key, { preview: false });
      return next;
    });
  }
  /** A machine's layout, once read. */
  layout(m: string): L.Layout | undefined {
    return visibleLayout(this.layouts.get(m));
  }

  private beginSession(m: string) {
    const prior = this.layouts.get(m);
    if (prior?.kind === 'live') return prior;
    const session = new LayoutSession(prior);
    this.layouts.set(m, session);
    return session;
  }

  /** Bind an early action to the first snapshot. A retained document
   * belongs to an already retired connection and can only be displayed. */
  private placementSession(m: string) {
    const entry = this.layouts.get(m);
    if (entry) return entry.kind === 'live' && entry.available ? entry : undefined;
    if (this.store.backends.get(m)?.phase === 'error') return;
    return this.beginSession(m);
  }

  capturePlacement(m: string) {
    const session = this.placementSession(m);
    return () => !!session && session.available && this.session(m) === session;
  }

  async whenLayoutLoaded(m: string, signal?: AbortSignal): Promise<() => L.Layout | undefined> {
    const unavailable = () => undefined;
    if (signal?.aborted) return unavailable;
    const session = this.placementSession(m);
    if (!session || (!session.ready && !(await session.whenReady(signal)))) return unavailable;
    return () => (!signal?.aborted && session.ready && this.session(m) === session ? session.visible : undefined);
  }

  /** A cached layout can remain visible after the core disconnected. */
  layoutSynced(m: string): boolean {
    return !!this.session(m)?.ready;
  }

  /** A pending confirmation belongs to one synchronized terminal session,
   * even if the next snapshot repeats every address and layout id. */
  layoutSession(m: string): symbol | undefined {
    const session = this.session(m);
    return session?.ready ? session.id : undefined;
  }

  /** A write reply can change inspection eligibility without a render. */
  onLayoutSettled(fn: () => void) {
    this.settledListeners.add(fn);
    return () => this.settledListeners.delete(fn);
  }

  /** A delegated read can name only a settled revision of this session. */
  syncedVersion(m: string): number | undefined {
    return this.session(m)?.committed;
  }

  whenSynchronized(m: string, signal: AbortSignal): Promise<boolean> {
    return this.session(m)?.whenSynchronized(signal) ?? Promise.resolve(false);
  }

  terminal(m: string, address: string): TerminalRecord | undefined {
    return this.store.terminal(m, address);
  }

  call(m: string, method: string, params: Record<string, unknown> = {}) {
    return this.connection.call(m, method, params);
  }

  private cancelScheduledPublish() {
    if (this.publishRaf !== undefined) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.publishRaf);
      this.publishRaf = undefined;
    }
    if (this.publishTimer !== undefined) {
      clearTimeout(this.publishTimer);
      this.publishTimer = undefined;
    }
  }

  private schedulePublish(m: string) {
    this.pendingPublish.add(m);
    if (this.publishRaf !== undefined || this.publishTimer !== undefined) return;
    const hidden = typeof commandWindow()?.document !== 'undefined' && commandWindow()?.document.hidden;
    if (!hidden && typeof requestAnimationFrame === 'function') {
      this.publishRaf = requestAnimationFrame(() => this.flushPublish());
      // Fallback if the page hides before the next animation frame fires.
      this.publishTimer = setTimeout(() => this.flushPublish(), 100);
    } else {
      this.publishTimer = setTimeout(() => this.flushPublish(), 16);
    }
  }

  /** Flushes any frame-coalesced terminal metadata updates immediately. */
  flushPublish() {
    this.cancelScheduledPublish();
    if (!this.pendingPublish.size) return;
    const ids = [...this.pendingPublish];
    this.pendingPublish.clear();
    this.publish(ids);
  }

  private publish(machine?: string | readonly string[], placeChanged = false) {
    const state = useTerms.getState();
    const prev = state.machines;
    const prevLayouts = state.layouts;
    let machines: Record<string, MachineTerms> | undefined;
    let layouts: Record<string, L.Layout | undefined> | undefined;
    let changed = placeChanged;
    let layoutsChanged = false;
    let ids: Iterable<string>;
    if (machine === undefined) {
      this.cancelScheduledPublish();
      this.pendingPublish.clear();
      ids = new Set([...this.subscribed, ...this.store.backends.keys(), ...Object.keys(prev)]);
    } else if (typeof machine === 'string') {
      if (this.pendingPublish.size) {
        this.pendingPublish.add(machine);
        ids = [...this.pendingPublish];
        this.pendingPublish.clear();
        this.cancelScheduledPublish();
      } else {
        ids = [machine];
      }
    } else {
      ids = machine;
    }
    for (const m of ids) {
      const old = Object.hasOwn(prev, m) ? prev[m] : undefined;
      const backend = this.store.backends.get(m);
      if (!this.subscribed.has(m) && !backend) {
        if (old) {
          machines ??= { ...prev };
          delete machines[m];
          changed = true;
        }
        if (Object.hasOwn(prevLayouts, m)) {
          layouts ??= { ...prevLayouts };
          delete layouts[m];
          layoutsChanged = true;
        }
        continue;
      }
      const map = this.store.recordsOf(m);
      const terminals = old && sameRecordsMap(old.terminals, map) ? old.terminals : mapToRecord(map);
      const layout = this.display(m).project(this.layout(m), this.syncedVersion(m) !== undefined);
      const layoutDiffers = !Object.hasOwn(prevLayouts, m) || prevLayouts[m] !== layout;
      if (layoutDiffers) {
        layouts ??= { ...prevLayouts };
        Object.defineProperty(layouts, m, { value: layout, enumerable: true, configurable: true });
        layoutsChanged = true;
      }
      if (old && old.backend === backend && old.layout === layout && old.terminals === terminals) continue;
      machines ??= { ...prev };
      Object.defineProperty(machines, m, { value: { backend, terminals, layout }, enumerable: true, configurable: true });
      changed = true;
    }
    if (changed || layoutsChanged) {
      useTerms.setState({ machines: machines ?? { ...prev }, layouts: layouts ?? prevLayouts });
    }
  }

  private message(msg: Record<string, unknown>) {
    const m = msg.m;
    if (typeof m !== 'string') return;
    if (msg.t === 'open') {
      const o = parseOpen(msg);
      if (o) this.opener?.(o.m, o.terminal, o.files);
      return;
    }
    if (!this.subscribed.has(m) || (msg.t !== 'backend' && this.store.backends.get(m)?.phase !== 'ready')) return;
    // A restart or replacement may report the same pid and start time on an older core.
    const eventType = msg.t === 'event' ? String(msg.type) : undefined;
    const termEvent = msg.t === 'event' && typeof msg.terminal === 'string' ? eventType : undefined;
    const isImmediateEvent =
      eventType === 'doc' ||
      termEvent === 'created' ||
      termEvent === 'restarted' ||
      termEvent === 'removed' ||
      termEvent === 'finished' ||
      termEvent === 'lost' ||
      termEvent === 'agent';
    if (
      termEvent &&
      (termEvent === 'restarted' ||
        termEvent === 'removed' ||
        termEvent === 'finished' ||
        termEvent === 'lost' ||
        (termEvent === 'created' && this.store.terminal(m, msg.terminal as string) !== undefined))
    ) {
      const address = msg.terminal as string;
      this.unwatch(m + '\n' + address);
      const session = this.session(m);
      session?.bumpTerminal(address);
      session?.resuming.delete(address);
      session?.replacements.delete(address);
    }
    const dirty = this.store.apply(msg);
    if (msg.t === 'event' && eventType === 'doc') {
      const data = (msg.data ?? {}) as Record<string, unknown>;
      if (data.name === L.LAYOUT_DOCUMENT && typeof data.version === 'number') {
        if (this.session(m)?.announce(data.version)) this.loadLayout(m);
      }
      return;
    }
    if (msg.t === 'event' && !isImmediateEvent && !dirty) return;
    if (msg.t === 'backend') {
      if (msg.state === 'error' || (msg.state === 'starting' && !this.session(m)?.awaitingSnapshot)) this.resetMachineSession(m);
      if (msg.state === 'ready' || msg.state === 'starting') this.beginSession(m);
    }
    this.trackPlaces(m, msg.t === 'event' && typeof msg.terminal === 'string' ? msg.terminal : undefined);
    if (msg.t === 'snapshot') {
      const session = this.beginSession(m);
      session.snapshot();
      this.clearClosings(m);
      this.clearAgentGone(m);
      for (const fn of [...(this.arrivals.get(m) ?? [])]) fn();
      if (this.session(m) === session) this.loadLayout(m);
    } else if (this.layoutSynced(m)) this.watchLabels(m, msg);
    if (msg.t === 'event') {
      const address = msg.terminal;
      // A terminal that ends with its core keeps its pane: the layout
      // brings it back when the core runs again (restore.ts).
      const kept = msg.type === 'finished' && typeof address === 'string' && endedWithCore(this.store.terminal(m, address));
      if (this.layoutSynced(m) && (msg.type === 'removed' || msg.type === 'finished') && typeof address === 'string' && !kept) {
        if (msg.type === 'finished') this.sayExit(m, address);
        this.mutate(m, (l) => L.closePane(l, address));
        if (msg.type === 'finished') void this.call(m, 'terminal.rm', { terminal: address }).catch(() => {});
      }
    }
    const restartedAddress = msg.t === 'event' && msg.type === 'restarted' && typeof msg.terminal === 'string' ? msg.terminal : undefined;
    if (this.layoutSynced(m)) this.remember(m, restartedAddress ? new Set([restartedAddress]) : undefined);
    else if (restartedAddress) this.session(m)?.pendingRestarts.add(restartedAddress);
    if (msg.t === 'event' && !isImmediateEvent) this.schedulePublish(m);
    else this.publish(m);
  }

  /** A machine whose layout was never written starts with a workspace to
   * open terminals in: one without a name or a directory, shown as the
   * home directory (L.workspaceTitle). A layout the user closed every
   * workspace of stays empty: the next pane opened makes one (mutate). */
  private firstWorkspace(l: L.Layout, written: boolean): L.Layout {
    return written || l.workspaces.length ? l : L.createWorkspace(l, L.newId(), '');
  }

  private loadLayout(m: string, tries = 0) {
    const session = this.session(m);
    if (!session) return;
    const current = session.beginRead();
    // A refreshed snapshot during a write is read after the batch settles.
    if (!current) return;
    const retry = () => {
      if (!current()) return;
      session.retry(tries + 1, () => this.loadLayout(m, tries + 1));
      if (session.refused) this.notifySettled();
    };
    this.call(m, 'doc.get', { name: L.LAYOUT_DOCUMENT }).then((doc) => {
      if (!current()) return;
      const version = doc.version;
      if (!session.accepts(version) || doc.value === undefined || (doc.value === null && version !== 0)) return retry();
      const parsed = L.readLayoutDocument(doc.value);
      const view = this.display(m).view;
      const rawRead = view.restore(parsed.layout);
      if (parsed.kind === 'partial') {
        // A lossy projection can display surviving panes. It must never
        // replace the document, prune data or authorize closing a terminal.
        session.receive(version, rawRead, 'partial');
        this.publish(m);
        this.notifySettled();
        return;
      }
      const records = this.store.terminals(m);
      const docPresent = doc.value !== null;
      const previous = session.previous;
      const read =
        !docPresent &&
        (!records.length || session.replacements.size || session.restoring.size) &&
        previous?.workspaces.some((w) => w.tabs.length)
          ? previous
          : rawRead;
      if (docPresent) view.remember(read);
      const named = new Set(L.layoutTerminals(read));
      const back = new Set<string>();
      if (session.recovery(version) !== 'uncertain') this.settleReplacements(m, session, named, current, back);
      if (!current()) return;
      session.receive(version, read, 'complete');
      this.watchLabels(m, { t: 'snapshot' });
      if (session.canRestore) {
        const live = new Set(records.filter((r) => isLive(r) || keptWhileRestarting(r)).map((r) => r.address));
        // One empty-core restore may already have populated the snapshot
        // while its siblings still wait for their launch replies.
        for (const old of session.restoring.keys()) if (named.has(old)) live.add(old);
        for (const a of named) if (endedWithCore(this.store.terminal(m, a))) back.add(a);
        for (const a of missingOnEmptyCore(read, records)) back.add(a);
        for (const a of back) live.add(a);
        const layout = this.firstWorkspace(L.pruneLayout(read, live), docPresent || read !== rawRead);
        if (parsed.migrate || !L.sameLayout(layout, rawRead)) this.save(m, session, layout, L.sharedLayout(layout));
        for (const a of back) {
          if (!session.ready) return;
          this.restore(m, session, a, workspaceCwdOf(read, a));
        }
        if (!session.ready) return;
        this.remember(m, session.pendingRestarts);
        session.pendingRestarts.clear();
      }
      session.resumeDeferred();
      this.publish(m);
      this.notifySettled();
    }, retry);
  }

  private save(m: string, session: LayoutSession, layout: L.Layout, value: SharedLayout, receipt?: WriteReceipt) {
    const write = session.change(layout, value, receipt);
    if (!write) return;
    const send = (value: SharedLayout, version: number) => {
      this.call(m, 'doc.set', { name: L.LAYOUT_DOCUMENT, value, version }).then(
        (doc) => finish({ kind: 'saved', version: doc.version }),
        (e: { kind?: string }) => finish({ kind: 'refused', code: e?.kind }),
      );
    };
    const finish = (reply: LayoutReply) => {
      if (this.session(m) !== session) return;
      const result = session.reply(reply);
      if (!result) return;
      const confirmed = session.previous;
      if (confirmed && session.replacements.size && (result.kind === 'again' || (result.saved && !result.reload))) {
        this.settleReplacements(m, session, new Set(L.layoutTerminals(confirmed)), () => session.ready && session.previous === confirmed);
      }
      if (result.kind === 'again') {
        if (this.session(m) === session) send(result.value, result.version);
        return;
      }
      if (result.saved && confirmed) this.display(m).view.remember(confirmed);
      for (const fn of result.waiters) fn(result.saved && this.session(m) === session);
      this.notifySettled();
      if (result.reload && this.session(m) === session) this.loadLayout(m);
    };
    send(write.value, write.version);
  }

  /** Cancellation leaves the active batch and other consumers alone. */
  whenWritten(m: string, signal?: AbortSignal): Promise<boolean> {
    return this.session(m)?.whenWritten(signal) ?? Promise.resolve(false);
  }

  /** Releasing a program or a draft requires the acknowledged layout.
   * On refusal, recover the core's document without replaying the action. */
  async whenLayoutCommitted(m: string, signal?: AbortSignal): Promise<() => L.Layout | undefined> {
    const session = this.session(m);
    if (!session || !(await session.whenWritten(signal))) {
      if (!signal?.aborted && session?.ready && session.refused) this.loadLayout(m);
      return () => undefined;
    }
    if (!session.ready && !(await session.whenReady(signal))) return () => undefined;
    return () => (!signal?.aborted && this.session(m) === session && session.committed !== undefined ? session.visible : undefined);
  }

  /** Only a confirmed document decides which shell won. An inconclusive
   * reply keeps its candidate recoverable until a later revision arrives. */
  private settleReplacements(
    m: string,
    session: LayoutSession,
    named: ReadonlySet<string>,
    authoritative: () => boolean,
    missing?: Set<string>,
  ) {
    for (const [address, { old, current }] of session.replacements) {
      if (!authoritative()) return;
      // An intermediate acknowledgement can adopt a shell. Absence says
      // nothing about one still queued for the next write in this batch.
      if (session.writing && !named.has(address)) continue;
      session.replacements.delete(address);
      if (named.has(address)) {
        if (!named.has(old) && (!session.writing || L.unplaced(session.visible, old)) && endedWithCore(this.terminal(m, old))) {
          void this.call(m, 'terminal.rm', { terminal: old }).catch(() => {});
        }
      } else {
        if (current()) void this.kill(m, address);
        if (named.has(old) && !this.terminal(m, old)) missing?.add(old);
      }
    }
  }

  private notifySettled() {
    for (const fn of this.settledListeners) fn();
  }

  /** Changes a machine's layout once it was read, and saves it when that
   * changed it. Returns whether it changed. */
  mutateReported(m: string, change: (l: L.Layout) => L.Layout, included: (l: L.Layout) => boolean): Promise<WriteOutcome> {
    return new Promise((resolve) => {
      if (!this.mutate(m, change, { included, finish: resolve })) resolve('rejected');
    });
  }

  mutate(m: string, change: (l: L.Layout) => L.Layout, receipt?: WriteReceipt): boolean {
    const session = this.session(m);
    const before = session?.visible;
    if (!session?.ready || !before) return false;
    let after = change(before);
    // A pane opened where every workspace was closed gets a workspace, as
    // a machine's first one: the layout's functions place panes in one.
    if (!before.workspaces.length && L.sameLayout(after, before)) {
      const placed = change(L.createWorkspace(before, L.newId(), ''));
      if (placed.workspaces.some((w) => w.tabs.length)) after = placed;
    }
    if (!session.ready || session.visible !== before || L.sameLayout(after, before)) return false;
    if (L.layoutViews(after).some((v) => L.isHeld(v.key))) return false;
    // A compound command such as opening an existing file may resolve
    // to navigation alone. Never turn it into a layout revision.
    const value = L.sharedLayout(after);
    if (L.jsonEqual(L.sharedLayout(before), value)) return !receipt && this.changeView(m, before, after);
    this.display(m).changing(before, after);
    this.save(m, session, after, value, receipt);
    if (this.session(m) !== session) return false;
    for (const address of L.layoutTerminals(after)) {
      const key = m + '\n' + address;
      if (this.closing.has(key) && !L.locate(before, address)) this.cancelClose(m, address);
    }
    this.publish(m);
    return true;
  }

  /** Starts a terminal in place of one that ended with its core, in the
   * directory that one started in (or its workspace's directory when the old
   * record is gone), once: the page whose layout still names the old one when
   * its terminal runs has it take the place, and another page's ends again. */
  private restore(m: string, session: LayoutSession, old: string, fallbackCwd?: string) {
    if (session.restoring.has(old)) return;
    const request = {};
    session.restoring.set(old, request);
    const cwd = this.store.terminal(m, old)?.cwd ?? fallbackCwd;
    const params: Record<string, unknown> = { keep: true, display: currentDisplay() };
    if (typeof cwd === 'string' && cwd) params.cwd = cwd;
    const curLayout = this.layout(m);
    const at = curLayout ? L.locate(curLayout, old) : null;
    const ws = at ? curLayout!.workspaces[at.workspace] : undefined;
    if (ws) params.workspace = ws.id;
    this.call(m, 'terminal.run', params).then(
      (rec) => {
        if (this.session(m) !== session) return;
        const address = typeof rec.address === 'string' ? rec.address : undefined;
        if (!address) return void session.restoring.delete(old);
        const current = this.guardRecord(m, address, { ...rec, address });
        session.withLayout(request, () => {
          if (!session.restoring.delete(old)) return;
          const previous = this.store.terminal(m, old);
          if (this.terminal(m, address) && !current()) return;
          if (
            !session.canRestore ||
            (previous && isLive(previous) && old !== address) ||
            !this.mutate(m, (l) => replaceTerminal(l, old, address))
          ) {
            if (session.ready && current() && L.unplaced(session.visible, address)) void this.kill(m, address);
            return;
          }
          if (old !== address) session.replacements.set(address, { old, current });
        });
      },
      () => void session.restoring.delete(old),
    );
  }

  /** Keeps what the layout remembers of its terminals' agents current (restore.ts). */
  private remember(m: string, restarted?: ReadonlySet<string>) {
    if (!this.session(m)?.canRestore) return;
    const now = Date.now();
    this.mutate(m, (l) =>
      rememberAgents(
        l,
        (a) => this.store.terminal(m, a),
        (a) => {
          const key = `${m}\n${a}`;
          if (agentOf(this.store.terminal(m, a))) {
            const existing = this.agentGone.get(key);
            if (existing) clearTimeout(existing.timer);
            this.agentGone.delete(key);
            return false;
          }
          const existing = this.agentGone.get(key);
          if (existing === undefined) {
            const timer = setTimeout(() => this.remember(m), AGENT_FORGET_MS + 100);
            this.agentGone.set(key, { since: now, timer });
            return false;
          }
          if (now - existing.since < AGENT_FORGET_MS) return false;
          clearTimeout(existing.timer);
          this.agentGone.delete(key);
          return true;
        },
        restarted?.size ? (a) => restarted.has(a) : undefined,
      ),
    );
  }

  /** An explicit recovery choice or program restart. A new shell must
   * still validate the selected ID before the layout claim. */
  requestResume(m: string, address: string, ref: SessionRef): boolean {
    const program = this.programOf(m, address);
    if (!program || (program.foreground !== undefined && program.foreground !== program.pid) || !resumeArgv(ref.kind, ref.id)) return false;
    return this.mutate(m, (layout) => withResume(layout, address, ref, program));
  }

  /** Resolve before claiming so closing a page while waiting leaves the
   * request intact. Only the page that commits the claim submits input. */
  resumeAgent(m: string, address: string, pane: ResumeTarget) {
    const session = this.session(m);
    if (!session) return;
    const pending = session.resuming.get(address);
    if (pending && this.sameProgram(m, address, pending.program)) {
      pending.pane = pane;
      return;
    }
    const program = this.programOf(m, address);
    if (!program || (program.foreground !== undefined && program.foreground !== program.pid)) return;
    const cwd = this.directory(m, address);
    const request: ResumeRequest = { pane, program };
    session.resuming.set(address, request);

    // Both replies belong to this request. A remount of the same program
    // hands it to the new pane, while a restart retires it even on pid reuse.
    const finish = () => {
      if (session.resuming.get(address) === request) session.resuming.delete(address);
    };
    const accept = (use: (layout: L.Layout) => void) => {
      if (this.session(m) !== session) return;
      session.withLayout(request, (layout) => {
        if (session.resuming.get(address) !== request) return;
        if (
          !request.pane.attached ||
          !this.sameProgram(m, address, program) ||
          this.directory(m, address) !== cwd ||
          !L.locate(layout, address)
        )
          return finish();
        use(layout);
      });
    };
    const take = (layout: L.Layout, confirmed?: { agent: string; session: string }) => {
      const taken = takeResume(layout, address, confirmed);
      if (!taken || !this.mutate(m, () => taken.layout) || !taken.command || !session.writing) return finish();
      const command = taken.command;
      session.writing.waiters.add((ok) => {
        if (!ok) return finish();
        accept(() => {
          finish();
          request.pane.type(command + '\r');
        });
      });
    };
    accept((layout) => {
      const asked = resumeSession(layout, address);
      if (!asked) return take(layout);
      void confirmSession(m, asked.agent, asked.session, cwd).then((ok) => {
        accept((current) => {
          const next = resumeSession(current, address);
          if (next?.agent !== asked.agent || next.session !== asked.session) return finish();
          if (!ok) showToast(t('terms.unverifiedSession'), 'warning');
          take(current, ok ? asked : undefined);
        });
      });
    });
  }

  /** Capture the program before confirming a restart. A connection
   * change invalidates even a matching pid on a new core. */
  guardProgram(m: string, address: string) {
    const session = this.layoutSession(m);
    const current = this.guardRecord(m, address);
    return () => session !== undefined && session === this.layoutSession(m) && current();
  }

  private guardRecord(m: string, address: string, started?: TerminalRecord) {
    const session = this.session(m);
    const epoch = session?.terminalEpoch(address) ?? 0;
    const original = this.terminal(m, address);
    const program = runningProgram(started) ?? runningProgram(original);
    // Older records can omit the pid, and restarts can reuse both pid and
    // created_ms. Bind to the session's terminal epoch alongside the record.
    return () => {
      if (session && (this.session(m) !== session || session.terminalEpoch(address) !== epoch)) return false;
      return program ? this.sameProgram(m, address, program) : !!original && isLive(original) && this.terminal(m, address) === original;
    };
  }

  /** What a live terminal runs: its program's pid and, when the core says,
   * that of the program in its foreground. */
  private programOf(m: string, address: string): RunningProgram | undefined {
    return runningProgram(this.store.terminal(m, address));
  }

  /** Whether a terminal is live and runs what it ran then: the same
   * program, with the same program in its foreground, or its own (its shell
   * waits at its prompt), or none the core says. */
  private sameProgram(m: string, address: string, then: RunningProgram): boolean {
    const now = this.programOf(m, address);
    if (!now || now.pid !== then.pid || now.started !== then.started) return false;
    return now.foreground === undefined || now.foreground === now.pid || now.foreground === then.foreground;
  }

  /** A local close belongs to its undo group.
   * No other client should act on it before the pane removal commits. */
  async closeLater(m: string, address: string, deadline: number, owner: number): Promise<void> {
    const key = m + '\n' + address;
    const pending = this.watchClosing(m, address, String(deadline), owner);
    if (!pending) return;
    // The undo record precedes the synchronous layout mutation.
    if (!L.unplaced(this.layout(m), address)) await Promise.resolve();
    if (this.session(m)?.writing) await this.whenWritten(m);
    if (this.closing.get(key) !== pending) return;
    if (!this.canEnd(m, address, pending)) return this.unwatch(key);
    // The local undo timer remains responsible if publishing the label fails.
    await this.labelClose(m, address, pending.value).catch(() => {});
  }

  extendClose(m: string, address: string, deadline: number, group: number) {
    const pending = this.closing.get(m + '\n' + address);
    if (pending?.kind === 'waiting' && pending.owner === group && pending.current()) void this.closeLater(m, address, deadline, group);
  }

  closingAt(m: string, address: string): number | undefined {
    const pending = this.closing.get(m + '\n' + address);
    if (pending?.kind === 'waiting' && pending.current()) return Number(pending.value);
  }

  /** Keeps a terminal closeLater would end: its pane is back. */
  cancelClose(m: string, address: string) {
    const key = m + '\n' + address;
    const pending = this.closing.get(key);
    this.unwatch(key);
    if (pending?.current()) void this.labelClose(m, address, '').catch(() => {});
  }

  private labelClose(m: string, address: string, value: string) {
    const labels = this.store.terminal(m, address)?.labels;
    return this.call(m, 'terminal.label', {
      terminal: address,
      labels: { ...(labels && typeof labels === 'object' ? labels : {}), [CLOSING_LABEL]: value },
    });
  }

  private watchLabels(m: string, msg: Record<string, unknown>) {
    const records =
      msg.t === 'snapshot'
        ? this.store.terminals(m)
        : msg.t === 'event' && (msg.type === 'labels' || msg.type === 'created') && typeof msg.terminal === 'string'
          ? [this.store.terminal(m, msg.terminal)].filter((r) => r !== undefined)
          : [];
    for (const r of records) {
      const value = (r.labels as Record<string, unknown> | undefined)?.[CLOSING_LABEL];
      const key = m + '\n' + r.address;
      const pending = this.closing.get(key);
      if (typeof value === 'string' && value) {
        if (pending?.value !== value) this.watchClosing(m, r.address, value, 'label');
      } else if (pending?.kind === 'waiting') {
        // A different client brought it back. Clearing our own failed
        // close label must leave its Retry action available.
        this.unwatch(key);
      }
    }
  }

  private watchClosing(m: string, address: string, value: string, owner: CloseOwner) {
    const key = m + '\n' + address;
    this.unwatch(key);
    const deadline = Number(value);
    const current = this.guardProgram(m, address);
    if (!Number.isFinite(deadline) || !current()) return;
    const pending: Closing = {
      kind: 'waiting',
      owner,
      value,
      current,
      timer: setTimeout(
        async () => {
          await this.whenWritten(m);
          if (this.closing.get(key) !== pending) return;
          if (!current() || this.syncedVersion(m) === undefined) return this.unwatch(key);
          if (!L.unplaced(this.layout(m), address)) return this.cancelClose(m, address);
          void this.endClosed(m, address, pending);
        },
        Math.max(0, deadline - Date.now()),
      ),
    };
    this.closing.set(key, pending);
    return pending;
  }

  private canEnd(m: string, address: string, target: Closing) {
    return target.current() && this.syncedVersion(m) !== undefined && L.unplaced(this.layout(m), address);
  }

  private unwatch(key: string): undefined {
    const c = this.closing.get(key);
    if (c?.kind === 'waiting') clearTimeout(c.timer);
    this.closing.delete(key);
  }

  private clearClosings(m?: string) {
    for (const key of this.closing.keys()) if (m === undefined || key.startsWith(m + '\n')) this.unwatch(key);
  }

  /** The directory of a terminal: where its user is (core/terminalPlace.ts: its
   * shell's, or that of a program which stayed where it started; not that
   * of a program walking a tree), else the one it started in. */
  directory(m: string, address: string | undefined): string | undefined {
    if (!address) return undefined;
    const dir = this.places.get(`${m}\n${address}`)?.dir;
    if (dir) return dir;
    const cwd = this.store.terminal(m, address)?.cwd;
    return typeof cwd === 'string' && cwd ? cwd : undefined;
  }

  /** Works out the places of a machine's terminals after their records
   * changed: of one terminal, or of all (a snapshot; none left when the
   * machine is forgotten or its backend is not ready). */
  private trackPlaces(m: string, address?: string) {
    const now = Date.now();
    const one = (a: string) => {
      const key = `${m}\n${a}`;
      const r = this.store.terminal(m, a);
      clearTimeout(this.settling.get(key));
      this.settling.delete(key);
      if (!r) return void this.places.delete(key);
      const place = nextPlace(this.places.get(key), r, now);
      this.places.set(key, place);
      if (!place.seen) return;
      // A program that is where it was first seen by then gives the place.
      this.settling.set(
        key,
        setTimeout(
          () => {
            this.settling.delete(key);
            const p = this.places.get(key);
            const next = p && settled(p, Date.now());
            if (!p || next === p) return;
            this.places.set(key, next!);
            this.publish(m, true);
          },
          Math.max(0, place.seen.at + SETTLE_MS - now),
        ),
      );
    };
    if (address) return one(address);
    const live = new Set(this.store.terminals(m).map((r) => r.address));
    for (const key of [...this.places.keys()]) {
      const [km, a] = key.split('\n');
      if (km === m && !live.has(a)) one(a);
    }
    for (const a of live) one(a);
  }

  /** Starts a terminal (the machine's shell unless argv names a program) and
   * places it with place once it runs. A new tab starts in its workspace's
   * directory, else in the focused terminal's; a split the other way round.
   * A workspace in the home directory (the machine's first one takes it
   * from its first terminal) sends new tabs to the focused terminal's
   * directory too: home is where they would start without one.
   * Asked for while the machine's terminals or layout are not ready, it runs
   * once they are. */
  async run(m: string, o: RunOptions, place: (l: L.Layout, address: string) => L.Layout): Promise<string | undefined> {
    const session = this.placementSession(m);
    if (!session) return;
    if (!session.ready) {
      this.subscribe(m);
      if (!(await session.whenReady())) return;
    }
    const layout = session.visible;
    if (!session.ready || !layout || this.store.backends.get(m)?.phase !== 'ready') return;
    const ws = (o.workspace && layout.workspaces.find((w) => w.id === o.workspace)) || L.selectedWorkspace(layout);
    const home = useStore.getState().machines[m]?.info?.home;
    const base = ws?.cwd && !(home && L.normFolder(ws.cwd) === L.normFolder(home)) && ws.cwd !== '~' ? ws.cwd : undefined;
    const focused = this.directory(m, ws?.tabs[ws.selected]?.focused);
    const cwd = o.cwd ?? (o.split ? (focused ?? base) : (base ?? focused));
    // The theme's colors answer the program's first color queries, made
    // before a pane attaches.
    // Kept: when the core starts again without the terminal's program (a
    // reboot), it gives the terminal a new shell in its last directory.
    const params: Record<string, unknown> = { keep: true, display: currentDisplay() };
    if (cwd) params.cwd = cwd;
    if (o.argv?.length) params.argv = o.argv;
    if (o.gpu) {
      params.gpu = o.gpu;
      params.labels = { [GPU_LABEL]: o.gpu };
    }
    if (ws) {
      params.workspace = ws.id;
      for (const notify of [...launchHooks]) notify(m, ws.id);
    }
    if (!session.ready || session.visible !== layout) return;
    const rec = await this.call(m, 'terminal.run', params);
    const address = typeof rec.address === 'string' ? rec.address : undefined;
    if (!address) return;
    if (!session.ready && (!(await session.whenReady()) || !session.ready)) return;
    // The first pane of a workspace without a directory gives it its own.
    const dir = (typeof rec.cwd === 'string' && rec.cwd) || cwd;
    this.mutate(m, (l) => {
      const placed = place(l, address);
      const next = o.resume ? withResume(placed, address, o.resume, runningProgram(rec as TerminalRecord)) : placed;
      return dir ? L.adoptDirectory(next, address, dir, home) : next;
    });
    return address;
  }

  /** Ends a terminal's program; its pane goes with the event that follows.
   * Resolves with whether the core took the call. */
  kill(m: string, address: string): Promise<boolean> {
    return this.call(m, 'terminal.kill', { terminal: address }).then(
      () => true,
      () => false,
    );
  }

  /** Says that a program ended by itself with a failure, since its pane
   * leaves with it and would take the reason along: an agent's, or one the
   * terminal was started for (a shell the user left says nothing, whatever
   * its last command returned). Not for a pane the user closed. */
  private sayExit(m: string, address: string) {
    const r = this.store.terminal(m, address);
    const layout = this.layout(m);
    if (!r || !layout || !L.locate(layout, address)) return;
    if (r.reason !== 'exited' && r.reason !== 'signaled' && r.reason !== undefined && r.reason !== null) return;
    const own = agentOf(r) !== undefined || (Array.isArray(r.argv) && r.argv.length > 0);
    const code = typeof r.exit_code === 'number' ? r.exit_code : undefined;
    const signal = typeof r.signal === 'number' ? r.signal : undefined;
    if (!own || (!code && !signal)) return;
    const title = terminalTitle(r, address);
    showToast(
      signal ? t('terms.exitedSignal', { title, signal }) : t('terms.exitedCode', { title, code: code ?? 0 }),
      'warning',
      undefined,
      15_000,
    );
  }

  /** Ends the terminal of a pane closed for good. One that could not be
   * ended would run on in no pane, so that is said, with Retry and a way
   * to see it again (the machine's menu lists the terminals in no pane). */
  private async endClosed(m: string, address: string, target: Closing) {
    const key = m + '\n' + address;
    if (this.closing.get(key) !== target || !this.canEnd(m, address, target)) return;
    const { value, current } = target;
    const attempt: Closing = { kind: 'ending', value, current };
    this.closing.set(key, attempt);
    const ended = await this.kill(m, address);
    if (this.closing.get(key) !== attempt) return;
    if (ended || !this.canEnd(m, address, attempt)) return this.unwatch(key);
    const failed: Closing = { kind: 'failed', value, current };
    this.closing.set(key, failed);
    void this.labelClose(m, address, '').catch(() => {});
    showToast(t('terms.endFailed'), 'error', { label: t('terms.retry'), run: () => void this.endClosed(m, address, failed) });
  }
}

function sameRecordsMap(rec: Record<string, TerminalRecord>, map: ReadonlyMap<string, TerminalRecord> | undefined): boolean {
  const size = map?.size ?? 0;
  let count = 0;
  for (const k in rec) {
    if (!Object.hasOwn(rec, k)) continue;
    count++;
    if (!map || map.get(k) !== rec[k]) return false;
  }
  return count === size;
}

function mapToRecord(map: ReadonlyMap<string, TerminalRecord> | undefined): Record<string, TerminalRecord> {
  const out: Record<string, TerminalRecord> = {};
  if (map) for (const [k, v] of map) out[k] = v;
  return out;
}

/** The page's model, on the hub that served it. */
export let terms = new TermModel(new TermConnection(() => openChannel('/api/v1/term') as unknown as Socket));

/** Replaces the page's model (tests). */
export function setTermModel(model: TermModel) {
  terms = model;
}

readPresentations((m) => terms.presented(m));
