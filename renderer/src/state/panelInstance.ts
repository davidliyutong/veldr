// Panel instance identity context (split from workbench/panelScope.ts so
// plugins/panelHeader.tsx never cycles with plugins/registry.ts).
import { createContext } from 'react';

/** The instance of a panel shown in the right sidebar; a panel in a pane is
 * the pane's key (view:<id>). */
export const SIDEBAR = 'sidebar';

/** The instance a panel's body is drawn as: the sidebar's unless the pane
 * that draws it says which pane it is (plugins/panelHeader.tsx
 * PanelPaneBody), so a body need not know where it is. */
export const PanelInstance = createContext<string>(SIDEBAR);

/** The key a panel instance's pin is kept under. */
export const panelScopeKey = (panel: string, instance: string) => `${panel}#${instance}`;
