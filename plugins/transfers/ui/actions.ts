import type { TransfersApi } from '@host/contracts';
import { uploadFiles, uploadPasted, uploadPlaced, useTransfers } from './uploads';
import { canDownload, downloadPath, startDownload } from './download';

export function transferActions(signal: AbortSignal): TransfersApi {
  return {
    uploadFiles,
    uploadPasted,
    uploadPlaced,
    canDownload,
    downloadPath: (m, path) => downloadPath(m, path, signal),
    startDownload,
    showTransferPanel() {
      useTransfers.getState().setPanel(true);
    },
  };
}
