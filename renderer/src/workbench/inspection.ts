// Scoped inspection of one delegated window. The renderer supplies
// identities from its own stores. No identity or permission comes from a call.
import {
  inspectionAllowed,
  inspectionRequest,
  type CapturePlan,
  type InspectionGrant,
} from '@workspace/desktop-contract/contract/inspection';
import type {
  InspectionActivity,
  InspectionRequest,
  InspectionResult,
  InspectionFailure,
  InspectionFocus,
  InspectionPlugin,
  PluginChoice,
  InspectionView,
  InspectionRect,
  InspectionSize,
} from '@workspace/desktop-contract/contract/inspection';
import type { AgentStatus } from '../lib/machine';
import type { AccessStoreState } from '../platform/access';
import {
  isCodeLeaf,
  isPreviewLeaf,
  isTerminalLeaf,
  isPluginLeaf,
  leavesOf,
  paneKey,
  type Leaf,
  type PluginView,
  type Layout,
} from '../core/layout';

type MeasuredRegion = InspectionRect & { keyboardFocus?: boolean };

export interface BoundWindow {
  identity: AccessStoreState;
  /** Set by the host for a window on a paired hub. */
  paired?: boolean;
  activity?: {
    terminal(address: string): 'live' | 'exited' | undefined;
    agent(view: PluginView): AgentStatus | undefined;
    editor(pane: string): boolean | undefined;
  };
  pluginSnapshot?: () => InspectionPlugin[] | undefined;
  sidebarOpen?: boolean;
  showSidebar?: () => boolean;
  prepareSwitch?: (choice: PluginChoice) => (() => Promise<boolean>) | undefined;
  machine: string;
  layout: Layout;
  version: number;
  tab: number;
  capturePlan?: () => CapturePlan | undefined;
  measure: (
    workspace: string | undefined,
    keys: readonly (string | undefined)[],
  ) => InspectionSize & { panes: readonly (MeasuredRegion | null)[] };
  providers?: readonly { id: string; paneViews?: Record<string, unknown>; panels?: readonly { id: string }[] }[];
  panelTarget?: (id: string, instance?: string) => { m: string; ws?: string };
  measurePanel?: (place: 'right' | 'bottom', id: string, workspace: string | undefined) => MeasuredRegion | null;
  panels: readonly { id: string; command?: string }[];
  right?: string;
  bottom?: string;
}

function inScope(state: BoundWindow, workspace: string | undefined, panel: string, instance?: string) {
  const scope = state.panelTarget?.(panel, instance);
  return !scope || (scope.m === state.machine && (!scope.ws || scope.ws === workspace));
}

// Layout leaves can contain arbitrary user data. Resolve the public symbols
// from active declarations, without loading a module or invoking a provider.
function region(state: BoundWindow, workspace: string | undefined, leaf: Leaf): { key?: string; view?: InspectionView } {
  const key = paneKey(leaf);
  if (!isPluginLeaf(leaf)) return { key };
  const { plugin, kind, panel } = leaf.view;
  const source = state.providers?.find((p) => p.id === plugin);
  if (kind === 'panel') {
    const found = source?.panels?.find((p) => p.id === panel);
    if (!source || !found || !key || !inScope(state, workspace, found.id, key)) return {};
    return { key, view: { plugin: source.id, kind: 'panel', panel: found.id } };
  }
  const registered = source?.paneViews && Object.keys(source.paneViews).find((id) => id === kind);
  return source && registered ? { key, view: { plugin: source.id, kind: registered } } : { key };
}

// Copy only bounded CSS-pixel coordinates. Do not pass through DOMRect
// objects, element attributes, screen coordinates or captured content.
function dimensions(state: BoundWindow, workspace: string | undefined, keys: readonly (string | undefined)[]) {
  const { width, height, panes } = state.measure(workspace, keys);
  const size = (n: number) => Number.isFinite(n) && n >= 1 && n <= 65535;
  const coordinate = (n: number) => Number.isFinite(n) && Math.abs(n) <= 65535;
  if (!size(width) || !size(height) || panes.length !== keys.length) return;
  const rects: (InspectionRect | null)[] = [];
  const panels = state.panels.map(({ id }) => {
    const place = id === state.right ? 'right' : id === state.bottom ? 'bottom' : undefined;
    if (!place) return null;
    if (!inScope(state, workspace, id)) return null;
    return state.measurePanel?.(place, id, workspace) ?? null;
  });
  const focused: InspectionFocus[] = [];
  for (const [index, rect] of [...panes, ...panels].entries()) {
    if (!rect || (index < keys.length && !keys[index])) {
      rects.push(null);
      continue;
    }
    if (!coordinate(rect.x) || !coordinate(rect.y) || !size(rect.width) || !size(rect.height)) return;
    if (rect.keyboardFocus === true) focused.push(index < keys.length ? { pane: index } : { panel: state.panels[index - keys.length].id });
    rects.push({ x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) });
  }
  return {
    keyboardFocus: focused.length === 1 ? focused[0] : null,
    viewport: { width: Math.round(width), height: Math.round(height) },
    rects: rects.slice(0, keys.length),
    panels: rects.slice(keys.length),
  };
}

const fail = (error: InspectionFailure) => ({ ok: false as const, error });

export function canInspect({ paired, identity, layout }: BoundWindow) {
  return (
    identity.deviceClass === 'desktop' &&
    (paired ? identity.client === 'remote' && !!identity.user : identity.client === 'desktop') &&
    !!layout.workspaces[layout.selected]?.id
  );
}

export function windowInspector(read: () => BoundWindow | undefined, now = () => performance.now()) {
  const windowId = crypto.randomUUID();
  const expires = now() + 60_000;
  type Session =
    | { kind: 'revoked' }
    | { kind: 'unlisted'; revision: number }
    | { kind: 'listed'; revision: number; source: BoundWindow; measurement: string };
  let session: Session = { kind: 'unlisted', revision: 0 };
  const lifetime = new AbortController();
  const expired = () => session.kind === 'revoked' || now() >= expires;
  const invalidate = () => {
    if (session.kind !== 'revoked') session = { kind: 'unlisted', revision: session.revision };
  };
  const currentSource = (revision: number) => (session.kind === 'listed' && session.revision === revision ? session.source : undefined);

  function request(raw: unknown): InspectionResult {
    const prior = session;
    if (prior.kind === 'revoked' || now() >= expires) return fail('expired');
    if (!inspectionRequest(raw) || (raw.op !== 'window.list' && raw.op !== 'layout.read')) return fail('invalid_request');
    const state = read();
    if (!state || !canInspect(state)) {
      if (prior === session) invalidate();
      return fail(state ? 'forbidden' : 'unavailable');
    }
    const { identity, machine, layout, version, tab, panels, providers = [] } = state;
    const workspace = layout.workspaces[layout.selected];
    const current = workspace?.tabs[tab];
    const panes = current ? leavesOf(current.root) : [];
    const validPanels = panels.length <= 128 && new Set(panels.map((p) => p.id)).size === panels.length;
    const regions = panes.length <= 128 && validPanels ? panes.map((leaf) => region(state, workspace?.id, leaf)) : undefined;
    const geometry =
      regions &&
      dimensions(
        state,
        workspace?.id,
        regions.map((r) => r.key),
      );
    // A measurement can itself observe a focus change. Never revive the
    // target that a nested notification just invalidated or revoked.
    if (expired()) return fail('expired');
    if (prior !== session) return fail('stale_target');
    if (!geometry || !regions) {
      invalidate();
      return fail('unavailable');
    }
    const views = regions.map((region, index) => (geometry.rects[index] ? region.view : undefined));
    const measurement = JSON.stringify([geometry, views, panels.map((p) => [p.id, p.command])]);
    const bound = prior.kind === 'listed' ? prior.source : undefined;
    const changed =
      prior.kind !== 'listed' ||
      prior.measurement !== measurement ||
      !bound ||
      bound.layout !== layout ||
      bound.identity !== identity ||
      bound.version !== version ||
      bound.machine !== machine ||
      bound.paired !== state.paired ||
      bound.tab !== tab ||
      bound.sidebarOpen !== state.sidebarOpen ||
      bound.right !== state.right ||
      bound.bottom !== state.bottom ||
      bound.panels.length !== panels.length ||
      panels.some((p, i) => p !== bound.panels[i]) ||
      bound.providers?.length !== providers.length ||
      providers.some((p, i) => p !== bound.providers?.[i]);

    // Only listing publishes a revision. A stale call cannot advance or
    // select a new target, even if its caller guesses the next number.
    if (raw.op === 'layout.read') {
      if (changed) invalidate();
      if (changed || raw.window !== windowId || raw.revision !== prior.revision) return fail('stale_target');
    }
    const revision = prior.revision + Number(changed);
    session = { kind: 'listed', revision, measurement, source: { ...state, panels: [...panels], providers: [...providers] } };
    const target = { window: windowId, revision };
    if (raw.op === 'window.list') return { ok: true, windows: [target] };
    return {
      ok: true as const,
      target,
      layout: {
        version,
        workspace: layout.selected,
        tab: current ? tab : null,
        viewport: geometry.viewport,
        keyboardFocus: geometry.keyboardFocus,
        ...(state.sidebarOpen !== undefined ? { sidebarOpen: state.sidebarOpen } : {}),
        panes: panes.map((leaf, index) => ({
          index,
          rect: geometry.rects[index] ?? null,
          ...(views[index] ? { view: views[index] } : {}),
          focused: paneKey(leaf) === current?.focused,
          role: isTerminalLeaf(leaf) ? 'terminal' : isCodeLeaf(leaf) ? 'code' : isPreviewLeaf(leaf) ? 'preview' : 'plugin',
        })),
        panels: panels.map(({ id, command }, index) => ({
          rect: geometry.panels[index] ?? null,
          id,
          command: command ?? null,
          selected: state.right === id ? 'right' : state.bottom === id ? 'bottom' : null,
        })),
      },
    };
  }
  // Sample only on demand. Re-read the same target after the final frame
  // so a layout, focus or identity change discards the whole measurement.
  async function inspect(
    job: InspectionRequest,
    grant: InspectionGrant,
    signal: AbortSignal,
    claimAction?: () => Promise<boolean>,
  ): Promise<InspectionResult> {
    if (signal.aborted) return fail('unavailable');
    if (!inspectionRequest(job)) return fail('invalid_request');
    if (!inspectionAllowed(grant, job.op)) return fail('forbidden');
    if (job.op === 'window.list' || job.op === 'layout.read') return request(job);
    const { window, revision } = job;
    const check = () => request({ window, revision, op: 'layout.read' });
    const initial = check();
    if (!initial.ok || !('target' in initial)) return initial;
    const source = currentSource(revision);
    if (!source || signal.aborted) return fail('unavailable');
    if (job.op === 'plugins.apply' || job.op === 'sidebar.show') {
      if (!claimAction || source.paired) return fail('forbidden');
      const choice = job.op === 'plugins.apply' && grant && grant.pluginSwitch ? { ...grant.pluginSwitch } : undefined;
      // Hold the original action through the claim. A fresh eligibility
      // check can revoke permission but cannot replace the action.
      const apply = choice ? source.prepareSwitch?.(choice) : undefined;
      const show = source.showSidebar;
      if (job.op === 'plugins.apply' ? !apply : !show) return fail('forbidden');
      if (!currentSource(revision)) return fail('stale_target');
      if (!(await claimAction()) || signal.aborted) return fail('unavailable');
      const after = check();
      if (!after.ok || !('target' in after)) return after;
      const current = currentSource(revision);
      if (!current || current.paired || signal.aborted) return fail('forbidden');
      if (choice && apply) {
        if (!current.prepareSwitch?.(choice)) return fail('forbidden');
        if (!currentSource(revision)) return fail('stale_target');
        // The write can publish a newer listing before its response.
        // Retire only the revision that initiated it.
        invalidate();
        if (!(await apply()) || signal.aborted) return fail('unavailable');
        if (expired()) return fail('expired');
        return { ok: true, target: after.target, pluginSwitch: choice };
      }
      if (!show || !current.showSidebar) return fail('forbidden');
      invalidate();
      if (!show()) return fail('unavailable');
      return { ok: true, target: after.target, sidebar: { open: true, changed: source.sidebarOpen === false } };
    }
    const deliver = (value: InspectionResult) => {
      if (signal.aborted) return fail('unavailable');
      if (expired()) return fail('expired');
      return currentSource(revision) ? value : fail('stale_target');
    };
    if (job.op === 'panes.activity') {
      if (source.paired || !source.activity || !('layout' in initial)) return fail('forbidden');
      const { layout, activity: read } = source;
      const tab = layout.workspaces[layout.selected]?.tabs[source.tab];
      const leaves = tab ? leavesOf(tab.root) : [];
      const activity: InspectionActivity[] = [];
      // Use only the indices approved by the current measurement. A hidden
      // layout leaf, panel or unregistered view has no observable activity.
      for (const { index, rect, view } of initial.layout.panes) {
        const leaf = leaves[index];
        if (!rect || !leaf) continue;
        if (isTerminalLeaf(leaf)) {
          const status = read.terminal(leaf.terminal);
          if (status === 'live' || status === 'exited') activity.push({ index, kind: 'terminal', status });
        } else if (view && view.kind !== 'panel' && isPluginLeaf(leaf)) {
          const dirty = read.editor(paneKey(leaf)!);
          if (typeof dirty === 'boolean') activity.push({ index, kind: 'editor', dirty });
          else {
            const status = read.agent(leaf.view);
            if (status && status !== 'unknown')
              activity.push({ index, kind: 'agent', status: status === 'working' ? 'working' : status === 'blocked' ? 'waiting' : 'idle' });
          }
        }
      }
      return deliver({ ok: true, target: initial.target, activity });
    }
    if (job.op === 'window.capabilities' || job.op === 'window.capture' || job.op === 'plugins.list') {
      if (job.op === 'plugins.list') {
        const plugins = source.pluginSnapshot?.();
        if (!plugins || plugins.length > 128) return fail('unavailable');
        return deliver({ ok: true, target: initial.target, plugins });
      }
      if (job.op === 'window.capabilities')
        return deliver({
          ok: true,
          target: initial.target,
          capabilities: {
            'layout.read': true,
            ...(inspectionAllowed(grant, 'panes.activity') ? { 'panes.activity': !source.paired && !!source.activity } : {}),
            ...(grant && grant.pluginSwitch ? { 'plugins.apply': !source.paired && !!source.prepareSwitch?.(grant.pluginSwitch) } : {}),
            ...(inspectionAllowed(grant, 'plugins.list') ? { 'plugins.list': !!source.pluginSnapshot } : {}),
            ...(inspectionAllowed(grant, 'sidebar.show') ? { 'sidebar.show': !source.paired && !!source.showSidebar } : {}),
            'performance.sample': inspectionAllowed(grant, 'performance.sample'),
            'window.capture': !!source.capturePlan && inspectionAllowed(grant, 'window.capture'),
          },
        });
      if (!source.capturePlan) return fail('forbidden');
      const plan = source.capturePlan();
      if (!plan || signal.aborted) return fail('unavailable');
      return deliver({ ok: true, target: initial.target, capturePlan: plan });
    }
    return new Promise((resolve) => {
      let frame: number | undefined;
      let previous: number | undefined;
      let elapsed = 0;
      let longest = 0;
      let slow = 0;
      let count = 0;
      const end = (value: InspectionResult) => {
        if (frame === undefined) return;
        cancelAnimationFrame(frame);
        frame = undefined;
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
        lifetime.signal.removeEventListener('abort', stop);
        resolve(value);
      };
      const stop = () => end(fail('unavailable'));
      const timer = setTimeout(stop, 1500);
      signal.addEventListener('abort', stop, { once: true });
      lifetime.signal.addEventListener('abort', stop, { once: true });
      const tick = (time: number) => {
        if (frame === undefined) return;
        if (previous !== undefined) {
          const delta = time - previous;
          elapsed += delta;
          if (!Number.isFinite(elapsed) || delta < 0 || elapsed > 1500) return stop();
          longest = Math.max(longest, delta);
          if (delta > 32) slow++;
          count++;
        }
        previous = time;
        if (count < 12) {
          frame = requestAnimationFrame(tick);
          return;
        }
        const final = check();
        if (!final.ok || !('target' in final)) return end(final);
        end({
          ok: true,
          target: final.target,
          timing: { intervals: 12, elapsedMs: Math.round(elapsed), longestMs: Math.round(longest), over32Ms: slow },
        });
      };
      frame = requestAnimationFrame(tick);
    });
  }

  return {
    request,
    inspect,
    revoke() {
      session = { kind: 'revoked' };
      lifetime.abort();
    },
    invalidate,
  };
}
