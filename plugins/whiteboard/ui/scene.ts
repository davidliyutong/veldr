// What a window keeps of a board's scene and how it tells its own edits from
// what it was given (docs/features/51-whiteboard.md).
import { SCENE_APP_STATE_KEYS } from '../shared/contract.ts';

export interface WhiteboardData {
  elements: unknown[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
  [key: string]: unknown;
}

/** An Excalidraw element as the window handles it: an id and a version
 * Excalidraw bumps on every change. */
export type BoardElement = Record<string, unknown> & { id: string; version?: number; isDeleted?: boolean; fileId?: string | null };

type SceneKey = (typeof SCENE_APP_STATE_KEYS)[number];

/** What Excalidraw's appState holds of the scene settings when a scene does
 * not say (getDefaultAppState of @excalidraw/excalidraw 0.18). A value
 * equal to its default is left out, so a board the hub just made, stored
 * without appState, is the scene the editor reports. */
const APP_STATE_DEFAULTS: Readonly<Record<SceneKey, unknown>> = {
  viewBackgroundColor: '#ffffff',
  gridSize: 20,
  gridStep: 5,
  gridModeEnabled: false,
  objectsSnapModeEnabled: false,
};

/** A scene's settings with the defaults it leaves out, for an editor that
 * already shows a scene (updateScene keeps what it is not given). */
export function persistentAppState(appState: Record<string, unknown> | undefined): Record<string, unknown> {
  return { ...APP_STATE_DEFAULTS, ...appState };
}

/** The scene settings of Excalidraw's appState, without the defaults. */
export function sceneSettings(appState: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!appState) return out;
  for (const key of SCENE_APP_STATE_KEYS) {
    if (appState[key] !== undefined && appState[key] !== APP_STATE_DEFAULTS[key]) out[key] = appState[key];
  }
  return out;
}

export function sameSettings(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return SCENE_APP_STATE_KEYS.every((key) => a[key] === b[key]);
}

export function isBoardElement(v: unknown): v is BoardElement {
  return !!v && typeof v === 'object' && typeof (v as BoardElement).id === 'string';
}

/** Whether Excalidraw is in the middle of something the user is doing: a
 * pointer held down, a shape or line being made, text being typed. */
export function interacting(appState: Record<string, unknown>): boolean {
  return (
    appState.cursorButton === 'down' ||
    !!appState.newElement ||
    !!appState.multiElement ||
    !!appState.editingTextElement ||
    !!appState.resizingElement ||
    appState.selectedElementsAreBeingDragged === true
  );
}

/** Whether the pointer is held down on the canvas: releasing the lock waits
 * for this, not for an unfinished click-by-click multi-point line. */
export function pointerDown(appState: Record<string, unknown>): boolean {
  return appState.cursorButton === 'down';
}

/** A deep copy of a scene's JSON: a canvas may change its elements in place. */
export const cloneJson = <T>(value: T): T => {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
};
