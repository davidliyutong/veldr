// Browser panes' frames:
// - Desktop mode (`hostCaps().nativeBrowser`): manages Electron native
//   `WebContentsView` instances through `host().browser`, syncing slot geometry
//   via `NativeViewCoordinator` (rAF-coalesced, `[data-float]` occlusion),
//   subscribing to nav state, popups, view focus, and forwarded app shortcuts.
// - Browser client fallback (`!hostCaps().nativeBrowser`): keeps one `<iframe>`
//   per frame in `.browser-layer` placed over each pane's slot.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { terms, useTerms } from '../../state/terms';
import * as L from '../../term/layout';
import { CONTRACT_LIMITS, host, hostCaps } from '../../host';
import { actions, focusPaneInLayout } from '../../actions';
import { detachedRecordForPane, isDetachedWindow, useDetachedTabs } from '../../detachedWindow';
import { useKeys, type Binding } from '../../keybindings';
import { applies, handleForwardedShortcut } from '../../keymap';
import { nativeViewsFor, nudgeNativeViews } from '../../lib/nativeViews';
import {
  focusedFrame,
  forgetFrames,
  forwardKey,
  frameKey,
  frameKeyOfNativeViewId,
  isPopupFrame,
  mountFrame,
  nativeViewId,
  nextFrames,
  place,
  placeAll,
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
import { attachForward, errorText, meantUrl, openNativePopup, openPopup } from './api';
import { markProfileDeleted } from './webApps';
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
      for (const ws of mt.layout.workspaces) for (const v of L.pluginViews(ws, 'browser', 'page')) out.push(frameKey(m, v.view.id));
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
  'browser.focusAddress',
  'browser.reload',
  'browser.open',
  'browser.forwards',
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

/** Collects up to 64 canonical single-stroke app shortcuts valid for `browser.setShortcuts`. */
export function collectBrowserShortcuts(bindings: readonly Binding[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (stroke: string) => {
    if (out.length >= CONTRACT_LIMITS.maxBrowserShortcuts) return;
    if (!stroke || stroke.includes(' ') || !SHORTCUT_STROKE_RE.test(stroke) || seen.has(stroke)) return;
    seen.add(stroke);
    out.push(stroke);
  };
  const applicable = bindings.filter((b) => applies(b.when, 'terminal'));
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

/** The browser panes' layer: native view coordinator in desktop mode, or
 * iframe overlay layer in browser mode; mounted once per page. */
export function BrowserLayer() {
  const frames = useFrames((s) => s.frames);
  const shown = useFrames((s) => s.shown);
  const viewsList = useTerms(browserViewsOfLayouts);
  const views = useMemo(() => new Set(viewsList ? viewsList.split('\n') : []), [viewsList]);
  const detachedRecords = useDetachedTabs((s) => s.records);
  const detachedWin = isDetachedWindow();
  const native = hostCaps().nativeBrowser;
  const effectiveBindings = useKeys((s) => s.effective);

  // Maintain live frame set. In native desktop mode, keep alive hidden frames
  // registered so main-process BrowserHost manages freeze/unload; destroy
  // immediately when a view leaves the layout (not when merely detached).
  useEffect(() => {
    const isDetached = (fr: Frame) => !detachedWin && !!detachedRecordForPane(fr.m, L.viewKey(fr.id), detachedRecords);
    const alive = (fr: Frame) => {
      if (isDetached(fr)) return false;
      return views.has(`${fr.m}|`) ? views.has(frameKey(fr.m, fr.id)) : undefined;
    };
    const update = () => {
      const s = useFrames.getState();
      const next = nextFrames(s.frames, s.shown, alive, Date.now(), { keepHidden: native });
      if (next !== s.frames) {
        if (native) {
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
        }
        useFrames.setState({ frames: next });
        forgetFrames(next);
      }
    };
    update();
    if (native) return;
    // Browser iframe mode: expire off-screen iframes periodically.
    const timer = window.setInterval(update, 60_000);
    return () => window.clearInterval(timer);
  }, [shown, views, detachedRecords, detachedWin, native]);

  // With the plugin turned off, destroy live non-detached native views and clear state.
  useEffect(() => {
    return () => {
      const cur = useFrames.getState().frames;
      if (hostCaps().nativeBrowser) {
        const records = useDetachedTabs.getState().records;
        const det = isDetachedWindow();
        for (const [k, fr] of Object.entries(cur)) {
          if (!det && detachedRecordForPane(fr.m, L.viewKey(fr.id), records)) {
            host().browser.place(nativeViewId(k), null);
          } else {
            destroyNativeFrame(k);
          }
        }
      }
      forgetFrames({});
      useFrames.setState({ frames: {}, pages: {}, nav: {}, viewErrors: {}, nativeFocused: undefined });
    };
  }, []);

  // Register up to 64 canonical app shortcuts with main process when in native mode.
  useEffect(() => {
    if (!native) return;
    const strokes = collectBrowserShortcuts(effectiveBindings);
    host().browser.setShortcuts(strokes);
  }, [native, effectiveBindings]);

  // Subscribe to native browser host events (nav state, popups, view focus, shortcuts).
  useEffect(() => {
    const b = host().browser;
    const offs: Array<() => void> = [];
    offs.push(b.onOpen((url) => void openPopup(url)));
    if (native) {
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
      const onHostFocus = () => setNativeFocused(undefined);
      window.addEventListener('focus', onHostFocus);
      offs.push(() => window.removeEventListener('focus', onHostFocus));
    }
    return () => {
      for (const off of offs) off();
    };
  }, [native]);

  // Browser iframe mode: keep iframes aligned to slots on resize and track blur focus.
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (native) return;
    window.addEventListener('resize', placeAll);
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(placeAll);
    if (layer.current) ro?.observe(layer.current);
    return () => {
      window.removeEventListener('resize', placeAll);
      ro?.disconnect();
    };
  }, [native]);

  useEffect(() => {
    if (native) return;
    const onBlur = () =>
      setTimeout(() => {
        const k = focusedFrame();
        const fr = k ? useFrames.getState().frames[k] : undefined;
        if (fr) terms.mutate(fr.m, (l) => focusPaneInLayout(l, L.viewKey(fr.id)));
      });
    window.addEventListener('blur', onBlur);
    return () => window.removeEventListener('blur', onBlur);
  }, [native]);

  return (
    <div className="browser-layer" ref={layer}>
      {Object.entries(frames).map(([k, fr]) => (
        <BrowserFrame key={native ? k : `${k}#${fr.load}`} k={k} frame={fr} native={native} />
      ))}
    </div>
  );
}

function BrowserFrame({ k, frame, native }: { k: string; frame: Frame; native: boolean }) {
  const page = useFrames((s) => s.pages[k]);
  if (!page) return null;
  return native ? <NativeBrowserFrame k={k} page={page} /> : <PageFrame k={k} frame={frame} page={page} />;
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

function PageFrame({ k, frame, page }: { k: string; frame: Frame; page: Page }) {
  const ref = useRef<HTMLIFrameElement>(null);
  useLayoutEffect(() => mountFrame(k, ref.current!), [k]);
  useKeepAlive(k, page);
  return (
    <iframe
      ref={ref}
      className="browser-frame"
      data-frame={k}
      data-m={frame.m}
      src={page.src}
      title={page.url}
      // Pages of other origins that run scripts, and nothing of the UI's.
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"
      referrerPolicy="no-referrer"
      allow="clipboard-write"
    />
  );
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

/** The body of a browser pane on screen: the layer places the pane's frame
 * (or native WebContentsView) over it. */
export function BrowserSlot({ m, id, children }: { m: string; id: string; children?: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const k = frameKey(m, id);
  useLayoutEffect(() => showSlot({ m, id }, ref.current!), [m, id]);
  // The pane may have moved without changing its size.
  useLayoutEffect(() => {
    if (hostCaps().nativeBrowser) {
      if (ref.current) nudgeNativeViews(ref.current.ownerDocument);
    } else {
      place(k);
    }
  });
  return (
    <div className="browser-slot" ref={ref} data-frame={k}>
      {children}
    </div>
  );
}
