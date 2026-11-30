// Pure Excalidraw scene serialization, dirty fingerprinting, and payload size
// accounting (16 MiB cap matching backend/features/whiteboard/types.ts).

/** Hard per-save payload limit (16 MiB). */
export const WHITEBOARD_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;
/** Default autosave debounce window in milliseconds. */
export const AUTOSAVE_DEBOUNCE_MS = 1_000;

export interface WhiteboardData {
  elements: unknown[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
  [key: string]: unknown;
}

export const EMPTY_WHITEBOARD_DATA: WhiteboardData = {
  elements: [],
  appState: {},
  files: {},
};

/** Persistent scene-level appState keys saved to SQLite. Transient UI state
 * (selection, hover, collaborators Map, theme, viewport dimensions, open menus)
 * is intentionally excluded so theme toggles or panning never trigger writes. */
const PERSISTENT_APP_STATE_KEYS = ['viewBackgroundColor', 'gridSize', 'gridStep', 'gridModeEnabled', 'objectsSnapModeEnabled'] as const;

const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : undefined;

export function utf8ByteLength(text: string): number {
  if (encoder) return encoder.encode(text).byteLength;
  return text.length;
}

/** Extracts persistent scene fields from Excalidraw's live onChange arguments. */
export function serializeScene(
  elements: readonly unknown[],
  appState?: Record<string, unknown> | null,
  files?: Record<string, unknown> | null,
): { data: WhiteboardData; fingerprint: string; bytes: number } {
  // Keep non-deleted elements so removing shapes or images reclaims payload space.
  const keptElements: unknown[] = [];
  const referencedFileIds = new Set<string>();
  for (const el of elements) {
    if (!el || typeof el !== 'object') continue;
    const rec = el as Record<string, unknown>;
    if (rec.isDeleted === true) continue;
    keptElements.push(el);
    if (typeof rec.fileId === 'string' && rec.fileId) {
      referencedFileIds.add(rec.fileId);
    }
  }

  const keptAppState: Record<string, unknown> = {};
  if (appState && typeof appState === 'object') {
    for (const key of PERSISTENT_APP_STATE_KEYS) {
      if (appState[key] !== undefined) keptAppState[key] = appState[key];
    }
  }

  const keptFiles: Record<string, unknown> = {};
  if (files && typeof files === 'object') {
    for (const [id, file] of Object.entries(files)) {
      if (referencedFileIds.has(id) && file && typeof file === 'object') {
        keptFiles[id] = file;
      }
    }
  }

  const data: WhiteboardData = {
    elements: keptElements,
    appState: keptAppState,
    files: keptFiles,
  };
  const fingerprint = JSON.stringify(data);
  return { data, fingerprint, bytes: utf8ByteLength(fingerprint) };
}

/** Normalizes a stored WhiteboardData payload into a deterministic fingerprint. */
export function fingerprintStoredScene(data: WhiteboardData | undefined): string {
  if (!data) return JSON.stringify(EMPTY_WHITEBOARD_DATA);
  return serializeScene(data.elements ?? [], data.appState ?? {}, data.files ?? {}).fingerprint;
}

/** Estimates exact JSON request body bytes for PUT /api/p/whiteboard/boards/:boardId. */
export function savePayloadBytes(version: number, title: string, data: WhiteboardData): number {
  return utf8ByteLength(JSON.stringify({ version, title, data }));
}
