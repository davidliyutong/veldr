import { attachModule } from '@workspace/services/extension';
import { localModulePath } from '@workspace/hub-contract/plugins';
import { messagePort } from '../host/extensionPort';
import { localExtensions } from './extensionCatalog';

self.onmessage = ({ data, ports }: MessageEvent) => {
  const port = ports[0];
  if (!port) return;
  if (data && typeof data === 'object' && /^[a-z][a-z0-9]{0,63}$/.test(data.id) && /^[a-f0-9]{64}$/.test(data.digest)) {
    const url = localModulePath(data.id, data.digest, 'extension');
    return attachModule(messagePort(port), () => import(/* @vite-ignore */ url));
  }
  const connect = localExtensions.get(data);
  if (!connect) return port.close();
  connect(messagePort(port));
};
