// The browser must see the click that starts a download. Look up the live
// startup service synchronously for each action, including old menu items.
import { TransfersService, type TransfersApi } from './contracts';
import { serviceRegistry } from './services';

export type { PlacedUpload } from './contracts';

const transfers = () => serviceRegistry.peek(TransfersService);

export const canDownload: TransfersApi['canDownload'] = (m) => transfers()?.canDownload(m) ?? false;
export const startDownload: TransfersApi['startDownload'] = (m, paths) => transfers()?.startDownload(m, paths);
export const downloadPath: TransfersApi['downloadPath'] = (m, path) => transfers()?.downloadPath(m, path) ?? Promise.resolve();
export const uploadFiles: TransfersApi['uploadFiles'] = (m, files, dir) =>
  transfers()?.uploadFiles(m, files, dir) ?? Promise.resolve(files.map(() => undefined));

// Directory preparation can span multiple prompts and writes. It must
// hand off to the same activation that was present when preparation began.
export function capturePlacement(writable: () => boolean) {
  const owner = serviceRegistry.binding(TransfersService);
  const active = () => (owner && writable() && serviceRegistry.binding(TransfersService) === owner ? owner.impl : undefined);
  return {
    current: () => !!active(),
    upload: (...args: Parameters<TransfersApi['uploadPlaced']>) => active()?.uploadPlaced(...args),
  };
}

export const uploadPasted: TransfersApi['uploadPasted'] = (m, files) => transfers()?.uploadPasted(m, files) ?? Promise.resolve(undefined);
export const showTransferPanel: TransfersApi['showTransferPanel'] = () => transfers()?.showTransferPanel();
