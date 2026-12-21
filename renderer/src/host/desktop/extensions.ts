import { mainWindow } from '@workspace/client-core/window';
import type { BinaryPort } from '@workspace/services/rpc';
import { readDesktopShell } from './bridge';
import { messagePort } from '../extensionPort';

export async function pluginProcesses() {
  return (await readDesktopShell()?.pluginProcesses?.()) ?? null;
}

/** Only the opener can request the channel. Even in a remote workspace
 * this port goes to the local application, never to the selected hub. */
export function desktopExtension(id: string, signal: AbortSignal, digest?: string): Promise<BinaryPort> | undefined {
  const owner = mainWindow();
  const open = readDesktopShell()?.openExtension;
  if (!open) return;
  return new Promise((resolve, reject) => {
    let ticket: string;
    let lost: (() => void) | undefined;
    function clear() {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
      owner.removeEventListener('message', receive, true);
    }
    function end() {
      clear();
      lost?.();
      reject(Error('extension_unavailable'));
    }
    function receive(event: MessageEvent) {
      if (event.origin !== owner.location.origin || event.source !== owner || event.data?.extensionPort !== ticket) return;
      event.stopImmediatePropagation();
      const port = event.ports[0];
      if (!port) return end();
      clearTimeout(timer);
      const link = messagePort(port, clear);
      resolve({
        ...link,
        listen(read, closed) {
          lost = closed;
          link.listen(read, closed);
        },
      });
    }
    const timer = setTimeout(end, 10000);
    owner.addEventListener('message', receive, true);
    signal.addEventListener('abort', end, { once: true });
    try {
      ticket = open(id, digest);
    } catch {
      end();
    }
  });
}
