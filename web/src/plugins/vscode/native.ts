// Isolated-origin VS Code native WebContentsView mount & placement
// (desktop mode: `hostCaps().isolatedVscode`, PLAN.md §5.5).
//
// Each VS Code pane runs in its own Electron `WebContentsView` with a
// per-(hub, machine) origin and partition. Geometry follows its slot via
// `NativeViewCoordinator` (rAF-coalesced, `[data-float]` occlusion), and
// keyboard focus is tracked solely from `host().vscode.onFocus` without
// touching iframe DOM.

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { host } from '../../host';
import { nativeViewsFor } from '../../lib/nativeViews';
import { markNativeLoaded, slotElement, useFrames, type Frame } from './frames';

/** Mounts and places a single isolated-origin VS Code `WebContentsView` for
 * `frame` without rendering any DOM element. */
export function NativeCodeFrame({ k, frame }: { k: string; frame: Frame }) {
  const shown = useFrames((s) => s.shown[k]);
  const [ready, setReady] = useState(false);
  const openedRef = useRef<{ load: number; folder: string } | undefined>(undefined);

  // Open (or adopt via reparent across main <-> detached windows) the native view.
  useEffect(() => {
    let dead = false;
    const v = host().vscode;
    const isReload = openedRef.current !== undefined && openedRef.current.load !== frame.load;
    const openFresh = async () => {
      setReady(false);
      if (isReload) {
        v.destroy(k);
      }
      const ok = await v.open({
        viewId: k,
        machineId: frame.m,
        ...(frame.folder ? { folder: frame.folder } : {}),
      });
      if (dead) return;
      if (ok) {
        openedRef.current = { load: frame.load, folder: frame.folder };
        markNativeLoaded(k);
        setReady(true);
      } else {
        setReady(false);
      }
    };

    if (!openedRef.current) {
      // Try adopting an already-live view across main <-> detached windows first
      // so docking/detaching never reloads the VS Code workbench.
      void v.reparent({ viewId: k, target: { window: 'self' } }).then((adopted) => {
        if (dead) return;
        if (adopted) {
          openedRef.current = { load: frame.load, folder: frame.folder };
          markNativeLoaded(k);
          setReady(true);
          return;
        }
        void openFresh();
      });
    } else if (isReload || openedRef.current.folder !== frame.folder) {
      void openFresh();
    }

    return () => {
      dead = true;
    };
  }, [k, frame.m, frame.folder, frame.load]);

  // Bind the mounted slot DOM element to the document's NativeViewCoordinator
  // for pre-paint microtask-coalesced `vscode.place(viewId, rect | null)` & `[data-float]` occlusion.
  const hadHandleRef = useRef(false);
  useLayoutEffect(() => {
    const el = shown ? slotElement(k) : undefined;
    if (!el || !ready) {
      // When a previously registered coordinator handle just disposed, the
      // coordinator already coalesced its hide after any incoming tab's show;
      // avoid firing a duplicate synchronous hide ahead of the incoming view.
      if (!hadHandleRef.current && ready) {
        host().vscode.place(k, null);
      }
      hadHandleRef.current = false;
      return;
    }
    const coord = nativeViewsFor(el.ownerDocument);
    const handle = coord.register(`vscode:${k}`, el, {
      ready: true,
      visible: true,
      place: (rect) => host().vscode.place(k, rect),
    });
    hadHandleRef.current = true;
    return () => handle.dispose();
  }, [k, shown, ready]);

  return null;
}
