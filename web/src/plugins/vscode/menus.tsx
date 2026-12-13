// Context menu contributions owned by the VS Code plugin.
import { commandItem } from '../../commands/commandItem';
import type { MenuEntry } from '../../contextMenu';
import { t } from '../../i18n';
import { useStore } from '../../state/store';
import * as L from '../../workbench/layout';
import type { PluginView } from '../../workbench/layout';
import { mediaExt } from '../../terminal/links';
import type { MenuContext, PluginMenusDef } from '../api';
import { openCode, openInCode } from './actions';
import { CodeIcon } from './view';

/** Stop VS Code on a machine (code.stop), named for it. */
const stopItem = (m: string, machine: string) =>
  commandItem('code.stop', [{ kind: 'machine', m }], { label: t('code.stopAsk', { machine }) });

/** Pane/tab menu items for a VS Code pane (PaneViewDef.menu): its
 * commands, on it and its machine. */
export function codePaneMenu(m: string, view: PluginView): MenuEntry[] {
  const machine = useStore.getState().machines[m]?.label ?? m;
  return [commandItem('code.reload', [{ kind: 'pane', m, pane: L.codeKey(view.id) }]), stopItem(m, machine)];
}

/** A path's item: open it in VS Code, a folder as VS Code's folder (none
 * when view only). */
function pathItems(m: string, path: string, isDir: boolean, ctx: MenuContext): MenuEntry[] {
  if (useStore.getState().viewOnly) return [];
  if (!isDir && !ctx.includeMedia && mediaExt.test(path)) return [];
  const name = path.split('/').pop() || path;
  const label = ctx.labelStyle === 'named' ? t('code.openNamed', { name }) : t('code.openInCode');
  return [
    {
      label,
      icon: <CodeIcon />,
      run: () => void (isDir ? openCode(m, path) : openInCode(m, path, ctx.line, ctx.col, ctx.from)),
    },
  ];
}

/** Its items in the kernel's menus of objects (PluginDef.menus). */
export const vscodeMenus: PluginMenusDef = {
  // Its commands' items on the terminal (code.*: their keys, their
  // reasons when they cannot run), as its header's buttons and the palette
  // offer them.
  terminal: (ref) => [commandItem('code.open', [ref]), commandItem('code.diff', [ref]), commandItem('code.gitGraph', [ref])],
  machine: ({ m }, { label = m, ready }) => (ready ? [stopItem(m, label)] : []),
  workspace: ({ m }, { cwd }) => (cwd ? [{ label: t('command.code.open'), icon: <CodeIcon />, run: () => void openCode(m, cwd) }] : []),
  tab: ({ m }, { cwd }) => (cwd ? [{ label: t('command.code.open'), icon: <CodeIcon />, run: () => void openCode(m, cwd) }] : []),
  file: ({ m, path }, ctx) => pathItems(m, path, false, ctx),
  dir: ({ m, path }, ctx) => pathItems(m, path, true, ctx),
};
