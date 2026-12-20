import { mainWindow } from '@workspace/ui/window';
// Configures Excalidraw to load all bundled fonts and static assets from our
// own local origin (/assets/excalidraw/) instead of any external CDN.
// Must be imported before @excalidraw/excalidraw so window.EXCALIDRAW_ASSET_PATH
// is set prior to font face initialization.

import { EXCALIDRAW_ASSET_PATH } from '@host/libraries';
export { EXCALIDRAW_ASSET_PATH };

declare global {
  interface Window {
    EXCALIDRAW_ASSET_PATH?: string | string[];
  }
}

export function ensureExcalidrawAssetPath(): string {
  const window = mainWindow();
  if (typeof window !== 'undefined' && !window.EXCALIDRAW_ASSET_PATH) {
    window.EXCALIDRAW_ASSET_PATH = EXCALIDRAW_ASSET_PATH;
  }
  return typeof window !== 'undefined' && typeof window.EXCALIDRAW_ASSET_PATH === 'string'
    ? window.EXCALIDRAW_ASSET_PATH
    : EXCALIDRAW_ASSET_PATH;
}

ensureExcalidrawAssetPath();
