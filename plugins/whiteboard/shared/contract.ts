export const WHITEBOARD_MAX_PAYLOAD_BYTES = 16 * 1024 * 1024;

/** Maximum characters in a whiteboard title after trimming control characters. */
export const WHITEBOARD_MAX_TITLE_CHARS = 120;

export interface WorkspaceRef {
  machine: string;
  workspace: string;
}

export interface WhiteboardSummary {
  id: string;
  title: string;
  /** Only a scene save advances this version. */
  version: number;
  /** Orders all edits, including renames and workspace changes. */
  revision: number;
  /** Only a change to the workspace set invalidates a pending selection. */
  bindingsVersion: number;
  bytes: number;
  createdAt: number;
  updatedAt: number;
  workspaces: WorkspaceRef[];
}

export function sanitizeTitle(raw: string): string {
  return raw
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, WHITEBOARD_MAX_TITLE_CHARS);
}

// The live board protocol between the whiteboard's hub part and the windows
// that show a board (docs/features/51-whiteboard.md). A window's messages go
// over its /ws page; the hub's answers are the data of the whiteboard's
// 'plugin' event, sent to that page alone.

/** The scene settings a board keeps beside its elements and images. */
export const SCENE_APP_STATE_KEYS = ['viewBackgroundColor', 'gridSize', 'gridStep', 'gridModeEnabled', 'objectsSnapModeEnabled'] as const;

/** Who draws on a board, as the window told sees it. */
export type Drawer =
  | { readonly kind: 'nobody' }
  /** The window told. */
  | { readonly kind: 'you' }
  /** Another window of the same device: drawing there takes over. */
  | { readonly kind: 'here' }
  /** Another device: its paired id, none for the desktop app of the hub's
   * own computer. */
  | { readonly kind: 'elsewhere'; readonly device?: string };

/** A place in a board's live session: the session, and how many strokes it
 * has applied since it began. A new session (the board opened again, the
 * hub restarted) begins at 0. */
export interface LivePosition {
  readonly session: string;
  readonly seq: number;
}

/** What a window sends (WS_EVENTS in ../protocol.ts). */
export const LiveRequestType = {
  /** The window shows the board: the hub answers joined and sends it the
   * board's strokes. `window` tells the window's pages apart across
   * reconnects; it identifies nothing. */
  Open: 'whiteboard.open',
  /** The window no longer shows the board; it lets go of drawing. */
  Close: 'whiteboard.close',
  /** Draw: granted when nobody draws and the window has seen the latest
   * stroke (or nothing was drawn since the stored version it knows), and
   * handed over when a window of the same device draws. */
  Claim: 'whiteboard.claim',
  /** Draw here instead of another device: the hub asks it to let go. */
  Take: 'whiteboard.take',
  /** Elements changed since the last stroke, and the scene settings. */
  Stroke: 'whiteboard.stroke',
  /** The drawing window lets go, its strokes sent. */
  Release: 'whiteboard.release',
} as const;

export type LiveRequest =
  | { t: typeof LiveRequestType.Open; board: string; window: string }
  | { t: typeof LiveRequestType.Close; board: string }
  /** version: the latest stored version the window knows of. */
  | { t: typeof LiveRequestType.Claim; board: string; at: LivePosition; version: number }
  | { t: typeof LiveRequestType.Take; board: string }
  | { t: typeof LiveRequestType.Stroke; board: string; n: number; elements: unknown[]; appState?: Record<string, unknown> }
  | { t: typeof LiveRequestType.Release; board: string };

/** Why a stroke was not applied. */
export type StrokeRefusal = 'not_drawing' | 'payload_too_large';

/** What the hub tells one window of a board. */
export type LiveEvent =
  /** The board as of `at` is GET /boards/:id; the strokes after it follow.
   * `applied` and `stored` are the window's own strokes the session has
   * applied and stored (none: omitted). */
  | {
      t: 'joined';
      board: string;
      at: LivePosition;
      version: number;
      by: Drawer;
      applied?: number;
      stored?: number;
    }
  /** Another window's stroke, the `seq`th of the session. */
  | { t: 'stroke'; board: string; seq: number; elements: unknown[]; appState?: Record<string, unknown> }
  /** The window's strokes up to `n` are stored, as `version`. */
  | { t: 'saved'; board: string; n: number; version: number }
  /** Who draws now; the session has applied `seq` strokes. */
  | { t: 'drawing'; board: string; by: Drawer; seq: number }
  /** The answer to a claim: the window draws from `seq` on, its strokes up
   * to `applied` already on the board. */
  | { t: 'claim'; board: string; granted: true; seq: number; applied?: number }
  | { t: 'claim'; board: string; granted: false }
  | { t: 'refused'; board: string; n: number; code: StrokeRefusal }
  /** Another device takes over: send what is left and let go. */
  | { t: 'release'; board: string }
  /** The hub has no such board (it was deleted). */
  | { t: 'gone'; board: string }
  /** The board could not be read; the code says why. Opening it again retries. */
  | { t: 'unavailable'; board: string; code: string; transient?: boolean };

/** An image of a board, as Excalidraw keeps it (BinaryFileData). */
export interface BoardFile {
  id: string;
  mimeType: string;
  dataURL: string;
  created: number;
  [key: string]: unknown;
}
