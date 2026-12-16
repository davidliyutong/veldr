// The agents and places of collaboration as the user tells them apart and
// reaches them, for the panel, the prompts over the page and the chat
// pane's indicator alike: an agent by its nickname (else its kind and the
// end of its id) with its live state, a workspace by the name the sidebar
// gives it, and the links that show each: an agent's chat, a workspace, a
// folder in the file explorer or a terminal there, a terminal's pane, a
// file in the editor, a browser view's pane.
import type { ReactNode } from 'react';
import { Copy, FolderTree, SquareTerminal } from 'lucide-react';
import { actions, workspaceTitle } from '@host/workspace';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import { agentKind } from '@workspace/client-core/agents';
import { hasMessage, t } from '@host/i18n';
import { useStore } from '@host/windowState';
import { terms, useTerms } from '@host/terminals';
import * as L from '@host/layout';
import { copyWithFeedback, showToast, Tooltip, useAsyncAction } from '@workspace/ui';
import type { Status } from '@workspace/ui/status';
import { FileOpenerService, serviceRegistry } from '@host/services';
import { ensurePluginLoaded } from '@host/registry';
import { collabErrorText, type CollabSession } from './api';
import './collab.css';

// Each tab or prompt owns its in-flight action and its error.
export const useCollabAction = () => useAsyncAction((perform: () => Promise<unknown>) => perform(), collabErrorText);

/** An agent kind's name for people (the registry's), else its id. */
export const agentTitle = (kind: string): string => agentKind(kind)?.title ?? kind;

/** An agent's chat state as the user reads it. */
export const STATE_STATUS: Record<string, Status> = {
  starting: 'busy',
  working: 'busy',
  waiting: 'attention',
  idle: 'ready',
  sleeping: 'stopped',
  failed: 'error',
  closed: 'stopped',
  archived: 'off',
  gone: 'unavailable',
  unknown: 'unavailable',
};

/** The states in which stopping an agent ends the turn it runs. */
const AT_WORK: ReadonlySet<string> = new Set(['starting', 'working', 'waiting']);

/** Whether stopping s ends work it does now. */
export const atWork = (s: Pick<CollabSession, 'state' | 'running'>): boolean => !!s.running && AT_WORK.has(s.state ?? 'unknown');

/** An agent state's text, or the state itself for one of a newer hub. */
export const stateText = (state: string): string => {
  const k = `collab.agents.state.${state}`;
  return hasMessage(k) ? t(k) : state;
};

/** An agent as the user tells it apart: its nickname, else its kind with
 * its id's end. */
export const agentName = (s: Pick<CollabSession, 'nickname' | 'agentKind' | 'sessionId'>): string =>
  s.nickname || `${agentTitle(s.agentKind)} ${s.sessionId.slice(-6)}`;

/** Whether an agent's chat can be shown: a chat that is still there. */
export const shownChat = (s: Pick<CollabSession, 'chat' | 'state'>): boolean => !!s.chat && (s.state ?? 'unknown') !== 'gone';

/** Shows an agent's chat (its tab, opened where there is none). */
export async function showAgent(s: Pick<CollabSession, 'nodeId' | 'sessionId' | 'agentKind'>) {
  const chat = await ensurePluginLoaded('chat');
  await chat?.viewStatus?.openTarget?.({ kind: 'chat', machine: s.nodeId, chat: s.sessionId, agent: s.agentKind });
}

/** A workspace's name as the sidebar shows it, once this page has read its
 * machine's layout; its id until then. */
export function workspaceName(node: string, id: string): string {
  const w = layoutOf(node)?.workspaces.find((x) => x.id === id);
  return w ? workspaceTitle(node, w) : id;
}

/** workspaceName, kept current. */
export function WorkspaceName({ node, id }: { node: string; id: string }) {
  const layout = useTerms((s) => s.machines[node]?.layout);
  const w = layout?.workspaces.find((x) => x.id === id);
  return <>{w ? workspaceTitle(node, w) : id}</>;
}

/** Where an agent or a prompt is: its machine's name and its workspace's. */
export function Where({ node, workspace }: { node: string; workspace: string }) {
  const machine = useStore((s) => s.machines[node]?.label ?? node);
  return (
    <>
      {machine}/<WorkspaceName node={node} id={workspace} />
    </>
  );
}

/** The layout of node as this page shows it (the store the sidebar draws). */
const layoutOf = (node: string): L.Layout | undefined => useTerms.getState().machines[node]?.layout;

/** Whether this page's layout of node has workspace id. */
export const hasWorkspace = (node: string, id: string): boolean => !!layoutOf(node)?.workspaces.some((w) => w.id === id);

/** Shows a workspace (selects it and its machine). */
export const showWorkspace = (node: string, id: string) => actions.selectWorkspace(node, id);

/** Whether a terminal of node is in a tab of this page's layout. */
export const hasPane = (node: string, pane: string): boolean => {
  const layout = layoutOf(node);
  return !!layout && !!L.findLeaf(layout, pane);
};

/** The pane of a browser view (`<machine>|<pane id>`), if it is one. */
export function viewPane(viewId: string): { node: string; pane: string } | undefined {
  const [node, id] = viewId.split('|', 2);
  return node && id ? { node, pane: L.viewKey(id) } : undefined;
}

/** A file's path on its machine: an agent may name one relative to its
 * folder. */
export const fileOf = (path: string, cwd: string | undefined): string =>
  path.startsWith('/') || !cwd ? path : `${cwd.replace(/\/+$/, '')}/${path}`;

/** Opens a file of node in the editor (the File Explorer's), when that
 * plugin is on; whether it could. */
export function openFile(node: string, path: string): boolean {
  const opener = serviceRegistry.peek(FileOpenerService);
  if (!opener) return false;
  void opener.openEditor(node, path);
  return true;
}

/** Opens a terminal in a folder of node, in a tab of workspace (the one
 * shown when the layout has no such workspace), and shows it. */
export async function terminalHere(node: string, workspace: string, cwd: string) {
  try {
    const address = await terms.run(node, { workspace, cwd }, (l, a) =>
      L.openTerminal(l, a, l.workspaces.some((w) => w.id === workspace) ? workspace : undefined),
    );
    if (address) actions.focusPane(node, address);
  } catch (e) {
    showToast(collabErrorText(e), 'error');
  }
}

/** The menu entries of a folder of an agent: Copy Path, Reveal in Explorer
 * while the File Explorer is on, and a terminal there. */
export function folderEntries(node: string, workspace: string, cwd: string): MenuEntry[] {
  if (!cwd) return [];
  const out: MenuEntry[] = [{ label: t('menu.copyPath'), icon: <Copy />, run: () => void copyWithFeedback(cwd) }];
  const opener = serviceRegistry.peek(FileOpenerService);
  if (opener) out.push({ label: t('collab.revealInExplorer'), icon: <FolderTree />, run: () => opener.revealInExplorer(node, cwd) });
  out.push({ label: t('menu.terminalHere'), icon: <SquareTerminal />, run: () => void terminalHere(node, workspace, cwd) });
  return out;
}

/** Text that shows what it names when pressed (an agent, a workspace, a
 * folder, a pane); plain text where there is nothing to show. */
export function Link({
  onShow,
  title,
  children,
  ...data
}: { onShow?: () => void; title?: string; children: ReactNode } & Record<`data-${string}`, string>) {
  if (!onShow)
    return (
      <Tooltip content={title}>
        <span>{children}</span>
      </Tooltip>
    );
  return (
    <Tooltip content={title}>
      <button
        type="button"
        className="collab-link"
        {...data}
        onClick={(e) => {
          e.stopPropagation();
          onShow();
        }}
      >
        {children}
      </button>
    </Tooltip>
  );
}

/** A translated sentence with an element (a link) where it names something:
 * text is given a mark for the name, which the element takes the place of,
 * so that each language keeps its own word order. */
export function sentenceWith(text: (name: string) => string, el: ReactNode): ReactNode {
  const mark = '\u0000';
  const [before, after = ''] = text(mark).split(mark);
  return (
    <>
      {before}
      {el}
      {after}
    </>
  );
}
