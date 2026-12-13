// Puts what agents made or opened (docs/features/47-agent-collab.md) in a
// tab of its workspace: every agent start_agent or handoff started (its
// chat, through the chat plugin's openTarget), every terminal run_in_pane
// ran, every file open_file opened (in the File Explorer's editor, or a
// preview pane without it), every preview open_preview opened and every page
// open_browser opened (through the browser plugin's openPage, as a pane
// whose id the hub chose: its view is the one the agent reads and drives).
// Nothing an agent makes is hidden. The tab opens behind the one shown unless the
// agent asked to focus it (which the user confirmed); a workspace the
// layout no longer has gives way to the one shown. Each writing page tries
// (a view-only page writes no layout); the layout's versioned writes keep
// one tab, and once this page's write holds the pane it tells the hub,
// which has the other pages drop it. A page that connects later places what
// is left (the snapshot's openings).
import { actions } from '../../actions';
import { whenLoaded } from '../../actions/context';
import { terms, useTerms } from '../../state/terms';
import { useStore } from '../../state/store';
import * as L from '../../workbench/layout';
import { FileOpenerService, serviceRegistry } from '../platform';
import { ensurePluginLoaded } from '../registry';
import { onOpening, openingDone, useCollab, type CollabOpening } from './api';

/** Tries of a placement whose write another page's write overtook. */
const ATTEMPTS = 3;
const RETRY_MS = 300;
/** How long a terminal's record has to reach this page: a layout leaf of
 * a terminal the page does not know would be taken for one that ended. */
const RECORD_MS = 10_000;

/** Resolves once machine m's terminal address is known to this page (true),
 * or not within RECORD_MS (false). */
function whenKnown(m: string, address: string): Promise<boolean> {
  const known = () => !!useTerms.getState().machines[m]?.terminals[address];
  if (known()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const off = useTerms.subscribe(() => {
      if (!known()) return;
      clearTimeout(timer);
      off();
      resolve(true);
    });
    const timer = setTimeout(() => {
      off();
      resolve(false);
    }, RECORD_MS);
  });
}

const placing = new Set<string>();

/** Places opening o once at a time on this page. */
export function placeOpening(o: CollabOpening): void {
  if (placing.has(o.id) || useStore.getState().viewOnly) return;
  placing.add(o.id);
  void place(o)
    .catch((e) => console.warn('collab: opening', o.id, e))
    .finally(() => placing.delete(o.id));
}

async function place(o: CollabOpening): Promise<void> {
  const m = o.nodeId;
  if (!useStore.getState().machines[m]) return;
  await whenLoaded(m);
  for (let i = 0; i < ATTEMPTS; i++) {
    // Another page placed it meanwhile.
    if (!useCollab.getState().openings[o.id]) return;
    const key = await put(o);
    if (!key) return;
    const written = await terms.whenWritten(m);
    const layout = terms.layout(m);
    if (written && layout && L.locate(layout, key)) {
      await openingDone(o.id);
      return;
    }
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
}

/** Puts o's pane in the layout: its key, or undefined when it cannot be. */
async function put(o: CollabOpening): Promise<string | undefined> {
  const m = o.nodeId;
  const layout = terms.layout(m);
  if (!layout) return undefined;
  const workspace = L.hasWorkspace(layout, o.workspaceId) ? o.workspaceId : undefined;
  if (o.action === 'open_terminal') {
    if (!o.terminalId || !(await whenKnown(m, o.terminalId))) return undefined;
    terms.mutate(m, (l) => L.openPane(l, { terminal: o.terminalId! }, workspace, o.focus));
    if (o.focus) actions.focusPane(m, o.terminalId);
    return o.terminalId;
  }
  if (o.action === 'open_file' || o.action === 'open_preview') {
    if (!o.path) return undefined;
    const opener = o.action === 'open_file' ? serviceRegistry.peek(FileOpenerService) : undefined;
    if (opener) return opener.openEditor(m, o.path, { line: o.line, workspace, select: o.focus });
    return openPreview(m, o.path, workspace, o.focus);
  }
  if (o.action === 'open_browser') {
    if (!o.url || !o.paneId) return undefined;
    const browser = await ensurePluginLoaded('browser');
    return (await browser?.openPage?.(m, o.url, { id: o.paneId, workspace, select: o.focus })) || undefined;
  }
  if (o.action !== 'open_agent' || !o.sessionId) return undefined;
  const chat = await ensurePluginLoaded('chat');
  const key = await chat?.viewStatus?.openTarget?.(
    { kind: 'chat', machine: m, chat: o.sessionId, ...(o.agentKind ? { agent: o.agentKind } : {}) },
    { workspace, select: o.focus },
  );
  return key || undefined;
}

/** Shows path in a preview pane of workspace (the shown one when undefined):
 * the one showing it already, else a new tab, behind unless select. */
function openPreview(m: string, path: string, workspace: string | undefined, select: boolean): string | undefined {
  const layout = terms.layout(m);
  if (!layout) return undefined;
  const ws = workspace ? layout.workspaces.find((w) => w.id === workspace) : L.selectedWorkspace(layout);
  let key = ws && L.previewViews(ws).find((v) => v.view.path === path)?.key;
  if (!key) {
    const id = L.newId();
    terms.mutate(m, (l) => L.openPane(l, { preview: { id, path } }, ws?.id, select));
    key = L.previewKey(id);
  }
  if (select) actions.focusPane(m, key);
  return key;
}

onOpening(placeOpening);
