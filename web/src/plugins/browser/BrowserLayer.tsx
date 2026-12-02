// Browser panes' frames: manages Electron native `WebContentsView` instances
// through `host().browser`, syncing slot geometry via `NativeViewCoordinator`
// (rAF-coalesced, `[data-float]` occlusion), subscribing to nav state, popups,
// view focus, forwarded app shortcuts, and remote forward updates.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { terms, useTerms } from '../../state/terms';
import * as L from '../../term/layout';
import { CONTRACT_LIMITS, host, hostCaps } from '../../host';
import { actions, focusPaneInLayout } from '../../actions';
import { PREVIEW_CYCLE_COMMAND } from '../../components/terminalPreview/cycle';
import { detachedRecordForPane, isDetachedWindow, useDetachedTabs } from '../../detachedWindow';
import { useKeys, type Binding } from '../../keybindings';
import { applies, handleForwardedShortcut } from '../../keymap';
import { gestureOf } from '../../keys';
import { nativeViewsFor, nudgeNativeViews } from '../../lib/nativeViews';
import {
  forgetFrames,
  forwardKey,
  frameKey,
  frameKeyOfNativeViewId,
  isPopupFrame,
  nativeViewId,
  nextFrames,
  reportNav,
  setNativeFocused,
  setViewError,
  showPage,
  showSlot,
  slotElement,
  unbindPopupView,
  unloadPage,
  useFrames,
  type Frame,
  type Page,
} from './frames';
import { applyRemoteForwardsEvent, attachForward, errorText, meantUrl, openNativePopup, openPopup } from './api';
import { markProfileDeleted } from './webApps';
import { BROWSER_PLUGIN, BROWSER_VIEW, BrowserCommand } from './view';
import './browser.css';

type Layouts = ReturnType<typeof useTerms.getState>['machines'];
let viewsOf: { machines?: Layouts; list: string } = { list: '' };

/** The browser views of every layout read, as machine|id, one per line,
 * and the machines whose layout was read, as machine|: worked out again
 * only when a layout changes. */
function browserViewsOfLayouts(s: { machines: Layouts }): string {
  const changed =
    !viewsOf.machines ||
    Object.keys(s.machines).length !== Object.keys(viewsOf.machines).length ||
    Object.entries(s.machines).some(([m, mt]) => viewsOf.machines![m]?.layout !== mt.layout);
  if (changed) {
    const out: string[] = [];
    for (const [m, mt] of Object.entries(s.machines)) {
      if (!mt.layout) continue;
      out.push(`${m}|`);
      for (const ws of mt.layout.workspaces)
        for (const v of L.pluginViews(ws, BROWSER_PLUGIN, BROWSER_VIEW)) out.push(frameKey(m, v.view.id));
    }
    viewsOf = { machines: s.machines, list: out.sort().join('\n') };
  }
  return viewsOf.list;
}

/** How often a mounted frame's forward is used again, which keeps it from
 * ending idle. */
export const KEEPALIVE_MS = 5 * 60_000;

const SHORTCUT_STROKE_RE = /^[a-z0-9+]{1,64}$/;

/** Priority order when selecting up to 64 single-stroke app shortcuts to
 * intercept from native browser WebContentsViews. */
const PRIORITY_COMMANDS: readonly string[] = [
  BrowserCommand.FocusAddress,
  BrowserCommand.Reload,
  BrowserCommand.Open,
  BrowserCommand.Forwards,
  'app.commandPalette',
  'tab.close',
  'pane.close',
  'tab.new',
  'tab.next',
  'tab.previous',
  'tab.select1',
  'tab.select2',
  'tab.select3',
  'tab.select4',
  'tab.select5',
  'tab.select6',
  'tab.select7',
  'tab.select8',
  'tab.select9',
  'pane.splitRight',
  'pane.splitDown',
  'pane.focusLeft',
  'pane.focusRight',
  'pane.focusUp',
  'pane.focusDown',
  'pane.zoom',
  'view.zoomIn',
  'view.zoomOut',
  'view.zoomReset',
];

/** Commands that act on the focused terminal alone, which a browser pane
 * never is: their keys stay the page's (Cmd+Shift+V, Switch Agent Preview
 * Layout's, pastes without formatting in many web apps). */
const TERMINAL_ONLY_COMMANDS: ReadonlySet<string> = new Set([PREVIEW_CYCLE_COMMAND]);

/** Collects up to 64 canonical single-stroke app shortcuts valid for `browser.setShortcuts`. */
export function collectBrowserShortcuts(bindings: readonly Binding[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (stroke: string) => {
    if (out.length >= CONTRACT_LIMITS.maxBrowserShortcuts) return;
    // A modifier gesture (push-to-talk's "alt") is no stroke a view sees.
    if (!stroke || stroke.includes(' ') || gestureOf(stroke) || !SHORTCUT_STROKE_RE.test(stroke) || seen.has(stroke)) return;
    seen.add(stroke);
    out.push(stroke);
  };
  const applicable = bindings.filter((b) => applies(b.when, 'terminal') && !TERMINAL_ONLY_COMMANDS.has(b.command));
  const byCmd = new Map<string, Binding[]>();
  for (const b of applicable) {
    const list = byCmd.get(b.command);
    if (list) list.push(b);
    else byCmd.set(b.command, [b]);
  }
  for (const cmd of PRIORITY_COMMANDS) {
    for (const b of byCmd.get(cmd) ?? []) add(b.key);
  }
  for (const b of applicable) add(b.key);
  return out;
}

function parseFrameKey(k: string): { m: string; id: string } | undefined {
  const i = k.indexOf('|');
  if (i <= 0 || i === k.length - 1) return undefined;
  return { m: k.slice(0, i), id: k.slice(i + 1) };
}

/** Destroys a native browser view (or closes a popup view) in the main process. */
function destroyNativeFrame(k: string) {
  const vid = nativeViewId(k);
  const b = host().browser;
  if (isPopupFrame(k)) b.closePopup(vid);
  else b.destroy(vid);
}

/** The browser panes' layer: native WebContentsView coordinator; mounted once per page. */
export function BrowserLayer() {
  const frames = useFrames((s) => s.frames);
  const shown = useFrames((s) => s.shown);
  const viewsList = useTerms(browserViewsOfLayouts);
  const views = useMemo(() => new Set(viewsList ? viewsList.split('\n') : []), [viewsList]);
  const detachedRecords = useDetachedTabs((s) => s.records);
  const detachedWin = isDetachedWindow();
  const effectiveBindings = useKeys((s) => s.effective);

  // Maintain live frame set: keep alive hidden frames registered so main-process
  // BrowserHost manages freeze/unload; destroy immediately when a view leaves
  // the layout (not when merely moved to a detached window).
  useEffect(() => {
    const isDetached = (fr: Frame) => !detachedWin && !!detachedRecordForPane(fr.m, L.viewKey(fr.id), detachedRecords);
    const alive = (fr: Frame) => {
      if (isDetached(fr)) return false;
      return views.has(`${fr.m}|`) ? views.has(frameKey(fr.m, fr.id)) : undefined;
    };
    const s = useFrames.getState();
    const next = nextFrames(s.frames, s.shown, alive, Date.now());
    if (next !== s.frames) {
      for (const [k, fr] of Object.entries(s.frames)) {
        if (k in next) continue;
        if (isDetached(fr)) {
          // Tab moved to a detached window: hide without destroying so it
          // reparents cleanly without reloading.
          host().browser.place(nativeViewId(k), null);
        } else {
          destroyNativeFrame(k);
        }
      }
      useFrames.setState({ frames: next });
      forgetFrames(next);
    }
  }, [shown, views, detachedRecords, detachedWin]);

  // With the plugin turned off, destroy live non-detached native views and clear state.
  useEffect(() => {
    return () => {
      const cur = useFrames.getState().frames;
      const records = useDetachedTabs.getState().records;
      const det = isDetachedWindow();
      for (const [k, fr] of Object.entries(cur)) {
        if (!det && detachedRecordForPane(fr.m, L.viewKey(fr.id), records)) {
          host().browser.place(nativeViewId(k), null);
        } else {
          destroyNativeFrame(k);
        }
      }
      forgetFrames({});
      useFrames.setState({ frames: {}, pages: {}, nav: {}, viewErrors: {}, nativeFocused: undefined });
    };
  }, []);

  // Register up to 64 canonical app shortcuts with main process.
  useEffect(() => {
    const strokes = collectBrowserShortcuts(effectiveBindings);
    host().browser.setShortcuts(strokes);
  }, [effectiveBindings]);

  // Subscribe to native browser host events (nav state, popups, view focus,
  // shortcuts) and remote forward updates.
  useEffect(() => {
    const b = host().browser;
    const offs: Array<() => void> = [];
    offs.push(b.onOpen((url) => void openPopup(url)));
    offs.push(
      b.onNavState((st) => {
        const k = frameKeyOfNativeViewId(st.viewId);
        const page = useFrames.getState().pages[k];
        const url = page?.forward ? (meantUrl(st.url, page.forward.port, page.forward.local) ?? st.url) : st.url;
        const away = !!page?.forward && meantUrl(st.url, page.forward.port, page.forward.local) === undefined;
        reportNav(k, {
          url,
          title: st.title,
          favicon: st.favicon,
          loading: st.loading,
          back: st.canGoBack,
          forward: st.canGoForward,
          error: st.error,
          away,
        });
      }),
    );
    offs.push(b.onPopupOpen((popup) => void openNativePopup(popup)));
    offs.push(
      b.onPopupClosed((closed) => {
        const k = frameKeyOfNativeViewId(closed.viewId);
        const fr = useFrames.getState().frames[k] ?? useFrames.getState().shown[k] ?? parseFrameKey(k);
        unbindPopupView(k);
        if (fr) {
          terms.mutate(fr.m, (l) => L.closePane(l, L.viewKey(fr.id)));
        }
        if (closed.openerViewId) {
          const openerKey = frameKeyOfNativeViewId(closed.openerViewId);
          const opener = useFrames.getState().frames[openerKey] ?? parseFrameKey(openerKey);
          if (opener) actions.focusPane(opener.m, L.viewKey(opener.id));
          b.focus(closed.openerViewId);
        }
      }),
    );
    offs.push(
      b.onViewFocus((ev) => {
        const k = frameKeyOfNativeViewId(ev.viewId);
        setNativeFocused(k);
        const fr = useFrames.getState().frames[k] ?? useFrames.getState().shown[k] ?? parseFrameKey(k);
        if (fr) terms.mutate(fr.m, (l) => focusPaneInLayout(l, L.viewKey(fr.id)));
      }),
    );
    offs.push(
      b.onShortcut((ev) => {
        const k = frameKeyOfNativeViewId(ev.viewId);
        const fr = useFrames.getState().frames[k] ?? useFrames.getState().shown[k] ?? parseFrameKey(k);
        if (fr) terms.mutate(fr.m, (l) => focusPaneInLayout(l, L.viewKey(fr.id)));
        handleForwardedShortcut(ev.stroke, 'terminal');
      }),
    );
    if (hostCaps().forwards) {
      offs.push(host().forwards.onChanged(applyRemoteForwardsEvent));
    }
    const onHostFocus = () => setNativeFocused(undefined);
    window.addEventListener('focus', onHostFocus);
    offs.push(() => window.removeEventListener('focus', onHostFocus));
    return () => {
      for (const off of offs) off();
    };
  }, []);

  return (
    <div className="browser-layer">
      {Object.entries(frames).map(([k]) => (
        <BrowserFrame key={k} k={k} />
      ))}
    </div>
  );
}

function BrowserFrame({ k }: { k: string }) {
  const page = useFrames((s) => s.pages[k]);
  if (!page) return null;
  return <NativeBrowserFrame k={k} page={page} />;
}

/** Manages a single native Electron `WebContentsView` for frame `k` without
 * rendering any guest DOM element. Handles create / reparent / profile switch
 * / navigate, rAF placement, and `[data-float]` occlusion. */
function NativeBrowserFrame({ k, page }: { k: string; page: Page }) {
  const shown = useFrames((s) => s.shown[k]);
  const [ready, setReady] = useState(false);
  const viewId = nativeViewId(k);
  const stateRef = useRef<{ initialized: boolean; profile?: string; isApp?: boolean; lastSrc?: string }>({
    initialized: false,
  });

  useKeepAlive(k, page);

  // Create, adopt via reparent, switch profile, or navigate the native view.
  useEffect(() => {
    let dead = false;
    const b = host().browser;
    const cur = stateRef.current;

    const createFresh = async (url: string) => {
      setReady(false);
      const res = await b.create({
        viewId,
        url,
        ...(page.profile ? { profile: page.profile } : {}),
        isApp: !!page.isApp,
        ...(page.isApp && page.app ? { app: page.app } : {}),
      });
      if (dead) return;
      if (res.ok) {
        cur.initialized = true;
        cur.profile = page.profile;
        cur.isApp = page.isApp;
        cur.lastSrc = url;
        setViewError(k, undefined);
        setReady(true);
      } else {
        setViewError(k, res.error);
        if (res.error === 'deleted_profile' && page.profile) markProfileDeleted(page.profile);
        setReady(false);
      }
    };

    if (!cur.initialized) {
      if (isPopupFrame(k)) {
        cur.initialized = true;
        cur.profile = page.profile;
        cur.isApp = page.isApp;
        cur.lastSrc = page.src;
        setViewError(k, undefined);
        setReady(true);
        return;
      }
      // Try adopting an already-live view across main <-> detached windows first
      // so reparenting preserves navigation state without reloading.
      void b.reparent({ viewId, target: { window: 'self' } }).then((adopted) => {
        if (dead) return;
        if (adopted) {
          cur.initialized = true;
          cur.profile = page.profile;
          cur.isApp = page.isApp;
          cur.lastSrc = page.src;
          setViewError(k, undefined);
          setReady(true);
          return;
        }
        void createFresh(page.src);
      });
    } else if (cur.profile !== page.profile) {
      // Profile switched: recreate view in target session partition with current URL.
      void createFresh(page.src);
    } else if (cur.lastSrc !== page.src) {
      cur.lastSrc = page.src;
      void b.navigate(viewId, page.src).then((res) => {
        if (dead) return;
        if (!res.ok) setViewError(k, res.error);
        else setViewError(k, undefined);
      });
    }

    return () => {
      dead = true;
    };
  }, [k, viewId, page.src, page.profile, page.isApp]);

  // Bind the mounted slot DOM element to the document's NativeViewCoordinator
  // for rAF-coalesced `browser.place(viewId, rect | null)` & `[data-float]` occlusion.
  useLayoutEffect(() => {
    const el = shown ? slotElement(k) : undefined;
    if (!el || !ready) {
      host().browser.place(viewId, null);
      return;
    }
    const coord = nativeViewsFor(el.ownerDocument);
    const handle = coord.register(`browser:${k}`, el, {
      ready: true,
      visible: true,
      place: (rect) => host().browser.place(viewId, rect),
    });
    return () => handle.dispose();
  }, [k, viewId, shown, ready]);

  return null;
}

/** Uses a frame's forward every few minutes while the frame is mounted: a
 * forward that nothing uses ends idle. When the forward was explicitly stopped
 * (or its grant was revoked), it is NEVER auto-rebuilt by keepalive. */
function useKeepAlive(k: string, page: Page) {
  const fw = page.forward;
  const m = fw?.m;
  const port = fw?.port;
  useEffect(() => {
    if (m === undefined || port === undefined) return;
    const timer = window.setInterval(() => {
      if (useFrames.getState().stoppedForwards[forwardKey(m, port)]) {
        unloadPage(k);
        return;
      }
      attachForward(m, port).then(
        (f) => {
          if (!f) return unloadPage(k);
          const cur = useFrames.getState().pages[k];
          if (cur?.forward && cur.forward.local !== f.local) {
            const src = cur.src.replace(/:\d+(?=\/|$)/, `:${f.local}`);
            showPage(k, { ...cur, src, forward: { ...cur.forward, local: f.local } });
          }
        },
        (e) => console.warn(errorText(e, m)),
      );
    }, KEEPALIVE_MS);
    return () => window.clearInterval(timer);
  }, [k, m, port]);
}

/** The body of a browser pane on screen: the layer places the pane's native
 * WebContentsView over it. */
export function BrowserSlot({ m, id, children }: { m: string; id: string; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const k = frameKey(m, id);
  useLayoutEffect(() => showSlot({ m, id }, ref.current!), [m, id]);
  // The pane may have moved without changing its size.
  useLayoutEffect(() => {
    if (ref.current) nudgeNativeViews(ref.current.ownerDocument);
  });
  return (
    <div className="browser-slot" ref={ref} data-frame={k}>
      {children}
    </div>
  );
}
