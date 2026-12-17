// Pure host contract double for TransfersService: allows host and non-transfers
// plugin tests to verify how they invoke TransfersService without importing
// concrete modules from plugins/transfers.

import { beforeEach } from 'vitest';
import { fingerprintUploadBody, newUploadId, uploadFile, uploadName } from '../lib/files';
import { TransfersService, type PlacedUpload, type TransfersApi, type UploadSource } from '../plugin-host/platform/contracts';
import { serviceRegistry } from '../plugin-host/platform/services';

export interface RecordedPlacedUpload {
  m: string;
  name: string;
  dir: string;
  path?: string;
  sizes: number[];
}

export interface FakeTransfersHandle {
  downloadable: (m: string) => boolean;
  downloads: Array<{ m: string; paths: string[] }>;
  downloadPaths: Array<{ m: string; path: string }>;
  placed: RecordedPlacedUpload[];
  errors: unknown[];
  panelShown: number;
  reset(): void;
}

const defaultDownloadable = () => true;

/** Provides a contract-faithful TransfersService test double in beforeEach. */
export function withTransfers(): FakeTransfersHandle {
  const handle: FakeTransfersHandle = {
    downloadable: defaultDownloadable,
    downloads: [],
    downloadPaths: [],
    placed: [],
    errors: [],
    panelShown: 0,
    reset() {
      handle.downloadable = defaultDownloadable;
      handle.downloads.length = 0;
      handle.downloadPaths.length = 0;
      handle.placed.length = 0;
      handle.errors.length = 0;
      handle.panelShown = 0;
    },
  };

  beforeEach(() => {
    handle.reset();
    const lifetime = new AbortController();
    const api: TransfersApi = {
      canDownload(m: string) {
        return handle.downloadable(m);
      },
      startDownload(m: string, paths: string[]) {
        if (!paths.length) return undefined;
        handle.downloads.push({ m, paths: [...paths] });
        return `dl-${handle.downloads.length}`;
      },
      async downloadPath(m: string, path: string) {
        handle.downloadPaths.push({ m, path });
      },
      async uploadFiles(m: string, files: readonly UploadSource[], dir?: string) {
        const out: Array<string | undefined> = [];
        for (const f of files) {
          try {
            const stat = await uploadFile(m, uploadName(f), f, dir, {
              signal: lifetime.signal,
              uploadId: newUploadId(),
              sourceFingerprint: await fingerprintUploadBody(f),
            });
            out.push(stat.path);
          } catch (err) {
            handle.errors.push(err);
            out.push(undefined);
          }
        }
        return out;
      },
      async uploadPasted(m: string, files: File[]) {
        const [first] = await api.uploadFiles(m, files);
        return first;
      },
      async uploadPlaced(m: string, items: PlacedUpload[]) {
        const out: Array<string | undefined> = [];
        for (const item of items) {
          handle.placed.push({
            m,
            name: item.name,
            dir: item.dir,
            path: item.path,
            sizes: item.files.map((f) => f.size),
          });
          let last: string | undefined;
          let failed = false;
          for (let k = 0; k < item.files.length; k++) {
            try {
              const f = item.files[k] as UploadSource;
              last = await item.send(k, {
                signal: lifetime.signal,
                uploadId: newUploadId(),
                sourceFingerprint: await fingerprintUploadBody(f),
              });
            } catch (err) {
              handle.errors.push(err);
              failed = true;
            }
          }
          out.push(failed ? undefined : (item.path ?? last));
        }
        return out;
      },
      showTransferPanel() {
        handle.panelShown++;
      },
    };
    serviceRegistry.provide(TransfersService, api);
    return () => lifetime.abort();
  });

  return handle;
}
