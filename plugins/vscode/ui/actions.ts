// User-facing VS Code actions and CodeEditorService implementation.
import * as L from '@host/layout';
import { terms } from '@host/terminals';
import { useStore } from '@host/windowState';
import { confirmDialog } from '@workspace/ui/dialogState';
import { t } from '@host/i18n';
import { codeText, failureCode, jsonBody, request } from '@host/http';
import { dirname, focusDom, openBeside, originOf, paneDirectory, report, whenLoaded } from '@host/actionContext';
import type { CodeEditorApi } from '@host/services';
import { bridge, hasFrame, type BridgeCommand } from './bridge';
import { reloadFrame, setStopped } from './frames';
import { CodeIcon } from './view';

let activation: AbortSignal | undefined;
export function bindCodeActions(signal: AbortSignal) {
  activation = signal;
}

/** Shows a VS Code pane (and its machine) and gives it the keyboard; runs
 * cmd there. fresh: the pane was just opened. Asking for VS Code starts it
 * again on a machine whose code-server was stopped from this page. */
async function showCode(m: string, key: string, view: { id: string; folder: string }, fresh: boolean, cmd?: BridgeCommand) {
  setStopped(m, false);
  useStore.getState().selectMachine(m);
  terms.mutate(m, (l) => L.focusPane(l, key));
  focusDom(m, key);
  if (cmd) await bridge.command(m, view.id, view.folder, cmd, fresh).catch(report);
}

/** A VS Code window in a split beside from: the VS Code pane of that tab for
 * folder, else a new one; then cmd there (diff, Git Graph). */
async function codeBeside(m: string, folder: string | undefined, from: string | undefined, cmd: BridgeCommand) {
  const read = await whenLoaded(m, activation, from);
  const layout = read();
  if (!layout) return;
  const o = originOf(m, layout, from);
  const f = L.normFolder(folder ?? o.ws?.cwd ?? '');
  const found = o.ws ? L.codeViews(o.ws).find((v) => v.tab === o.tab && L.normFolder(v.view.folder) === f) : undefined;
  if (found) return showCode(m, found.key, found.view, !hasFrame(m, found.view.id), cmd);
  const view = { id: L.newId(), folder: f };
  openBeside(m, { code: view }, o.ws, o.from);
  await showCode(m, L.codeKey(view.id), view, true, cmd);
}

/** Opens VS Code for a folder (the workspace's by default) as a new tab of
 * the selected workspace, or selects the VS Code pane that workspace has
 * for the folder. */
export async function openCode(m: string, folder?: string): Promise<void> {
  const read = await whenLoaded(m, activation);
  const layout = read();
  if (!layout) return;
  const ws = L.selectedWorkspace(layout);
  const home = useStore.getState().machines[m]?.info?.home ?? '';
  const f = L.normFolder(folder ?? (ws?.cwd || home));
  const found = ws && L.codeViews(ws).find((v) => L.normFolder(v.view.folder) === f);
  if (found) return showCode(m, found.key, found.view, false);
  const view = { id: L.newId(), folder: f };
  terms.mutate(m, (l) => L.openPane(l, { code: view }, ws?.id));
  await showCode(m, L.codeKey(view.id), view, true);
}

/** Opens a file in VS Code at the line (and optional column). */
export async function openInCode(m: string, path: string, line?: number, col?: number, from?: string): Promise<void> {
  const read = await whenLoaded(m, activation, from);
  const layout = read();
  if (!layout) return;
  const o = originOf(m, layout, from);
  const cmd: BridgeCommand = { cmd: 'openFile', path, line, col };
  const views = o.ws ? L.codeViews(o.ws) : [];
  const holds = (v: (typeof views)[number]) => L.folderHolds(v.view.folder, path);
  const found = views.find((v) => v.tab === o.tab && holds(v)) ?? views.find(holds) ?? views.find((v) => v.tab === o.tab) ?? views[0];
  if (found) return showCode(m, found.key, found.view, !hasFrame(m, found.view.id), cmd);
  const near = [paneDirectory(m, o.from ? L.findLeaf(layout, o.from) : null), o.ws?.cwd].find((d) => d && L.folderHolds(d, path));
  const view = { id: L.newId(), folder: L.normFolder(near ?? dirname(path)) };
  openBeside(m, { code: view }, o.ws, o.from);
  await showCode(m, L.codeKey(view.id), view, true, cmd);
}

/** Shows a folder's changes (VS Code's multi-file diff) beside a pane. */
export function openDiff(m: string, folder?: string, from?: string): Promise<void> {
  return codeBeside(m, folder, from, { cmd: 'openDiff', repo: folder });
}

/** Opens Git Graph of a folder's repository beside a pane. */
export function openGitGraph(m: string, folder?: string, from?: string): Promise<void> {
  return codeBeside(m, folder, from, { cmd: 'gitGraph', repo: folder });
}

/** Loads a VS Code pane's window again. */
export function reloadCode(m: string, id: string): void {
  reloadFrame(m, id);
}

/** Stops a machine's code-server after asking, which frees its memory
 * there: it serves every window's and every client's VS Code panes of
 * the machine, so the question names those open here and says so. This
 * page's panes offer to start it again. A stop the hub refused is said
 * and changes nothing here. */
export async function stopCode(m: string): Promise<void> {
  const machine = useStore.getState().machines[m]?.label ?? m;
  const layout = terms.layout(m);
  const panes = (layout?.workspaces ?? []).flatMap((w) => w.tabs.flatMap((tab) => L.leavesOf(tab.root))).filter(L.isCodeLeaf).length;
  const ok = await confirmDialog({
    title: t('code.stopTitle', { machine }),
    message: t(panes === 1 ? 'code.stopBodyOne' : 'code.stopBody', { n: panes }),
    confirm: t('code.stopConfirm'),
    danger: true,
  });
  if (!ok) return;
  try {
    const res = await request(`/api/m/${encodeURIComponent(m)}/code/stop`, { method: 'POST' });
    if (!res.ok) throw new Error(t('code.stopFailed', { machine, error: codeText(failureCode(res, await jsonBody(res))) }));
    setStopped(m, true);
    useStore.getState().toast(t('code.stopDone', { machine }));
  } catch (e) {
    report(e);
  }
}

export const codeEditorApi: CodeEditorApi = {
  icon: CodeIcon,
  get openLabel() {
    return t('code.openInCode');
  },
  openFolder: openCode,
  openFile: (m, path, opts) => openInCode(m, path, opts?.line, opts?.col, opts?.from),
  openDiff,
  openGitGraph,
  reloadPane: reloadCode,
  stopServer: stopCode,
};
