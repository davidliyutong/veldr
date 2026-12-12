// What a panel acts on (docs/features/52-ui-components.md): a machine, and on
// it a workspace or a repository. A panel follows the pane: in the right
// sidebar the machine shown (where the focused pane is) and its workspace;
// opened in a pane, that pane's machine and workspace, so two task managers
// side by side can each watch their own. Pinned (the kit's ScopeSelector), it
// keeps to what it was pinned to, each panel instance its own (the sidebar's,
// each pane's), in this browser (store.ts panelScopes); a pin whose machine
// is gone follows again.
import { createContext, useContext } from 'react';
import { useStore, type PanelScopePin } from './store';
import { useTerms } from './terms';
import * as L from '../term/layout';

export type { PanelScopePin } from './store';

/** The instance of a panel shown in the right sidebar; a panel in a pane is
 * the pane's key (view:<id>). */
export const SIDEBAR = 'sidebar';

/** The instance a panel's body is drawn as: the sidebar's unless the pane
 * that draws it says which pane it is (plugins/panelHeader.tsx
 * PanelPaneBody), so a body need not know where it is. */
export const PanelInstance = createContext<string>(SIDEBAR);

/** The key a panel instance's pin is kept under. */
export const panelScopeKey = (panel: string, instance: string) => `${panel}#${instance}`;

export interface PanelScope {
  /** Whether it follows the pane (it is not pinned, or its pin is gone). */
  following: boolean;
  /** What it acts on now. */
  m: string | undefined;
  ws: string | undefined;
  /** A repository it is pinned to; none while following (the panel finds
   * the pane's). */
  repo: string | undefined;
  /** What following acts on now. */
  followed: { m: string | undefined; ws: string | undefined };
  /** What it is pinned to, kept even while its machine is gone. */
  pinned: PanelScopePin | undefined;
  /** Pins it, or (undefined) lets it follow again. */
  pin(scope: PanelScopePin | undefined): void;
}

/** Where a pane is: its machine and workspace ("m\0ws"), none for a pane
 * no layout has. */
function paneHome(machines: ReturnType<typeof useTerms.getState>['machines'], pane: string): string | undefined {
  for (const [m, st] of Object.entries(machines)) {
    const w = st.layout?.workspaces.find((x) => x.tabs.some((tb) => L.tabPanes(tb).includes(pane)));
    if (w) return `${m}\0${w.id}`;
  }
  return undefined;
}

/** What panel's instance acts on now (see the header); the instance is the
 * one the body is drawn as (PanelInstance) unless given. */
export function usePanelScope(panel: string, given?: string): PanelScope {
  const drawn = useContext(PanelInstance);
  const instance = given ?? drawn;
  const key = panelScopeKey(panel, instance);
  const pinned = useStore((s) => s.panelScopes[key]);
  const shownMachine = useStore((s) => s.machineId);
  const shownWorkspace = useStore((s) => s.workspaceId);
  const known = useStore((s) => (pinned ? !!s.machines[pinned.m] : false));
  // The pane's machine and workspace, for a panel in a pane; else the
  // workspace the shown machine's layout selects, while the page names none.
  const home = useTerms((s) => (instance === SIDEBAR ? undefined : paneHome(s.machines, instance)));
  const selected = useTerms((s) => {
    const layout = shownMachine ? s.machines[shownMachine]?.layout : undefined;
    return layout ? L.selectedWorkspace(layout)?.id : undefined;
  });
  const followed = home
    ? { m: home.slice(0, home.indexOf('\0')), ws: home.slice(home.indexOf('\0') + 1) }
    : { m: shownMachine, ws: shownWorkspace ?? selected };
  const following = !pinned || !known;
  return {
    following,
    m: following ? followed.m : pinned.m,
    ws: following ? followed.ws : pinned.ws,
    repo: following ? undefined : pinned.repo,
    followed,
    pinned,
    pin: (scope) => useStore.getState().setPanelScope(key, scope),
  };
}
