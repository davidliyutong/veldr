import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { commandWindow, inWindow, windowLocal, WindowContext } from '../window';
import { exitDuration, PresenceContext } from './presence';
import { UiProvider } from './UiProvider';

const pending = windowLocal(() => ({ cancel: undefined as (() => void) | undefined }));

/** Mounts a list in a root of its own until it settles, and while its exit
 * plays after; a list opened while another is open cancels that one. */
export function mountPicker<R>(render: (settle: (r: R) => void) => ReactNode, cancelled: R, signal?: AbortSignal): Promise<R> {
  if (signal?.aborted) return Promise.resolve(cancelled);
  const owner = commandWindow();
  const slot = pending(owner);
  slot.cancel?.();
  return new Promise<R>((resolve) => {
    const host = owner.document.createElement('div');
    owner.document.body.append(host);
    const root = createRoot(host);
    let done = false;
    const view = (state: 'open' | 'closed') => (
      <WindowContext.Provider value={owner}>
        <UiProvider>
          <PresenceContext.Provider value={state}>{render(settle)}</PresenceContext.Provider>
        </UiProvider>
      </WindowContext.Provider>
    );
    const end = () => {
      root.unmount();
      host.remove();
    };
    const settle = (r: R) => {
      if (done) return;
      done = true;
      signal?.removeEventListener('abort', cancel);
      owner.removeEventListener('pagehide', cancel);
      if (slot.cancel === cancel) slot.cancel = undefined;
      resolve(r);
      const ms = owner.closed ? 0 : inWindow(owner, exitDuration);
      if (!ms) return void queueMicrotask(end);
      root.render(view('closed'));
      setTimeout(end, ms);
    };
    const cancel = () => settle(cancelled);
    signal?.addEventListener('abort', cancel, { once: true });
    slot.cancel = cancel;
    owner.addEventListener('pagehide', cancel);
    root.render(view('open'));
  });
}
