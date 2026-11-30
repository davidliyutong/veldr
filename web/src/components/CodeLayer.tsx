// VS Code panes:
// - Desktop mode (`hostCaps().isolatedVscode`): mounts isolated-origin native
//   Electron `WebContentsView` instances via `NativeCodeFrame` with rAF sync,
//   `[data-float]` occlusion, and `host().vscode.onFocus` focus reporting.
// - Browser client fallback (`!hostCaps().isolatedVscode`): keeps one
//   same-origin `<iframe>` per VS Code pane in `.code-layer` over its slot.

import { memo, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Power } from 'lucide-react';
import { useStore } from '../state/store';
import { useTerms } from '../state/terms';
import { registerPane } from '../state/panes';
import { host, hostCaps } from '../host';
import { nudgeNativeViews } from '../lib/nativeViews';
import * as L from '../term/layout';
import {
  codeUrl,
  focusFrame,
  forgetNativeFrames,
  frameKey,
  frameLoaded,
  mountFrame,
  nativeViewFocused,
  nextFrames,
  place,
  placeAll,
  setNativeFocused,
  setStopped,
  showSlot,
  useFrames,
  type Frame,
} from '../codeFrames';
import { t } from '../i18n';
import { useSettings } from '../settings';
import { setPluginSwitch, usePluginOn } from '../plugins/registry';
import { NativeCodeFrame } from '../plugins/vscode/native';
import { detachedRecordForPane, isDetachedWindow, useDetachedTabs } from '../detachedWindow';

type Machines = ReturnType<typeof useStore.getState>['machines'];
let usableOf: { machines?: Machines; list: string } = { list: '' };

/** The ids of the machines that can have VS Code (the hub lists them and
 * they are not disabled), one per line: worked out again only when the
 * machines change, not on every change of the store. */
function usableMachines(s: { machines: Machines }): string {
  if (s.machines !== usableOf.machines) {
    const list = Object.values(s.machines)
      .filter((x) => x.status !== 'disabled')
      .map((x) => x.id)
      .sort()
      .join('\n');
    usableOf = { machines: s.machines, list };
  }
  return usableOf.list;
}

type Layouts = ReturnType<typeof useTerms.getState>['machines'];
let viewsOf: { machines?: Layouts; list: string } = { list: '' };

/** The VS Code views of every layout read, as machine|id, one per line, and
 * the machines whose layout was read, as machine|: worked out again only
 * when a layout changes. */
function codeViewsOfLayouts(s: { machines: Layouts }): string {
  const changed =
    !viewsOf.machines ||
    Object.keys(s.machines).length !== Object.keys(viewsOf.machines).length ||
    Object.entries(s.machines).some(([m, mt]) => viewsOf.machines![m]?.layout !== mt.layout);
  if (changed) {
    const out: string[] = [];
    for (const [m, mt] of Object.entries(s.machines)) {
      if (!mt.layout) continue;
      out.push(`${m}|`);
      for (const ws of mt.layout.workspaces) for (const v of L.codeViews(ws)) out.push(frameKey(m, v.view.id));
    }
    viewsOf = { machines: s.machines, list: out.sort().join('\n') };
  }
  return viewsOf.list;
}

/** Why a machine's VS Code panes show no VS Code: the VS Code plugin off,
 * view only, the machine disabled, or code-server stopped from this
 * page. */
export type CodeOff = 'plugin' | 'viewOnly' | 'disabled' | 'stopped';

export function useCodeOff(m: string): CodeOff | undefined {
  const on = usePluginOn('vscode');
  const viewOnly = useStore((s) => s.viewOnly);
  const disabled = useStore((s) => s.machines[m]?.status === 'disabled');
  const stopped = useFrames((s) => !!s.stopped[m]);
  return !on ? 'plugin' : viewOnly ? 'viewOnly' : disabled ? 'disabled' : stopped ? 'stopped' : undefined;
}

/** The VS Code panes' layer: isolated native WebContentsView coordinator in
 * desktop mode, or iframe overlay layer in browser mode; once per page. */
export const CodeLayer = memo(function CodeLayer() {
  const frames = useFrames((s) => s.frames);
  const shown = useFrames((s) => s.shown);
  const stopped = useFrames((s) => s.stopped);
  const viewOnly = useStore((s) => s.viewOnly);
  const on = usePluginOn('vscode');
  const usableList = useStore(usableMachines);
  const viewsList = useTerms(codeViewsOfLayouts);
  const usable = useMemo(() => new Set(usableList ? usableList.split('\n') : []), [usableList]);
  const views = useMemo(() => new Set(viewsList ? viewsList.split('\n') : []), [viewsList]);
  const detachedRecords = useDetachedTabs((s) => s.records);
  const detachedWin = isDetachedWindow();
  const isolated = hostCaps().isolatedVscode;

  useEffect(() => {
    // Disabled and removed machines have no code-server, nor any with the
    // plugin off.
    const off = (m: string) => !on || viewOnly || !usable.has(m) || !!stopped[m];
    const isDetached = (fr: Frame) => !detachedWin && !!detachedRecordForPane(fr.m, L.codeKey(fr.id), detachedRecords);
    // A view is alive while its machine's layout holds it and it has not moved
    // to a detached window; unknown while that layout is not read (away).
    const alive = (fr: Frame) => {
      if (isDetached(fr)) return false;
      return views.has(`${fr.m}|`) ? views.has(frameKey(fr.m, fr.id)) : undefined;
    };
    const update = () => {
      const s = useFrames.getState();
      const next = nextFrames(s.frames, s.shown, alive, off, Date.now(), { keepHidden: isolated });
      if (next !== s.frames) {
        if (isolated) {
          const v = host().vscode;
          for (const [k, fr] of Object.entries(s.frames)) {
            if (k in next) continue;
            if (isDetached(fr) && !off(fr.m)) {
              // Moved to a detached window: hide without destroying so it
              // reparents cleanly without reloading.
              v.place(k, null);
            } else {
              v.destroy(k);
            }
          }
          forgetNativeFrames(next);
        }
        useFrames.setState({ frames: next });
      }
    };
    update();
    if (isolated) return;
    // Browser iframe mode: expire off-screen iframes periodically.
    const timer = window.setInterval(update, 60_000);
    return () => window.clearInterval(timer);
  }, [shown, stopped, viewOnly, usable, views, on, detachedRecords, detachedWin, isolated]);

  // Isolated native mode: subscribe to main-process focus events so bridge
  // window matching works without touching iframe DOM.
  useEffect(() => {
    if (!isolated) return;
    const offFocus = host().vscode.onFocus((ev) => {
      nativeViewFocused(ev.viewId);
    });
    const onHostFocus = () => setNativeFocused(undefined);
    window.addEventListener('focus', onHostFocus);
    return () => {
      offFocus();
      window.removeEventListener('focus', onHostFocus);
    };
  }, [isolated]);

  // Browser iframe mode: keep iframes aligned to slots on resize.
  const layer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (isolated) return;
    window.addEventListener('resize', placeAll);
    const ro = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(placeAll);
    if (layer.current) ro?.observe(layer.current);
    return () => {
      window.removeEventListener('resize', placeAll);
      ro?.disconnect();
    };
  }, [isolated]);

  return (
    <div className="code-layer" ref={layer}>
      {Object.entries(frames).map(([k, fr]) =>
        isolated ? <NativeCodeFrame key={k} k={k} frame={fr} /> : <CodeFrame key={`${k}#${fr.load}`} k={k} frame={fr} />,
      )}
    </div>
  );
});

function CodeFrame({ k, frame }: { k: string; frame: Frame }) {
  const ref = useRef<HTMLIFrameElement>(null);
  useLayoutEffect(() => mountFrame(k, ref.current!), [k]);
  return (
    <iframe
      ref={ref}
      className="code-frame"
      data-frame={k}
      data-m={frame.m}
      src={codeUrl(frame.m, frame.folder)}
      title={`VS Code ${frame.folder}`}
      allow="clipboard-read; clipboard-write"
      onLoad={() => ref.current && frameLoaded(k, ref.current)}
    />
  );
}

/** The body of a VS Code pane on screen: the layer places the pane's
 * window over it, or it says why there is none. */
export const CodeSlot = memo(function CodeSlot({ m, pane, view }: { m: string; pane: string; view: L.CodeView }) {
  const ref = useRef<HTMLDivElement>(null);
  const off = useCodeOff(m);
  const k = frameKey(m, view.id);
  const folder = view.folder;
  useLayoutEffect(() => (off ? undefined : showSlot({ m, id: view.id, folder }, ref.current!)), [m, view.id, folder, off]);
  // The pane may have moved without changing its size.
  useLayoutEffect(() => {
    if (hostCaps().isolatedVscode) {
      if (ref.current) nudgeNativeViews(ref.current.ownerDocument);
    } else {
      place(k);
    }
  });
  useEffect(() => registerPane(m, pane, { focus: () => focusFrame(k) }), [m, pane, k]);
  return (
    <div className="code-slot" ref={ref} data-frame={k}>
      {off && <CodeOffNote m={m} off={off} />}
    </div>
  );
});

function CodeOffNote({ m, off }: { m: string; off: CodeOff }) {
  const label = useStore((s) => s.machines[m]?.label ?? m);
  const viewOnly = useStore((s) => s.viewOnly);
  // This kind of client's switch; a browser's asks to accept the risk.
  const browser = useSettings((s) => s.client) === 'browser';
  if (off === 'plugin')
    return (
      <div className="code-off">
        <span>{t(browser ? 'code.pluginOffBrowser' : 'code.pluginOff')}</span>
        {!viewOnly && (
          <button onClick={() => void setPluginSwitch('vscode', true)}>
            <Power /> {t(browser ? 'code.pluginTurnOnBrowser' : 'code.pluginTurnOn')}
          </button>
        )}
      </div>
    );
  if (off === 'stopped')
    return (
      <div className="code-off">
        <span>{t('code.stopped', { machine: label })}</span>
        <button onClick={() => setStopped(m, false)}>
          <Power /> {t('code.start')}
        </button>
      </div>
    );
  return (
    <div className="code-off">
      <span>{off === 'viewOnly' ? t('code.viewOnly') : t('code.machineDisabled', { machine: label })}</span>
    </div>
  );
}
