import { commandWindow, isDomElement, mainWindow, trackWindow } from '@workspace/ui/window';
import { registerAuxiliary, type HostPorts } from '../host';
import { useDetachedTabs, type DetachedRecord } from '../state/tabWindows';
export { useDetachedTabs, type DetachedRecord } from '../state/tabWindows';
import { host } from '../host';
import { t } from '../i18n';
import { captureNavigation } from '../state/writeContext';
import { useStore } from '../state/store';
import { terms } from '../state/terms';
import * as L from '../core/layout';

export { DETACHED_CORE_COMMANDS } from '../core/detachedCommands';

/** Default size of a newly opened standalone tab window. */
export const DETACHED_WIDTH = 1040;
export const DETACHED_HEIGHT = 720;

export interface DetachedCurrent {
  m: string;
  wsId: string;
  tabIndex: number;
}

export interface PortalTab extends DetachedRecord {
  target: Window;
  root: HTMLElement;
  ports: HostPorts;
  /** Closes the window, its tab back in the main window (DetachedTabApp.tsx). */
  dock?: () => Promise<boolean>;
  dispose(): void;
}
const portals = new Map<string, PortalTab>();
export function portalTabs() {
  return [...portals.values()];
}
export function portalById(winId: string): PortalTab | undefined {
  return portals.get(winId);
}
export function portalFor(target: Window = commandWindow()) {
  return portalTabs().find((p) => p.target === target);
}
export function ownsPane(target: Window, m: string, key: string, records: Record<string, DetachedRecord>) {
  return detachedRecordForPane(m, key, records)?.winId === portalFor(target)?.winId;
}
export function isDetachedWindow(target: Window = commandWindow()) {
  return !!portalFor(target);
}
export function getDetachedCurrent(target: Window = commandWindow()): DetachedCurrent | undefined {
  const portal = portalFor(target);
  if (!portal) return;
  const { m, panes } = portal;
  const l = terms.presented(m);
  if (!l) return;
  for (const pane of panes) {
    const at = L.locate(l, terms.presentationKey(m, pane, portal.winId));
    if (at) return { m, wsId: l.workspaces[at.workspace].id, tabIndex: at.tab };
  }
}

/** Returns the detached window record holding `tab` of machine `m`, if any. */
export function detachedRecordForTab(
  m: string,
  tab: L.Tab,
  records: Record<string, DetachedRecord> = useDetachedTabs.getState().records,
): DetachedRecord | undefined {
  const panes = L.tabPanes(tab);
  for (const r of Object.values(records)) {
    if (r.m === m && r.panes.some((p) => panes.includes(terms.presentationKey(m, p, r.winId)))) return r;
  }
  return undefined;
}

/** The tabs of workspace ws of machine m that the main window shows, with
 * their indexes: those not open in detached windows. */
export function shownTabs(m: string, ws: L.Workspace): { tb: L.Tab; i: number }[] {
  const records = useDetachedTabs.getState().records;
  return ws.tabs.map((tb, i) => ({ tb, i })).filter(({ tb }) => !detachedRecordForTab(m, tb, records));
}

/** Returns the detached window record holding `pane` of machine `m`, if any. */
export function detachedRecordForPane(
  m: string,
  pane: string,
  records: Record<string, DetachedRecord> = useDetachedTabs.getState().records,
): DetachedRecord | undefined {
  for (const r of Object.values(records)) {
    if (r.m === m && r.panes.some((p) => terms.presentationKey(m, p, r.winId) === pane)) return r;
  }
  return undefined;
}

export function requestDockAll(m?: string, ws?: string) {
  for (const p of portals.values()) if ((!m || m === p.m) && (!ws || getDetachedCurrent(p.target)?.wsId === ws)) void p.dock?.();
}
export async function focusDetachedRecord(rec: DetachedRecord, _title?: string) {
  const portal = portals.get(rec.winId);
  if (!portal || portal.target.closed) return false;
  portal.target.focus();
  return true;
}
export function dockCurrentTab(target: Window = commandWindow()) {
  void portalFor(target)?.dock?.();
}
function publish() {
  const records: Record<string, DetachedRecord> = {};
  for (const { m, panes, winId } of portals.values()) records[winId] = { m, panes, winId };
  useDetachedTabs.setState({ records });
}
export function syncPortal(portal: PortalTab, panes: string[]) {
  if (!portals.has(portal.winId) || portal.panes.join('\n') === panes.join('\n')) return;
  portal.panes = panes;
  publish();
}

/** Visual attributes on <html> synced incrementally from the main window to
 * detached windows. Excludes transient interaction state (class / select-scoped)
 * and main-window chrome geometry (data-titlebar, data-fullscreen). */
const SYNCED_HTML_ATTRS = [
  'data-theme',
  'data-accent',
  'data-color-theme',
  'data-material',
  'data-density',
  'data-contrast',
  'data-motion',
  'style',
  'lang',
  'dir',
] as const;

function isSyncedSheet(node: Node): node is Element {
  if (!isDomElement(node)) return false;
  const tag = node.tagName;
  if (tag === 'LINK') return node.getAttribute('rel') === 'stylesheet';
  if (tag === 'STYLE') return !node.classList.contains('monaco-colors') && !node.classList.contains('monaco-tokens-styles');
  return false;
}

function mount(target: Window, winId: string, m: string, panes: string[]) {
  const source = mainWindow().document;
  const doc = target.document;
  const csp = doc.createElement('meta');
  csp.httpEquiv = 'Content-Security-Policy';
  csp.content = "script-src 'none'; child-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'";
  doc.head.prepend(csp);
  const root = doc.createElement('div');
  root.id = 'root';
  doc.body.append(root);
  const syncAttr = (name: string) => {
    const val = source.documentElement.getAttribute(name);
    if (val === null) {
      if (doc.documentElement.hasAttribute(name)) doc.documentElement.removeAttribute(name);
    } else if (doc.documentElement.getAttribute(name) !== val) {
      doc.documentElement.setAttribute(name, val);
    }
  };
  for (const attr of SYNCED_HTML_ATTRS) syncAttr(attr);
  const sheets = new Map<Element, Element>();
  const addSheet = (el: Element) => {
    if (sheets.has(el)) return;
    const clone = doc.importNode(el, true);
    sheets.set(el, clone);
    doc.head.append(clone);
  };
  const removeSheet = (el: Element) => {
    const clone = sheets.get(el);
    if (!clone) return;
    clone.remove();
    sheets.delete(el);
  };
  const updateSheet = (el: Element) => {
    const clone = sheets.get(el);
    if (!clone) return;
    if (el.tagName === 'LINK') {
      const href = el.getAttribute('href');
      if (href !== null && clone.getAttribute('href') !== href) clone.setAttribute('href', href);
    } else if (clone.textContent !== el.textContent) {
      clone.textContent = el.textContent;
    }
  };
  for (const el of Array.from(source.head.children)) {
    if (isSyncedSheet(el)) addSheet(el);
  }
  const htmlObserver = new MutationObserver((records) => {
    const seen = new Set<string>();
    for (const rec of records) {
      if (rec.attributeName && !seen.has(rec.attributeName)) {
        seen.add(rec.attributeName);
        syncAttr(rec.attributeName);
      }
    }
  });
  htmlObserver.observe(source.documentElement, { attributes: true, attributeFilter: [...SYNCED_HTML_ATTRS] });
  const headObserver = new MutationObserver((records) => {
    for (const rec of records) {
      if (rec.type === 'childList') {
        if (rec.target === source.head) {
          for (let i = 0; i < rec.removedNodes.length; i++) {
            const n = rec.removedNodes[i]!;
            if (isDomElement(n)) removeSheet(n);
          }
          for (let i = 0; i < rec.addedNodes.length; i++) {
            const n = rec.addedNodes[i]!;
            if (isSyncedSheet(n)) addSheet(n);
          }
        } else if (isDomElement(rec.target) && sheets.has(rec.target)) {
          updateSheet(rec.target);
        }
      } else if (rec.type === 'characterData') {
        const parent = rec.target.parentElement;
        if (parent && sheets.has(parent)) updateSheet(parent);
      } else if (rec.type === 'attributes' && isDomElement(rec.target)) {
        if (sheets.has(rec.target)) {
          if (!isSyncedSheet(rec.target)) removeSheet(rec.target);
          else updateSheet(rec.target);
        } else if (rec.target.parentElement === source.head && isSyncedSheet(rec.target)) {
          addSheet(rec.target);
        }
      }
    }
  });
  headObserver.observe(source.head, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['href', 'rel', 'class'],
  });
  const off = trackWindow(target);
  const ports = registerAuxiliary(target, winId);
  let editor: { dispose(): void } | undefined;
  const portal: PortalTab = {
    m,
    panes,
    winId,
    target,
    ports,
    root,
    dispose() {
      if (!portals.delete(winId)) return;
      htmlObserver.disconnect();
      headObserver.disconnect();
      off();
      editor?.dispose();
      clearInterval(check);
      target.removeEventListener('pagehide', hidden);
      publish();
    },
  };
  const gone = () => {
    clearInterval(check);
    // Electron asks before it closes. An unexpected destruction (e.g. a
    // blocked navigation) only returns ownership to the opener. Browsers
    // report a manual popup close after it has already happened.
    if (ports.window.detached || !target.closed || !portal.dock) return portal.dispose();
    void portal.dock().then(portal.dispose, portal.dispose);
  };
  const hidden = () =>
    setTimeout(() => {
      if (portals.has(winId)) gone();
    }, 0);
  const check = setInterval(() => {
    if (target.closed) gone();
  }, 500);
  target.addEventListener('pagehide', hidden);
  portals.set(winId, portal);
  void import('monaco-editor/base/browser/domStylesheets').then(({ attachEditorWindow }) => {
    if (portals.has(winId)) editor = attachEditorWindow(target);
  });
  publish();
  // Desktop detached windows stay hidden until DetachedTab signals windows.ready
  // after stylesheet cloning and first paint; browser popups focus immediately.
  if (!ports.window.detached) target.focus();
}

export async function openDetachedTab(
  m: string,
  wsId: string,
  index: number,
  opts: { screenX?: number; screenY?: number; width?: number; height?: number; title?: string } = {},
): Promise<boolean> {
  const layout = terms.presented(m);
  const ws = layout?.workspaces.find((w) => w.id === wsId);
  const tab = ws?.tabs[index];
  if (!ws || !tab || L.hasHeld(tab)) return false;
  const panes = L.tabPanes(tab);
  const pane = tab.focused || panes[0];
  if (!pane) return false;

  // If already detached, just bring that window forward using its stable key.
  const existing = detachedRecordForTab(m, tab);
  if (existing) {
    return await focusDetachedRecord(existing, opts.title);
  }

  const current = captureNavigation(m);
  const session = terms.layoutSession(m);
  if (!session) return false;
  const matches = L.captureTabInstance(tab);
  const locate = (layout: L.Layout | undefined) => {
    if (!current() || terms.layoutSession(m) !== session) return;
    const ws = layout?.workspaces.find((w) => w.id === wsId);
    return ws?.tabs.find(matches);
  };

  const liveTab = locate(terms.layout(m));
  if (!liveTab) return false;
  const livePane = liveTab.focused || panes[0];
  const liveExisting = detachedRecordForTab(m, liveTab);
  if (liveExisting) {
    return await focusDetachedRecord(liveExisting, opts.title);
  }

  const width = opts.width ?? DETACHED_WIDTH;
  const height = opts.height ?? DETACHED_HEIGHT;
  const x = typeof opts.screenX === 'number' ? Math.round(opts.screenX - width / 2) : undefined;
  const y = typeof opts.screenY === 'number' ? Math.round(opts.screenY - 24) : undefined;

  const winPort = host(mainWindow()).window;
  const token = winPort.canOpenTab
    ? await winPort.openTab({ m, pane: livePane, x, y, width, height, title: opts.title })
    : crypto.randomUUID();
  if (!token || !locate(terms.layout(m)) || detachedRecordForTab(m, liveTab)) return false;
  const parts = ['popup', `width=${width}`, `height=${height}`];
  if (x !== undefined) parts.push(`left=${Math.max(0, x)}`);
  if (y !== undefined) parts.push(`top=${Math.max(0, y)}`);
  const target = mainWindow().open('about:blank', token, parts.join(','));
  if (!target || target.closed) {
    useStore.getState().toast(t('window.popupBlocked'), undefined, undefined, 'warning');
    return false;
  }
  mount(target, token, m, panes);
  // Opening the native window is asynchronous too. Keep a selection the
  // user changed meanwhile and resolve both tabs from the layout being edited.
  {
    terms.mutate(m, (l) => {
      const tab = locate(l);
      const ws = l.workspaces.find((w) => w.id === wsId);
      if (!tab || !ws || ws.tabs[ws.selected] !== tab) return l;
      const records = useDetachedTabs.getState().records;
      const next = ws.tabs.findIndex((other) => other !== tab && !detachedRecordForTab(m, other, records));
      return next < 0 ? l : L.selectTab(l, wsId, next);
    });
  }
  return true;
}
