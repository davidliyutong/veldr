import { describe, expect, it } from 'vitest';
import {
  adoptDirectory,
  closePane,
  closeTab,
  closeWorkspace,
  codeViews,
  createWorkspace,
  editWorkspace,
  focusedLeaf,
  dropOnPane,
  dropTabOnPane,
  emptyLayout,
  focusDirection,
  focusedPane,
  focusedTerminal,
  focusPane,
  layoutTerminals,
  locate,
  moveTab,
  pinTab,
  moveTabs,
  moveTabsToWorkspace,
  moveWorkspaces,
  movePane,
  moveToNewTab,
  moveWorkspace,
  newId,
  openPane,
  openTerminal,
  parseLayout,
  readLayoutDocument,
  pruneLayout,
  renameTab,
  renameWorkspace,
  sameLayout,
  selectedWorkspace,
  selectTab,
  selectWorkspace,
  setPreviewPath,
  setViewFields,
  setTerminalFields,
  soleLeaf,
  workspaceTitle,
  setRatio,
  selectedTab,
  isSplit,
  sharedLayout,
  splitFocused,
  splitPane,
  swapPanes,
  tabPanes,
  type Node,
  type Axis,
  type Layout,
  type Leaf,
  type Direction,
  type DropZone,
} from '../core/layout';

/** A vector of spec/vectors/layout. */
interface LayoutVector {
  description: string;
  input: unknown;
  ops: Array<Record<string, unknown>>;
  changed: boolean;
  localOnly?: boolean;
  expected: unknown;
  /** The workspaces' names as shown (workspaceTitle), with home as the
   * machine's home directory. */
  titles?: { home: string; names: string[] };
}

const vectors = import.meta.glob<LayoutVector>('../../../spec/vectors/layout/*.json', { eager: true, import: 'default' });

function applyOp(layout: Layout, op: Record<string, unknown>): Layout {
  const s = (key: string) => op[key] as string;
  const n = (key: string) => op[key] as number;
  switch (op.op) {
    case 'createWorkspace':
      return createWorkspace(layout, s('id'), s('name'), s('cwd'));
    case 'renameWorkspace':
      return renameWorkspace(layout, s('workspace'), s('name'));
    case 'closeWorkspace':
      return closeWorkspace(layout, s('workspace'));
    case 'moveWorkspace':
      return moveWorkspace(layout, s('workspace'), n('to'));
    case 'selectWorkspace':
      return selectWorkspace(layout, s('workspace'));
    case 'openTerminal':
      return openTerminal(layout, s('terminal'), op.workspace as string | undefined);
    case 'renameTab':
      return renameTab(layout, s('workspace'), n('tab'), s('name'));
    case 'closeTab':
      return closeTab(layout, s('workspace'), n('tab'));
    case 'moveTab':
      return moveTab(layout, s('workspace'), n('from'), n('to'));
    case 'pinTab':
      return pinTab(layout, s('workspace'), n('tab'), op.pinned as boolean);
    case 'moveTabs':
      return moveTabs(layout, s('workspace'), op.tabs as number[], n('slot'));
    case 'moveTabsToWorkspace':
      return moveTabsToWorkspace(layout, s('workspace'), op.tabs as number[], s('target'));
    case 'moveWorkspaces':
      return moveWorkspaces(layout, op.workspaces as string[], n('slot'));
    case 'selectTab':
      return selectTab(layout, s('workspace'), n('tab'));
    case 'splitFocused':
      return splitFocused(layout, op.axis as Axis, s('terminal'));
    case 'closeTerminal':
      return closePane(layout, s('terminal'));
    case 'closePane':
      return closePane(layout, s('pane'));
    case 'openPane':
      return openPane(layout, op.leaf as Leaf, op.workspace as string | undefined);
    case 'splitPane':
      return splitPane(layout, s('target'), op.axis as Axis, op.leaf as Leaf, op.before === true);
    case 'setPreviewPath':
      return setPreviewPath(layout, s('pane'), s('path'));
    case 'setViewFields':
      return setViewFields(layout, s('pane'), op.fields as Record<string, unknown>);
    case 'setTerminalFields':
      return setTerminalFields(layout, s('terminal'), op.fields as Record<string, unknown>);
    case 'prune':
      return pruneLayout(layout, new Set(op.live as string[]));
    case 'setRatio': {
      let node = selectedTab(layout)?.root;
      for (const second of op.path as boolean[]) node = node && isSplit(node) ? node.children[second ? 1 : 0] : undefined;
      return setRatio(layout, node && isSplit(node) ? node.id : 'missing', n('ratio'));
    }
    case 'focus':
      return focusPane(layout, s('terminal') ?? s('pane'));
    case 'swap':
      return swapPanes(layout, s('a'), s('b'));
    case 'moveTerminal':
    case 'movePane':
      return movePane(layout, s('terminal') ?? s('pane'), s('target'), op.axis as Axis, op.before === true);
    case 'moveToNewTab':
      return moveToNewTab(layout, s('terminal') ?? s('pane'), s('workspace'));
    case 'focusDirection':
      return focusDirection(layout, op.dir as Direction);
    case 'dropOnPane':
      return dropOnPane(layout, s('terminal') ?? s('pane'), s('target'), op.zone as DropZone);
    case 'dropTabOnPane':
      return dropTabOnPane(layout, s('workspace'), n('tab'), s('target'), op.zone as DropZone);
  }
  throw new Error(`unknown op ${String(op.op)}`);
}

// Operation vectors describe the view independently of generated identities.
function viewWithIds(value: unknown) {
  const view = structuredClone(value) as Layout;
  const visit = (node: Node) => {
    if (!isSplit(node)) return;
    node.id ??= expect.any(String);
    node.children.forEach(visit);
  };
  for (const workspace of view.workspaces)
    for (const tab of workspace.tabs) {
      tab.id ??= expect.any(String);
      visit(tab.root);
    }
  return view;
}

describe('layout', () => {
  it('has vectors', () => {
    expect(Object.keys(vectors).length).toBeGreaterThan(5);
  });

  for (const [path, vector] of Object.entries(vectors)) {
    it(path.split('/').pop()!, () => {
      const input = parseLayout(vector.input);
      const before = JSON.stringify(input);
      const result = vector.ops.reduce(applyOp, input);
      expect(JSON.stringify(input)).toBe(before); // arguments never change
      expect(result).toEqual(viewWithIds(vector.expected));
      if (vector.localOnly) expect(sharedLayout(result)).toEqual(vector.input);
      expect(sameLayout(input, result)).toBe(!vector.changed);
      // The view and its independently serialized structure both round-trip.
      expect(sharedLayout(parseLayout(sharedLayout(result)))).toEqual(sharedLayout(result));
      expect(sameLayout(parseLayout(JSON.parse(JSON.stringify(result))), result)).toBe(true);
      if (vector.titles) expect(result.workspaces.map((w) => workspaceTitle(w, vector.titles!.home))).toEqual(vector.titles.names);
    });
  }

  it('distinguishes absent and legacy layouts from incomplete projections', () => {
    const tabs = [{ root: { terminal: 't1' } }];
    const workspace = { id: 'w', tabs };
    for (const value of [null, undefined, { tabs }, { version: 1, tabs }, { workspaces: [workspace] }, emptyLayout]) {
      expect(readLayoutDocument(value).kind).toBe('complete');
    }
    for (const value of [
      'broken',
      {},
      { version: 4, workspaces: [] },
      { version: 2, tabs },
      { tabs: [null] },
      { workspaces: [{ id: 'w' }] },
      { workspaces: [workspace, workspace] },
      { workspaces: [null, workspace] },
    ])
      expect(readLayoutDocument(value).kind).toBe('partial');
    const root = { split: 'future', children: [{ terminal: 'hidden' }] };
    const doc = readLayoutDocument({ version: 2, workspaces: [{ id: 'w', tabs: [{ root }] }] });
    expect(doc.kind).toBe('partial');
    expect(doc.layout.workspaces[0].tabs[0].root).toEqual(root);
  });

  it('compares layouts as documents and makes workspace ids', () => {
    const a = parseLayout({ selected: 0, version: 2, workspaces: [] });
    expect(sameLayout(a, { workspaces: [], selected: 0 })).toBe(true);
    expect(sameLayout(a, { ...a, extra: 1 })).toBe(false);
    expect(sameLayout(emptyLayout, parseLayout('nonsense'))).toBe(true);
    const id = newId();
    expect(id).toMatch(/^[a-z0-9]{8}$/);
    expect(newId()).not.toBe(id);
    let layout = openTerminal(createWorkspace(emptyLayout, id, 'x', '/w'), 't1');
    layout = splitFocused(layout, 'vertical', 't2');
    expect(layoutTerminals(layout)).toEqual(['t1', 't2']);
    expect(focusedTerminal(layout)).toBe('t2');
    expect(selectedWorkspace(layout)?.cwd).toBe('/w');
    expect(locate(layout, 't2')).toEqual({ workspace: 0, tab: 0 });
    expect(locate(layout, 't3')).toBeNull();
  });

  it('names panes of every kind and lists the VS Code views of a workspace', () => {
    let layout = openTerminal(createWorkspace(emptyLayout, 'w', '', '/w'), 't1');
    layout = splitPane(layout, 't1', 'horizontal', { code: { id: 'c1', folder: '/w' } });
    layout = openPane(layout, { code: { id: 'c2', folder: '/w/docs' } });
    expect(focusedPane(layout)).toBe('code:c2');
    expect(focusedTerminal(layout)).toBeUndefined();
    expect(layoutTerminals(layout)).toEqual(['t1']);
    expect(tabPanes(layout.workspaces[0].tabs[0])).toEqual(['t1', 'code:c1']);
    expect(codeViews(layout.workspaces[0]).map((v) => [v.key, v.view.folder, v.tab])).toEqual([
      ['code:c1', '/w', 0],
      ['code:c2', '/w/docs', 1],
    ]);
  });

  it('names a workspace by manual name, then fixed path basename, then dynamic pane directory', () => {
    // A workspace without a directory takes its first pane's, once.
    let layout = openTerminal(createWorkspace(emptyLayout, 'w', ''), 't1');
    layout = adoptDirectory(layout, 't1', '/home/u/app');
    expect(layout.workspaces[0].cwd).toBe('/home/u/app');
    layout = splitFocused(layout, 'vertical', 't2');
    expect(adoptDirectory(layout, 't2', '/home/u/lib')).toBe(layout);
    // The home directory, where a terminal without one starts, is not taken.
    const bare = openTerminal(createWorkspace(emptyLayout, 'w', ''), 't1');
    expect(adoptDirectory(bare, 't1', '/home/u/', '/home/u')).toBe(bare);
    expect(adoptDirectory(bare, 't1', '/home/u', '/home/u').workspaces[0].cwd).toBe('');
    expect(adoptDirectory(bare, 't1', '/home/u/app', '/home/u').workspaces[0].cwd).toBe('/home/u/app');
    const ws = () => layout.workspaces[0];
    expect(soleLeaf(ws())).toBeNull();
    expect(workspaceTitle(ws(), '/home/u')).toBe('app');
    // Fixed path takes priority over dynamic pane cwd even when one pane is left and it cds elsewhere.
    layout = closePane(layout, 't1');
    expect(soleLeaf(ws())).toEqual({ terminal: 't2' });
    expect(workspaceTitle(ws(), '/home/u', '/home/u/lib')).toBe('app');
    expect(workspaceTitle(ws(), '/home/u', '/home/u')).toBe('app');
    expect(workspaceTitle({ name: '', cwd: '/home/u/projects/veldr/' }, '/home/u', '/tmp/other')).toBe('veldr');
    expect(workspaceTitle({ name: 'Workspace', cwd: '/home/u/projects/veldr' }, '/home/u', '/tmp/other')).toBe('veldr');
    // Without a fixed path, the workspace follows the dynamic pane directory.
    expect(workspaceTitle({ name: '', cwd: '' }, '/home/u', '/home/u/lib')).toBe('lib');
    expect(workspaceTitle({ name: '', cwd: '' }, '/home/u', '/home/u')).toBe('~');
    // Explicit manual name wins over both fixed path and dynamic directory.
    expect(workspaceTitle({ ...ws(), name: 'mine' }, '/home/u', '/home/u/lib')).toBe('mine');
  });

  it('edits a workspace; one without a directory keeps none', () => {
    let layout = openTerminal(createWorkspace(emptyLayout, 'w', '', '/home/u/app'), 't1');
    layout = splitFocused(layout, 'vertical', 't2');
    layout = editWorkspace(layout, 'w', 'mine', '/srv');
    expect(layout.workspaces[0]).toMatchObject({ name: 'mine', cwd: '/srv' });
    expect(editWorkspace(layout, 'w', 'mine', '/srv')).toBe(layout);
    layout = editWorkspace(layout, 'w', '', '');
    expect(layout.workspaces[0]).toMatchObject({ name: '', cwd: '' });
    // A new pane does not give an emptied directory back: new terminals
    // start in the focused pane's.
    layout = splitFocused(layout, 'horizontal', 't3');
    expect(adoptDirectory(layout, 't3', '/home/u/lib')).toBe(layout);
    expect(focusedLeaf(layout.workspaces[0])).toEqual({ terminal: 't3' });
  });
});
