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
