import { ownedMenu, type MenuEntry } from '@workspace/ui/contextMenu';
import { residentRegistry, type ResidentPlan } from '../core/residentRegistry';
import { residentView } from '../core/residentView';
import type { Tab } from '../core/layout';
import type { ComponentType } from 'react';

type TabIconProps = { m: string; tab: Tab };
type Programs = {
  menu(m: string, terminal: string, current: () => boolean): MenuEntry[];
  unplaced(m: string): MenuEntry[];
  rename(m: string, terminal: string, current: () => boolean): void;
  tabIcon: ComponentType<TabIconProps>;
};
const programs = residentRegistry<Programs>('terminal programs');
const icon = residentView<TabIconProps>('terminal tab icon');
export const TerminalTabIcon = icon.Renderer;

export function registerTerminalPrograms(plan: ResidentPlan, implementation: Programs): undefined {
  // Identity belongs to the installation, even if the functions are reused.
  programs.register(plan, 'programs', { ...implementation });
  icon.register(plan, implementation.tabIcon);
}

function capture() {
  const owner = programs.get('programs');
  return { owner, current: () => owner === programs.get('programs') };
}

export function programEntries(m: string, terminal: string) {
  const { owner, current } = capture();
  return owner?.menu(m, terminal, current) ?? [];
}

export function unplacedProgramEntries(m: string) {
  const { owner, current } = capture();
  return owner ? ownedMenu(owner.unplaced(m), current) : [];
}

export function startPaneRename(m: string, terminal: string) {
  const { owner, current } = capture();
  owner?.rename(m, terminal, current);
}
