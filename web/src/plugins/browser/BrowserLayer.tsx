// Browser panes' frames: manages Electron native `WebContentsView` instances
// through `host().browser`, syncing slot geometry via `NativeViewCoordinator`
// (rAF-coalesced, `[data-float]` occlusion), subscribing to nav state, popups,
// view focus, forwarded app shortcuts, and remote forward updates.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { terms, useTerms } from '../../state/terms';
import * as L from '../../workbench/layout';
import { CONTRACT_LIMITS, host, hostCaps, type BrowserFoundInPageEvent } from '../../host';
import { actions, focusPaneInLayout } from '../../actions';
import { PaneFindBar } from '../../components/FindBar';
import { PREVIEW_CYCLE_COMMAND } from '../../terminalPreview/cycle';
import { detachedRecordForPane, isDetachedWindow, useDetachedTabs } from '../../workbench/detachedWindow';
import { paneFindKey, setNativeFindTarget, useFindTarget, withPreferredFindTarget } from '../../findTarget';
import { t } from '../../i18n';
import { useKeys, type Binding } from '../../commands/keybindings';
import { applies, handleForwardedShortcut } from '../../commands/keymap';
import { gestureOf } from '../../commands/keys';
import { nativeViewsFor, nudgeNativeViews } from '../../lib/nativeViews';
import { startVisiblePolling } from '../../lib/scheduler';
import { isPluginOn } from '../registry';
import {
  boundPopupViews,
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
import { applyRemoteForwardsEvent, attachForward, errorText, meantUrl, openNativePopup } from './api';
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
  'find.open',
  'find.next',
  'find.previous',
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
 * Layout's, pastes without formatting in many web apps); and the window's
 * Undo, whose key a page (and VS Code) undoes its own edits with. */
const TERMINAL_ONLY_COMMANDS: ReadonlySet<string> = new Set([PREVIEW_CYCLE_COMMAND, 'app.undo']);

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

/** Destroys all live native browser views (and any pre-bound popup views)
 * owned by this window (hiding frames detached into another window while the
 * plugin remains enabled) and clears frame state. */
export function destroyLiveFrames() {
  const cur = useFrames.getState().frames;
  const records = useDetachedTabs.getState().records;
  const det = isDetachedWindow();
  const keepDetached = !det && isPluginOn(BROWSER_PLUGIN);
  const handled = new Set<string>();
  for (const [k, fr] of Object.entries(cur)) {
    handled.add(k);
    if (keepDetached && detachedRecordForPane(fr.m, L.viewKey(fr.id), records)) {
      host().browser.place(nativeViewId(k), null);
    } else {
      destroyNativeFrame(k);
    }
  }
  for (const [k, vid] of boundPopupViews()) {
    if (!handled.has(k)) host().browser.closePopup(vid);
    unbindPopupView(k);
  }
  forgetFrames({});
  useFrames.setState({ frames: {}, pages: {}, nav: {}, viewErrors: {}, nativeFocused: undefined });
}

/** Per-frame subscribers for Electron `browser.foundInPage` updates. */
const foundListeners = new Map<string, (ev: BrowserFoundInPageEvent) => void>();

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

  // With the plugin turned off or unmounted, destroy live native views and clear state.
  useEffect(() => destroyLiveFrames, []);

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
        const shown = useFrames.getState().shown[k];
        if (!shown) return;
        setNativeFocused(k);
        const fr = useFrames.getState().frames[k] ?? shown;
        setNativeFindTarget(paneFindKey(fr.m, L.viewKey(fr.id)));
        terms.mutate(fr.m, (l) => focusPaneInLayout(l, L.viewKey(fr.id)));
      }),
    );
    offs.push(
      b.onShortcut((ev) => {
        const k = frameKeyOfNativeViewId(ev.viewId);
        const fr = useFrames.getState().frames[k] ?? useFrames.getState().shown[k] ?? parseFrameKey(k);
        if (fr) {
          const pane = L.viewKey(fr.id);
          terms.mutate(fr.m, (l) => focusPaneInLayout(l, pane));
          withPreferredFindTarget(paneFindKey(fr.m, pane), () => handleForwardedShortcut(ev.stroke, 'terminal'));
          return;
        }
        handleForwardedShortcut(ev.stroke, 'terminal');
      }),
    );
    offs.push(
      b.onFoundInPage((ev) => {
        const k = frameKeyOfNativeViewId(ev.viewId);
        foundListeners.get(k)?.(ev);
      }),
    );
    if (hostCaps().forwards) {
      offs.push(host().forwards.onChanged(applyRemoteForwardsEvent));
    }
    const onHostFocus = () => {
      setNativeFocused(undefined);
      setNativeFindTarget(undefined);
    };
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
  // for pre-paint microtask-coalesced `browser.place(viewId, rect | null)` & `[data-float]` occlusion.
  const hadHandleRef = useRef(false);
  useLayoutEffect(() => {
    const el = shown ? slotElement(k) : undefined;
    if (!el || !ready) {
      // When a previously registered coordinator handle just disposed, the
      // coordinator already coalesced its hide after any incoming tab's show;
      // avoid firing a duplicate synchronous hide ahead of the incoming view.
      if (!hadHandleRef.current && ready) {
        host().browser.place(viewId, null);
      }
      hadHandleRef.current = false;
      return;
    }
    const coord = nativeViewsFor(el.ownerDocument);
    const handle = coord.register(`browser:${k}`, el, {
      ready: true,
      visible: true,
      place: (rect) => host().browser.place(viewId, rect),
    });
    hadHandleRef.current = true;
    return () => handle.dispose();
  }, [k, viewId, shown, ready]);

  return null;
}

interface SharedKeepAlive {
  m: string;
  port: number;
  frames: Set<string>;
  stop?: () => void;
}

const keepAlives = new Map<string, SharedKeepAlive>();

function retainKeepAlive(k: string, m: string, port: number): () => void {
  const fk = forwardKey(m, port);
  let entry = keepAlives.get(fk);
  if (!entry) {
    const next: SharedKeepAlive = { m, port, frames: new Set() };
    next.stop = startVisiblePolling(
      KEEPALIVE_MS,
      () => {
        const targets = [...next.frames];
        if (targets.length === 0) return;
        if (useFrames.getState().stoppedForwards[fk]) {
          for (const frameK of targets) unloadPage(frameK);
          return;
        }
        return attachForward(m, port).then(
          (f) => {
            const liveTargets = [...next.frames];
            if (!f) {
              for (const frameK of liveTargets) unloadPage(frameK);
              return;
            }
            for (const frameK of liveTargets) {
              const cur = useFrames.getState().pages[frameK];
              if (cur?.forward && cur.forward.m === m && cur.forward.port === port && cur.forward.local !== f.local) {
                const src = cur.src.replace(/:\d+(?=\/|$)/, `:${f.local}`);
                showPage(frameK, { ...cur, src, forward: { ...cur.forward, local: f.local } });
              }
            }
          },
          (e) => console.warn(errorText(e, m)),
        );
      },
      { maxBackoffMs: KEEPALIVE_MS, immediate: false, runOnShow: true },
    );
    entry = next;
    keepAlives.set(fk, entry);
  }
  const curEntry = entry;
  curEntry.frames.add(k);
  return () => {
    curEntry.frames.delete(k);
    if (curEntry.frames.size === 0) {
      curEntry.stop?.();
      curEntry.stop = undefined;
      if (keepAlives.get(fk) === curEntry) keepAlives.delete(fk);
    }
  };
}

/** Uses a frame's forward every few minutes while at least one frame on that
 * `(m, port)` is mounted and the window is visible: a forward that nothing uses
 * ends idle. Deduplicated across tabs/frames on the same `(m, port)`. When the
 * forward was explicitly stopped (or its grant was revoked), it is NEVER
 * auto-rebuilt by keepalive. */
function useKeepAlive(k: string, page: Page) {
  const fw = page.forward;
  const m = fw?.m;
  const port = fw?.port;
  useEffect(() => {
    if (m === undefined || port === undefined) return;
    return retainKeepAlive(k, m, port);
  }, [k, m, port]);
}

/** The body of a browser pane on screen: the layer places the pane's native
 * WebContentsView over it, with an inline top-right <PaneFindBar /> strip when
 * find-in-page is active so the native view resizes beneath it without occlusion. */
export function BrowserSlot({ m, id, shown = true, children }: { m: string; id: string; shown?: boolean; children?: ReactNode }) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const k = frameKey(m, id);
  const viewId = nativeViewId(k);
  const hasPage = useFrames((s) => !!s.pages[k]);
  const pageSrc = useFrames((s) => s.pages[k]?.src);
  const [finding, setFinding] = useState(false);
  const [query, setQuery] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [focusSeq, setFocusSeq] = useState(0);
  const [matches, setMatches] = useState<{ total: number; selected?: number }>({ total: 0 });
  const findingRef = useRef(false);
  findingRef.current = finding;

  useLayoutEffect(() => (shown ? showSlot({ m, id }, ref.current!) : undefined), [m, id, shown]);
  // The pane may have moved or toggled the find strip without changing outer size.
  useLayoutEffect(() => {
    if (shown && ref.current) nudgeNativeViews(ref.current.ownerDocument);
  });

  // Subscribe to Chromium `found-in-page` updates while the find bar is open.
  useEffect(() => {
    if (!finding) return;
    const onResult = (ev: BrowserFoundInPageEvent) => {
      setMatches({
        total: ev.matches,
        selected: ev.matches > 0 && ev.activeMatchOrdinal > 0 ? ev.activeMatchOrdinal - 1 : undefined,
      });
    };
    foundListeners.set(k, onResult);
    return () => {
      if (foundListeners.get(k) === onResult) foundListeners.delete(k);
    };
  }, [k, finding]);

  // Clear or close find when the page unloads or navigates.
  useEffect(() => {
    if (!hasPage && findingRef.current) {
      setFinding(false);
      setMatches({ total: 0 });
      host().browser.stopFindInPage(viewId, 'clearSelection');
    } else if (findingRef.current) {
      setMatches({ total: 0 });
    }
  }, [hasPage, pageSrc, viewId]);

  // Stop any active find session if the slot unmounts while open.
  useEffect(() => {
    return () => {
      if (findingRef.current) host().browser.stopFindInPage(viewId, 'clearSelection');
    };
  }, [viewId]);

  const runFind = (text: string, opts: { forward?: boolean; findNext?: boolean; matchCase?: boolean }) => {
    if (!text) {
      host().browser.stopFindInPage(viewId, 'clearSelection');
      setMatches({ total: 0 });
      return;
    }
    host().browser.findInPage({ viewId, text, ...opts });
  };

  const openFind = (seed?: string) => {
    if (!hasPage) return;
    setFinding(true);
    setFocusSeq((n) => n + 1);
    const nextQuery = seed !== undefined && seed !== '' ? seed : query;
    if (seed !== undefined && seed !== '') setQuery(seed);
    if (nextQuery) runFind(nextQuery, { forward: true, findNext: false, matchCase });
  };

  const stepFind = (forward: boolean) => {
    if (!hasPage) return;
    if (!finding || !query) {
      openFind();
      return;
    }
    runFind(query, { forward, findNext: true, matchCase });
  };

  const closeFind = () => {
    setFinding(false);
    setMatches({ total: 0 });
    host().browser.stopFindInPage(viewId, 'clearSelection');
    host().browser.focus(viewId);
  };

  useFindTarget(
    paneFindKey(m, L.viewKey(id)),
    wrapRef,
    {
      open: openFind,
      next: () => stepFind(true),
      previous: () => stepFind(false),
      close: closeFind,
    },
    hasPage,
  );

  return (
    <div className="browser-slot-wrap" ref={wrapRef}>
      {finding && hasPage && (
        <div className="browser-find-strip">
          <PaneFindBar
            floating={false}
            query={query}
            onQueryChange={(next) => {
              setQuery(next);
              runFind(next, { forward: true, findNext: false, matchCase });
            }}
            total={matches.total}
            selected={matches.selected}
            focusSeq={focusSeq}
            caseSensitive={matchCase}
            onToggleCaseSensitive={() => {
              const next = !matchCase;
              setMatchCase(next);
              if (query) runFind(query, { forward: true, findNext: false, matchCase: next });
            }}
            label={t('browser.find')}
            onPrevious={() => stepFind(false)}
            onNext={() => stepFind(true)}
            onClose={closeFind}
          />
        </div>
      )}
      <div className="browser-slot" ref={ref} data-frame={k}>
        {children}
      </div>
    </div>
  );
}
