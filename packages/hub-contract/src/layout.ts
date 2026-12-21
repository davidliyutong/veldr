// Version belongs to the document format. The core's doc.set revision is
// independent and still guards every structural change.
export const LAYOUT_DOCUMENT = 'layout';
export const LAYOUT_VERSION = 3;

export const MAX_LAYOUT_DEPTH = 64;

type Fields = Record<string, unknown>;
export type WorkspaceFields = Fields & {
  id: string;
  name: string;
  cwd: string;
  muted?: true;
};
export type TabFields = Fields & {
  id: string;
  name?: string;
  pinned?: true;
  muted?: true;
};
export type SplitFields = Fields & { id: string; split: 'horizontal' | 'vertical' };

export type SharedLayout = Fields & {
  version: typeof LAYOUT_VERSION;
  selected?: never;
  workspaces: SharedWorkspace[];
};
export type SharedWorkspace = WorkspaceFields & { selected?: never; tabs: SharedTab[] };
export type SharedTab = TabFields & { focused?: never; root: SharedNode };
export type SharedNode = (Fields & { split?: never }) | (SplitFields & { ratio?: never; children: [SharedNode, SharedNode] });

const record = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);

// Only the structural levels own these reserved names. A plugin's own
// 'selected', 'focused' or 'ratio' is opaque and must survive unchanged.
export function isSharedLayout(value: unknown): value is SharedLayout {
  if (!record(value) || value.version !== LAYOUT_VERSION || 'selected' in value || !Array.isArray(value.workspaces)) return false;
  const spaces = new Set<string>(),
    tabs = new Set<string>(),
    splits = new Set<string>();
  const unique = (ids: Set<string>, id: unknown) => {
    if (typeof id !== 'string' || !id || ids.has(id)) return false;
    ids.add(id);
    return true;
  };
  const node = (n: unknown, depth: number): boolean => {
    if (!record(n) || depth > MAX_LAYOUT_DEPTH) return false;
    if (n.split === undefined) return true;
    if (n.split !== 'horizontal' && n.split !== 'vertical') return false;
    return (
      unique(splits, n.id) &&
      !('ratio' in n) &&
      Array.isArray(n.children) &&
      n.children.length === 2 &&
      n.children.every((child) => node(child, depth + 1))
    );
  };
  return value.workspaces.every(
    (ws: unknown) =>
      record(ws) &&
      unique(spaces, ws.id) &&
      !('selected' in ws) &&
      typeof ws.name === 'string' &&
      typeof ws.cwd === 'string' &&
      (ws.muted === undefined || ws.muted === true) &&
      Array.isArray(ws.tabs) &&
      ws.tabs.every(
        (tab: unknown) =>
          record(tab) &&
          unique(tabs, tab.id) &&
          !('focused' in tab) &&
          (tab.name === undefined || typeof tab.name === 'string') &&
          (tab.muted === undefined || tab.muted === true) &&
          (tab.pinned === undefined || tab.pinned === true) &&
          node(tab.root, 0),
      ),
  );
}
