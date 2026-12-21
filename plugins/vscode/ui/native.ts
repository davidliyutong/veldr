import { useWindow } from '@workspace/ui/window';
import { useEffect, useMemo, useRef, useState } from 'react';
import { host } from '@host/desktop';
import { useNativeViewSlot } from '@host/nativeViews';
import { markNativeLoaded, setFrameCrashed, slotElement, useFrames, type Frame } from './frames';

/** Mounts and places a single isolated-origin VS Code `WebContentsView` for
 * `frame` without rendering any DOM element. */
export function NativeCodeFrame({ k, frame }: { k: string; frame: Frame }) {
  const shown = useFrames((s) => s.shown[k]);
  const port = host(useWindow()).vscode;
  const { m, folder, load } = frame;
  const request = useMemo(() => ({ viewId: k, machineId: m, folder, load }), [k, m, folder, load]);
  const [opened, setOpened] = useState<typeof request>();
  const lastLoad = useRef(load);
  useEffect(() => {
    let current = true;
    if (lastLoad.current !== request.load) port.destroy(request.viewId);
    lastLoad.current = request.load;
    const { viewId, machineId, folder } = request;
    void port
      .open({ viewId, machineId, ...(folder ? { folder } : {}) })
      .catch(() => false)
      .then((ok) => {
        if (!current) return;
        if (!ok) {
          setFrameCrashed(viewId, { reason: 'open_failed' });
          return;
        }
        markNativeLoaded(viewId);
        setOpened(request);
      });
    return () => {
      current = false;
    };
  }, [port, request]);

  useNativeViewSlot({
    namespace: 'vscode',
    frame: k,
    viewId: k,
    port,
    shown,
    ready: opened === request && (!shown || shown.folder === folder),
    slotElement,
  });
  return null;
}
