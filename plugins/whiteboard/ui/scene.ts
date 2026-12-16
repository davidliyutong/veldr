// Pure Excalidraw scene serialization, dirty fingerprinting, and payload size
// accounting (16 MiB cap matching plugins/whiteboard/hub/types.ts).

import { utf8Length } from '@workspace/client-core/bytes';

/** Hard per-save payload limit (16 MiB). */
export { WHITEBOARD_MAX_PAYLOAD_BYTES } from '../shared/contract.ts';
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

type PersistentKey = (typeof PERSISTENT_APP_STATE_KEYS)[number];

/** What Excalidraw's appState holds of the persistent keys when a scene does
 * not say (getDefaultAppState of @excalidraw/excalidraw 0.18). A value equal
 * to its default is left out of what is saved and compared, so a scene that
 * never changed one (a board the hub just made, stored without appState) is
 * the scene the editor reports, and opening it is no edit. */
const APP_STATE_DEFAULTS: Readonly<Record<PersistentKey, unknown>> = {
  viewBackgroundColor: '#ffffff',
  gridSize: 20,
  gridStep: 5,
  gridModeEnabled: false,
  objectsSnapModeEnabled: false,
};

/** A stored scene's persistent appState with the defaults it leaves out, for
 * an editor that already shows a scene (updateScene keeps what it is not given). */
export function persistentAppState(data: WhiteboardData): Record<string, unknown> {
  return { ...APP_STATE_DEFAULTS, ...data.appState };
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
      if (appState[key] !== undefined && appState[key] !== APP_STATE_DEFAULTS[key]) keptAppState[key] = appState[key];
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
  return { data, fingerprint, bytes: utf8Length(fingerprint) };
}

/** Tells, without serializing, whether what serializeScene keeps of
 * Excalidraw's onChange arguments may have changed. The editor calls onChange
 * on each of its updates (a pointer move, a hover, a selection), and
 * serializing a scene costs its whole size, images included. Excalidraw
 * changes an element in place bumping its version and versionNonce, or
 * replaces it, and replaces its files object when files are added: the scene
 * is the same while the elements are the same objects at the same versions,
 * the files the same object and the persistent appState values the same. */
export interface SceneWatcher {
  /** Whether the scene may have changed since the last call; true on the first. */
  changed(elements: readonly unknown[], appState?: Record<string, unknown> | null, files?: Record<string, unknown> | null): boolean;
  /** Forgets the last scene (another one was loaded): the next call says changed. */
  reset(): void;
}

/** What of an element Excalidraw changes whenever it changes the element in place. */
const STAMP_KEYS = ['version', 'versionNonce', 'isDeleted'] as const;

export function sceneWatcher(): SceneWatcher {
  let seen = false;
  let elements: readonly unknown[] = [];
  /** The STAMP_KEYS of each element, in turn. */
  let stamps: unknown[] = [];
  let appState: unknown[] = [];
  let files: unknown;
  const field = (el: unknown, key: string): unknown => (el && typeof el === 'object' ? (el as Record<string, unknown>)[key] : undefined);
  return {
    changed(nextElements, nextAppState, nextFiles) {
      const nextApp = PERSISTENT_APP_STATE_KEYS.map((key) => nextAppState?.[key]);
      const same =
        seen &&
        nextFiles === files &&
        nextApp.every((value, i) => value === appState[i]) &&
        nextElements.length === elements.length &&
        nextElements.every(
          (el, i) => el === elements[i] && STAMP_KEYS.every((key, j) => field(el, key) === stamps[STAMP_KEYS.length * i + j]),
        );
      if (same) return false;
      seen = true;
      elements = [...nextElements];
      stamps = elements.flatMap((el) => STAMP_KEYS.map((key) => field(el, key)));
      appState = nextApp;
      files = nextFiles;
      return true;
    },
    reset() {
      seen = false;
      elements = [];
      stamps = [];
      files = undefined;
    },
  };
}

/** Normalizes a stored WhiteboardData payload into a deterministic fingerprint. */
export function fingerprintStoredScene(data: WhiteboardData | undefined): string {
  if (!data) return JSON.stringify(EMPTY_WHITEBOARD_DATA);
  return serializeScene(data.elements ?? [], data.appState ?? {}, data.files ?? {}).fingerprint;
}

/** The exact JSON request body bytes of a scene save (PUT
 * /api/p/whiteboard/boards/:boardId, which carries no title: a rename has a
 * route of its own). */
export function savePayload(version: number, fingerprint: string) {
  // The fingerprint is the JSON serialization of the submitted scene.
  return '{"version":' + JSON.stringify(version) + ',"data":' + fingerprint + '}';
}

export function savePayloadBytes(version: number, fingerprint: string): number {
  return utf8Length(savePayload(version, fingerprint));
}
