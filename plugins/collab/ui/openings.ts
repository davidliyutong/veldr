// @state collaboration-openings | Window and immutable opening id | another page placed the pane or the target changed | check remaining hub openings | cancel waits before dropping a placement | Hub opening and committed layout
// @state-input collaboration-snapshot | A placement ends when removed from the snapshot
// @state-input terminal-layout | A confirmed version must contain the new pane
// @state-input write-context | A window or connection change retires pending placements
// Puts what agents made or opened (docs/features/47-agent-collab.md) in a
// tab of its workspace: every agent start_agent or handoff started (its
// chat, through the chat plugin's openTarget), every terminal run_in_pane
// ran, every file open_file opened (in the File Explorer's editor, or a
// preview pane without it), every preview open_preview opened and every page
// open_browser opened (through the browser plugin's openPage, as a pane
// whose id the hub chose: its view is the one the agent reads and drives).
// Nothing an agent makes is hidden. The tab opens behind the one shown unless the
// agent asked to focus it (which the user confirmed); a workspace the
// layout no longer has gives way to the one shown. The layout's versioned writes keep
// one tab, and once this page's write holds the pane it tells the hub,
// which has the other pages drop it. A page that connects later places what
// is left (the snapshot's openings).
import { actions } from '@host/workspace';
import { captureWrite } from '@host/writeContext';
import { terms, useTerms } from '@host/terminals';
import { useStore } from '@host/windowState';
import * as L from '@host/layout';
import { FileOpenerService, serviceRegistry } from '@host/services';
import { ensurePluginLoaded } from '@host/registry';
import { openingDone, useCollab, type CollabOpening } from './api';

/** Tries of a placement whose write another page's write overtook. */
const ATTEMPTS = 3;
const RETRY_MS = 300;
/** How long a terminal's record has to reach this page: a layout leaf of
 * a terminal the page does not know would be taken for one that ended. */
const RECORD_MS = 10_000;

// A terminal can reach the page after its opening. A retired placement
// stops waiting even when the next core never reuses that address.
function waitForRecord(signal: AbortSignal, known: () => boolean, ms = RECORD_MS): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (known()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (ready: boolean) => {
      clearTimeout(timer);
      off();
      signal.removeEventListener('abort', cancel);
      resolve(ready);
    };
    const cancel = () => finish(false);
    const off = useTerms.subscribe(() => {
      if (known()) finish(true);
    });
    const timer = setTimeout(cancel, ms);
    signal.addEventListener('abort', cancel, { once: true });
  });
}

export function followOpenings(lifetime: AbortSignal) {
  const pending = new Map<string, AbortController>();
  function sync(next: Record<string, CollabOpening>, previous: Record<string, CollabOpening>) {
    for (const [id, ac] of pending) {
      // A hub-assigned opening id is immutable across snapshots.
      if (next[id]) continue;
      pending.delete(id);
      ac.abort();
    }
    for (const o of Object.values(next)) {
      if (lifetime.aborted || pending.has(o.id) || previous[o.id] === o) continue;
      const ac = new AbortController();
      pending.set(o.id, ac);
      void place(o, ac.signal)
        .catch((error) => {
          if (!ac.signal.aborted) console.warn('collab: opening', o.id, error);
        })
        .finally(() => {
          if (pending.get(o.id) === ac) pending.delete(o.id);
        });
    }
  }
  const off = useCollab.subscribe((next, prev) => {
    if (next.openings !== prev.openings) sync(next.openings, prev.openings);
  });
  sync(useCollab.getState().openings, {});
  return () => {
    off();
    for (const ac of pending.values()) ac.abort();
    pending.clear();
  };
}

async function place(o: CollabOpening, signal: AbortSignal): Promise<void> {
  const m = o.nodeId;
  if (!useStore.getState().machines[m]) return;
  const writable = captureWrite();
  const model = terms;
  const active = model.capturePlacement(m);
  const current = () =>
    !signal.aborted &&
    terms === model &&
    active() &&
    writable() &&
    !!useStore.getState().machines[m] &&
    !!useCollab.getState().openings[o.id];
  const terminal = o.action === 'open_terminal' && o.terminalId;
  if (terminal && !(await waitForRecord(signal, () => !current() || !!model.terminal(m, terminal)))) return;
  for (let i = 0; i < ATTEMPTS && current(); i++) {
    const read = await model.whenLayoutLoaded(m, signal);
    const layout = read();
    if (!layout || !current()) return;
    const key = await put(o, layout, () => current() && !!read());
    if (!key || !current()) return;
    const saved = (await model.whenLayoutCommitted(m, signal))();
    if (!current()) return;
    if (saved && L.locate(saved, key)) {
      await openingDone(o, signal);
      return;
    }
    if (i + 1 < ATTEMPTS) await waitForRecord(signal, () => !current(), RETRY_MS);
  }
}

/** Puts o's pane in the layout: its key, or undefined when it cannot be. */
async function put(o: CollabOpening, layout: L.Layout, current: () => boolean): Promise<string | undefined> {
  const m = o.nodeId;
  const workspace = L.hasWorkspace(layout, o.workspaceId) ? o.workspaceId : undefined;
  if (o.action === 'open_terminal') {
    const terminal = o.terminalId;
    if (!terminal || !terms.terminal(m, terminal)) return;
    terms.mutate(m, (l) => L.openPane(l, { terminal }, workspace, o.focus));
    if (o.focus) actions.focusPane(m, terminal);
    return terminal;
  }
  if (o.action === 'open_file' || o.action === 'open_preview') {
    if (!o.path) return undefined;
    const opener = o.action === 'open_file' ? serviceRegistry.peek(FileOpenerService) : undefined;
    if (opener) return opener.openEditor(m, o.path, { line: o.line, workspace, select: o.focus });
    return openPreview(m, layout, o.path, workspace, o.focus);
  }
  if (o.action === 'open_browser') {
    if (!o.url || !o.paneId) return undefined;
    const browser = await ensurePluginLoaded('browser');
    if (!current()) return;
    return (await browser?.openPage?.(m, o.url, { id: o.paneId, workspace, select: o.focus })) || undefined;
  }
  if (o.action !== 'open_agent' || !o.sessionId) return undefined;
  const chat = await ensurePluginLoaded('chat');
  if (!current()) return;
  const key = await chat?.viewStatus?.openTarget?.(
    { kind: 'chat', machine: m, chat: o.sessionId, ...(o.agentKind ? { agent: o.agentKind } : {}) },
    { workspace, select: o.focus },
  );
  return key || undefined;
}

/** Shows path in a preview pane of workspace (the shown one when undefined):
 * the one showing it already, else a new tab, behind unless select. */
function openPreview(m: string, layout: L.Layout, path: string, workspace: string | undefined, select: boolean): string {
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
