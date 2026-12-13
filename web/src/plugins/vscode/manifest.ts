// Lightweight static manifest for the VS Code plugin: shared by the lazy shell
// in plugins/index.ts and the full plugin in index.ts so view metadata and
// target-aware command enabled() predicates (including code.reload) never drift.
import { actions, current } from '../../actions';
import { t } from '../../i18n';
import { refsOf } from '../../objects';
import { useStore } from '../../state/store';
import { terms } from '../../state/terms';
import * as L from '../../workbench/layout';
import type { DisabledReason } from '../../ui/disabled';
import type { CommandTargets } from '../api';
import type { LazyPluginStub } from '../lazy';
import { useFrames } from './frames';
import { CODE_VIEW, CodeIcon, codePaneFolder, codePaneTitle, VSCODE_PLUGIN } from './view';

/** The focused pane of the tab shown, when it is a VS Code pane: its
 * machine and its window's id. */
export function focusedCodePane(): { m: string; id: string } | undefined {
  const c = current();
  const leaf = c?.tab && c.focused ? L.leafOf(c.tab.root, c.focused) : null;
  return leaf && L.isCodeLeaf(leaf) ? { m: c!.m, id: leaf.code.id } : undefined;
}

/** The VS Code pane a command acts on: its target's (the pane's menu, its
 * header's button), else the focused pane when it is one. */
export function codePaneOf(targets?: CommandTargets): { m: string; id: string } | undefined {
  if (!targets) return focusedCodePane();
  const ref = refsOf(targets, 'pane')[0];
  const layout = ref ? terms.layout(ref.m) : undefined;
  const leaf = ref && layout ? L.findLeaf(layout, ref.pane) : null;
  return leaf && L.isCodeLeaf(leaf) ? { m: ref!.m, id: leaf.code.id } : undefined;
}

/** The machine whose VS Code a command stops: its target's (a machine's
 * menu, a VS Code pane's), else the focused pane's, else the one shown. */
export function vscodeMachineOf(targets?: CommandTargets): string | undefined {
  if (targets) return refsOf(targets, 'machine')[0]?.m;
  return actions.focusedContext()?.m ?? useStore.getState().machineId ?? undefined;
}

/** Why a machine's VS Code panes have no window to reload: its
 * code-server stopped from this page, the machine disabled. */
export function codeOff(m: string): DisabledReason | undefined {
  const s = useStore.getState();
  if (useFrames.getState().stopped[m]) return { text: t('code.stopped', { machine: s.machines[m]?.label ?? m }) };
  return s.machines[m]?.status === 'disabled' ? 'offline' : undefined;
}

/** Whether a machine is connected: its code-server can be asked to stop. */
export const vscodeConnected = (m: string | undefined): boolean => !!m && useStore.getState().machines[m]?.status === 'ready';

const terminalCommandEnabled = (targets?: CommandTargets): boolean =>
  !useStore.getState().viewOnly && (targets ? true : !!actions.focusedContext());

export const vscodeManifest = {
  id: VSCODE_PLUGIN,
  title: 'plugins.vscode.title',
  description: 'plugins.vscode.description',
  icon: CodeIcon,
  activationEvents: ['onStartupFinished', 'onService:vscode.editor'],
  legacyLeafKind: 'code',
  liveViews: true,
  overlays: [{ id: 'vscode.layer' }],
  headerActions: [{ id: 'vscode.terminal', priority: 5 }],
  hasMenus: ['terminal', 'machine', 'workspace', 'tab', 'file', 'dir'],
  hubEventTypes: ['bridge.send', 'bridge.download', 'bridge.focus', 'bridge.close', 'bridge.leave'],
  settings: { section: 'codeServer', aliases: ['vscode'], keywords: ['vscode'] },
  paneViews: {
    [CODE_VIEW]: {
      icon: CodeIcon,
      title: codePaneTitle,
      aboutTitle: () => t('code.title'),
      path: (_m, v) => codePaneFolder(v),
      directory: (_m, v) => codePaneFolder(v),
    },
  },
  commands: {
    'code.open': { targets: ['terminal'], enabled: terminalCommandEnabled },
    'code.diff': { targets: ['terminal'], enabled: terminalCommandEnabled },
    'code.gitGraph': { targets: ['terminal'], enabled: terminalCommandEnabled },
    'code.reload': {
      targets: ['pane'],
      enabled: (targets?: CommandTargets) => {
        if (useStore.getState().viewOnly) return false;
        const at = codePaneOf(targets);
        return !!at && !codeOff(at.m);
      },
    },
    'code.stop': {
      targets: ['machine'],
      enabled: (targets?: CommandTargets) => !useStore.getState().viewOnly && vscodeConnected(vscodeMachineOf(targets)),
    },
  },
  newTabItems: [{ id: 'code', title: 'plugins.vscode.title', icon: CodeIcon }],
} as const satisfies LazyPluginStub;
