import { commandWindow } from '@workspace/ui/window';
import { isLive } from '@workspace/terminal/protocol';
import { workingCopies } from '@host/documents';
import { useAccess } from '@host/access';
import { current } from '@host/workspace';
import { hostMode } from '@host/desktop';
import { pluginHost, subscribeSuspendedPlugins } from '@host/lifecycle';
import { useSettings } from '@host/settings';
import { activePlugins, allPlugins, pluginSwitchesOn, preparePluginSwitch, usePluginList, viewStatus } from '@host/registry';
import { panelScopeKey, SIDEBAR } from '@host/panelScope';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import { capturePlan } from './inspectionMasks';
import type { BoundWindow } from './inspection';

// A switch away and back between queries still retires the listed revision.
// Watch the selected window and the providers of panels or pane kinds.
function inspectionProviders(machine: string) {
  return activePlugins(machine).filter((p) => p.panels?.length || p.paneViews);
}

// The same definition may be registered twice. A hot update may instead
// replace a definition under the same registration. Observe both identities.
function watchProviders(read: () => { owners: readonly { id: string }[]; status?: string }, invalidate: () => void) {
  const snapshot = () => {
    const { owners, status } = read();
    return {
      status,
      bindings: owners.map((owner) => ({
        owner,
        registration: pluginHost.getManifest(owner.id),
      })),
    };
  };
  let previous: ReturnType<typeof snapshot> | undefined = snapshot();
  const refresh = () => {
    if (!previous) return;
    const next = snapshot();
    const old = previous.bindings;
    if (
      previous.status === next.status &&
      next.bindings.length === old.length &&
      next.bindings.every(({ owner, registration }, i) => owner === old[i].owner && registration === old[i].registration)
    )
      return;
    previous = next;
    invalidate();
  };
  const offCatalog = usePluginList.subscribe(refresh);
  const offFaults = subscribeSuspendedPlugins(refresh);
  const offSettings = useSettings.subscribe((next, prev) => {
    if (next.loaded !== prev.loaded || next.values !== prev.values || next.defs !== prev.defs) refresh();
  });
  return () => {
    // A notification that already captured refresh may still arrive.
    previous = undefined;
    offCatalog();
    offFaults();
    offSettings();
  };
}

export function watchInspectionPlugins(machine: string, invalidate: () => void) {
  return watchProviders(() => {
    const rows = pluginSwitchesOn(machine);
    const visible = new Set(rows?.map((row) => row.id));
    return {
      status: JSON.stringify(rows),
      owners: allPlugins().filter((p) => visible.has(p.id)),
    };
  }, invalidate);
}

export function watchInspectionPanels(machine: string, invalidate: () => void) {
  const subscriptions = [
    watchProviders(() => ({ owners: inspectionProviders(machine) }), invalidate),
    useStore.subscribe((next, prev) => {
      if (
        next.sidebarOpen !== prev.sidebarOpen ||
        next.panel !== prev.panel ||
        next.dock !== prev.dock ||
        next.workspaceId !== prev.workspaceId ||
        next.panelScopes !== prev.panelScopes ||
        next.panelPlaces !== prev.panelPlaces ||
        next.dockMaximized !== prev.dockMaximized
      )
        invalidate();
    }),
  ];
  return () => {
    for (const off of subscriptions) off();
  };
}

// Keep both bindings sensitive to a focus round trip between reads,
// including focus leaving a control without moving to another one.
export function watchInspectionFocus(invalidate: () => void) {
  const events = ['focusin', 'focusout', 'blur', 'focus'] as const;
  for (const event of events) commandWindow().addEventListener(event, invalidate);
  return () => {
    for (const event of events) commandWindow().removeEventListener(event, invalidate);
  };
}

function visibleBounds(element: HTMLElement | null | undefined) {
  if (
    !element ||
    element.closest('[inert],[hidden]') ||
    !element.checkVisibility({
      visibilityProperty: true,
      opacityProperty: true,
    })
  )
    return null;
  const rect = element.getBoundingClientRect();
  return rect.width >= 1 &&
    rect.height >= 1 &&
    rect.right > 0 &&
    rect.bottom > 0 &&
    rect.left < commandWindow().innerWidth &&
    rect.top < commandWindow().innerHeight
    ? {
        x: rect.x,
        y: rect.y,
        width: rect.width,
        height: rect.height,
        keyboardFocus:
          commandWindow()?.document.hasFocus() &&
          commandWindow()?.document.activeElement?.closest('.pane[data-pane],aside.panel[data-panel],section.dock[data-panel]') === element,
      }
    : null;
}

// Resolve the active target from the main window at each read.
export function inspectionState(scope: 'fixture' | 'desktop'): BoundWindow | undefined {
  const shell = useStore.getState();
  const paired = hostMode() === 'remote';
  const context = current();
  if (
    !context ||
    (scope === 'fixture' && (context.m !== 'local' || paired)) ||
    (scope === 'desktop' && (!shell.connected || shell.machines[context.m]?.status !== 'ready')) ||
    !useTerms.getState().connected ||
    shell.settingsTab?.active
  )
    return;
  const version = terms.syncedVersion(context.m);
  if (version === undefined || terms.layout(context.m) !== context.layout) return;
  const providers = inspectionProviders(context.m);
  const interactive =
    scope === 'desktop' && commandWindow()?.document.hasFocus() && !commandWindow()?.document.querySelector('[aria-modal="true"]');
  return {
    machine: context.m,
    identity: useAccess.getState(),
    paired,
    layout: context.layout,
    tab: context.tabIndex,
    version,
    providers,
    panels: providers.flatMap((p) => p.panels ?? []),
    sidebarOpen: shell.sidebarOpen,
    prepareSwitch: interactive ? (choice) => preparePluginSwitch(choice, context.m) : undefined,
    showSidebar: interactive
      ? () => {
          const current = useStore.getState();
          if (!current.sidebarOpen) current.toggleSidebar();
          return useStore.getState().sidebarOpen;
        }
      : undefined,
    right: shell.panel,
    bottom: shell.dock,
    activity:
      scope === 'desktop'
        ? {
            terminal(address) {
              const record = terms.terminal(context.m, address);
              return record && isLive(record) ? 'live' : record?.state === 'finished' ? 'exited' : undefined;
            },
            agent: (view) => viewStatus(context.m, view),
            editor: (pane) => workingCopies.mountedTextDirty(context.m, pane),
          }
        : undefined,
    pluginSnapshot: scope === 'desktop' && useSettings.getState().loaded ? () => pluginSwitchesOn(context.m) : undefined,
    capturePlan: scope === 'desktop' ? capturePlan : undefined,
    panelTarget(id, instance = SIDEBAR) {
      return (
        shell.panelScopes[panelScopeKey(id, instance)] ?? {
          m: shell.machineId ?? context.m,
          ws: shell.workspaceId,
        }
      );
    },
    measurePanel(place, id) {
      const selector = place === 'right' ? 'aside.panel[data-panel]' : 'section.dock[data-panel]';
      const candidates = [...commandWindow()?.document.querySelectorAll<HTMLElement>(selector)].filter((el) => el.dataset.panel === id);
      return candidates.length === 1 ? visibleBounds(candidates[0]) : null;
    },
    measure(workspace, keys) {
      const visible = new Map<string, HTMLElement | null>();
      for (const el of commandWindow()?.document.querySelectorAll<HTMLElement>('.pane[data-pane]')) {
        const key = el.dataset.pane;
        if (!key || el.dataset.m !== context.m || el.dataset.ws !== workspace || el.inert || el.hidden) continue;
        visible.set(key, visible.has(key) ? null : el);
      }
      return {
        width: commandWindow().innerWidth,
        height: commandWindow().innerHeight,
        panes: keys.map((key) => {
          const element = key ? visible.get(key) : null;
          return visibleBounds(element);
        }),
      };
    },
  };
}
