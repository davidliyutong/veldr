// @vitest-environment jsdom
//
// The kernel's menus as the user sees them (labels, keys, icons, disabled,
// danger, hold, submenus, separators) in the states they change with: the
// pane focused or not, a pane maximized, a tab pinned or muted, a
// workspace muted, tabs and workspaces selected together, a machine not
// ready, view only, keys bound to every command. Taken before the menus
// were built from the command registry (commandItem), so building them
// from it changes nothing the user sees.

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isValidElement } from 'react';

vi.mock('../lib/conn', () => ({ conn: { setTheme: () => {}, retry: vi.fn(), stop: vi.fn() } }));

import { useStore } from '../state/store';
import type { MachineState } from '../lib/machine';
import { FakeHub, settle } from './fakeTerms';
import { isItem, type MenuEntry, type MenuItem } from '../contextMenu';
import {
  machineMenu,
  machinesMenu,
  newTabMenu,
  paneMenu,
  sidebarMenu,
  surfaceMenu,
  tabMenu,
  tabsMenu,
  workspaceMenu,
  workspacesMenu,
} from '../commands/menus';
import { useKeys } from '../commands/keybindings';
import { commandDisabledReason, commandEnabled } from '../commands/keymap';
import { t } from '../i18n';
import '../commands/commands';
import { vscodePlugin } from '../plugins/vscode';
import { vscodeOn } from './fakeSettings';
import { withPlugins } from './fixtures';
import { clearMulti } from '../state/multiSelect';
import { selectTabRange } from '../state/tabSelection';
import { wsKey } from '../state/multiSelect';
import * as L from '../workbench/layout';

withPlugins([vscodePlugin]);

const W1 = 'w1w1w1w1';
const W2 = 'w2w2w2w2';
const CODE = L.codeKey('c1');
const PREVIEW = L.previewKey('pv1');

const layout = () => ({
  version: 2,
  workspaces: [
    {
      id: W1,
      name: 'one',
      cwd: '/src',
      tabs: [
        { root: { terminal: 'p1' }, focused: 'p1', name: 'a' },
        { root: { terminal: 'p2' }, focused: 'p2', name: 'b' },
        {
          root: { split: 'horizontal', ratio: 0.5, children: [{ terminal: 'p3' }, { preview: { id: 'pv1', path: '/src/a.md' } }] },
          focused: 'p3',
          name: 'd',
        },
        { root: { code: { id: 'c1', folder: '/src' } }, focused: CODE },
      ],
      selected: 0,
    },
    { id: W2, name: 'two', cwd: '', tabs: [{ root: { terminal: 'p4' }, focused: 'p4' }], selected: 0 },
  ],
  selected: 0,
});

/** An icon as its component's name. */
function iconName(icon: unknown): string {
  if (!isValidElement(icon)) return '';
  const type = icon.type as string | { displayName?: string; name?: string };
  return typeof type === 'string' ? type : (type.displayName ?? type.name ?? '?');
}

/** A menu as one line per entry: label [key] <icon> and its flags; a
 * submenu nested under its item's line. */
function shape(entries: MenuEntry[]): unknown[] {
  return entries.map((e) => (isItem(e) ? line(e) : '-'));
}

function line(e: MenuItem): unknown {
  const parts = [e.label];
  if (e.hint) parts.push(`[${e.hint}]`);
  const icon = iconName(e.icon);
  if (icon) parts.push(`<${icon}>`);
  if (e.disabled) parts.push('disabled');
  if (e.danger) parts.push('danger');
  if (e.hold !== undefined) parts.push(`hold:${e.hold}`);
  const s = parts.join(' ');
  return e.submenu ? { [s]: shape(e.submenu) } : s;
}

/** Binds every command the kernel's menus offer to a chord of its own. */
function bindAll() {
  const ids = [
    'pane.rename',
    'pane.splitRight',
    'pane.splitDown',
    'pane.zoom',
    'pane.close',
    'tab.new',
    'tab.rename',
    'tab.pin',
    'tab.unpin',
    'tab.mute',
    'tab.unmute',
    'tab.close',
    'tab.closeOthers',
    'tab.closeRight',
    'workspace.new',
    'workspace.edit',
    'workspace.mute',
    'workspace.unmute',
    'workspace.close',
    'workspace.closeOthers',
    'find.open',
    'code.open',
    'code.diff',
    'code.gitGraph',
  ];
  const effective = useKeys.getState().effective;
  useKeys.setState({
    effective: [
      ...effective,
      ...ids.map((command, i) => ({ key: `ctrl+k ${String.fromCharCode(97 + i)}`, command, when: 'terminal' as const })),
    ],
  });
  return () => useKeys.setState({ effective });
}

let hub: FakeHub;

beforeEach(async () => {
  vscodeOn();
  clearMulti();
  hub = new FakeHub();
  const term = (a: string, cwd: string) => FakeHub.term(a, { cwd });
  hub.machine('m', [term('p1', '/src'), term('p2', '/src'), term('p3', '/src'), term('p4', '/tmp')], layout());
  hub.install();
  const s = useStore.getState();
  s.setViewOnly(false);
  s.setZoomed(undefined);
  s.setMachines([
    { id: 'm', label: 'm', kind: 'local', status: 'ready' } as unknown as MachineState,
    { id: 'gpu', label: 'gpu', kind: 'ssh', status: 'disabled', target: 'u@gpu' } as unknown as MachineState,
  ]);
  s.selectMachine('m');
  hub.model.subscribe('m');
  await settle();
});

/** The menus of the layout's panes, tabs and workspaces and the sidebar's. */
function all() {
  const own = { copy: () => {}, paste: () => {}, find: () => {}, selectAll: () => {}, clear: () => {} };
  return {
    paneFocused: shape(paneMenu('m', 'p1')),
    paneOther: shape(paneMenu('m', 'p2')),
    panePreview: shape(paneMenu('m', PREVIEW)),
    paneCode: shape(paneMenu('m', CODE)),
    tabShown: shape(tabMenu('m', W1, 0)),
    tabOther: shape(tabMenu('m', W1, 2)),
    tabCode: shape(tabMenu('m', W1, 3)),
    workspaceShown: shape(workspaceMenu('m', W1)),
    workspaceOther: shape(workspaceMenu('m', W2)),
    newTab: shape(newTabMenu('m', W1)),
    sidebar: shape(sidebarMenu()),
    machine: shape(machineMenu('m')),
    surface: shape(surfaceMenu({ ctx: { m: 'm', pane: 'p1', cwd: '/src' }, ...own })),
  };
}

describe('kernel menus', () => {
  it('with the default keys', () => {
    expect(all()).toMatchInlineSnapshot(`
      {
        "machine": [
          "New Workspace… <FolderPlus>",
          "-",
          "Machine Settings… <Settings>",
          "Rename Machine <Pencil>",
          "-",
          "Move Up <ArrowUp> disabled",
          "Move Down <ArrowDown>",
          "-",
          {
            "Troubleshooting <Wrench>": [
              "Restart Terminal Service… <RotateCw>",
              "Start Terminal Service <Play>",
              "-",
              "Stop Terminal Service (Ends All Terminals)… <Square> danger",
            ],
          },
          "Disable Machine… <PowerOff>",
          "-",
          "Stop VS Code on m… <Power>",
          "-",
        ],
        "newTab": [
          "Terminal [Ctrl+T] <SquareTerminal>",
          "-",
          "VS Code <CodeIcon>",
        ],
        "paneCode": [
          "Reload VS Code <RotateCw>",
          "Stop VS Code on m… <Power>",
          "-",
          "Copy Directory <Copy>",
          "-",
          "Split Right [Ctrl+Shift+D] <Columns2>",
          "Split Down [Ctrl+Shift+O] <Rows2>",
          "Maximize Pane [Ctrl+Shift+Enter] <Maximize2>",
          {
            "Move to Workspace <ArrowRightLeft>": [
              "two",
              "-",
              "New Workspace… <FolderPlus>",
            ],
          },
          "-",
          "Close Pane <X> danger",
        ],
        "paneFocused": [
          "Rename Pane <Pencil>",
          "Copy Directory <Copy>",
          "-",
          "Split Right [Ctrl+Shift+D] <Columns2>",
          "Split Down [Ctrl+Shift+O] <Rows2>",
          "Maximize Pane [Ctrl+Shift+Enter] <Maximize2>",
          {
            "Move to Workspace <ArrowRightLeft>": [
              "two",
              "-",
              "New Workspace… <FolderPlus>",
            ],
          },
          "-",
          "Interrupt (Ctrl+C) <CircleStop>",
          "End Program <Skull> danger hold:Ends 1 terminal.",
          "Restart Program <RotateCcw> danger hold:Ends 1 terminal and starts its program again.",
          "-",
          "Open in VS Code <CodeIcon>",
          "Show Changes in VS Code <FileDiff>",
          "Open Git Graph <GitGraph>",
          "-",
          "Close Pane <X> danger",
        ],
        "paneOther": [
          "Rename Pane <Pencil>",
          "Copy Directory <Copy>",
          "-",
          "Split Right [Ctrl+Shift+D] <Columns2>",
          "Split Down [Ctrl+Shift+O] <Rows2>",
          "Maximize Pane [Ctrl+Shift+Enter] <Maximize2>",
          {
            "Move to Workspace <ArrowRightLeft>": [
              "two",
              "-",
              "New Workspace… <FolderPlus>",
            ],
          },
          "-",
          "Interrupt (Ctrl+C) <CircleStop>",
          "End Program <Skull> danger hold:Ends 1 terminal.",
          "Restart Program <RotateCcw> danger hold:Ends 1 terminal and starts its program again.",
          "-",
          "Open in VS Code <CodeIcon>",
          "Show Changes in VS Code <FileDiff>",
          "Open Git Graph <GitGraph>",
          "-",
          "Close Pane <X> danger",
        ],
        "panePreview": [
          "Open in VS Code <CodeIcon>",
          "Copy Path <Copy>",
          "-",
          "Split Right [Ctrl+Shift+D] <Columns2>",
          "Split Down [Ctrl+Shift+O] <Rows2>",
          "Maximize Pane [Ctrl+Shift+Enter] <Maximize2>",
          {
            "Move to Workspace <ArrowRightLeft>": [
              "two",
              "-",
              "New Workspace… <FolderPlus>",
            ],
          },
          "-",
          "Close Pane <X> danger",
        ],
        "sidebar": [
          "New Workspace… [Ctrl+Shift+N] <FolderPlus>",
          "Add Machine… <ServerPlus>",
        ],
        "surface": [
          "Copy <Copy>",
          "Paste <ClipboardPaste>",
          "Select All <SquareDashedText>",
          "Find… [Ctrl+Shift+F] <Search>",
          "-",
          "Split Right [Ctrl+Shift+D] <Columns2>",
          "Split Down [Ctrl+Shift+O] <Rows2>",
          "-",
          "Rename Pane <Pencil>",
          "Copy Directory <Copy>",
          "-",
          "Interrupt (Ctrl+C) <CircleStop>",
          "End Program <Skull> danger hold:Ends 1 terminal.",
          "Restart Program <RotateCcw> danger hold:Ends 1 terminal and starts its program again.",
          "-",
          "Close Pane <X> danger",
          "-",
          "Clear Screen <Eraser>",
        ],
        "tabCode": [
          "Reload VS Code <RotateCw>",
          "Stop VS Code on m… <Power>",
          "-",
          "Rename Tab <Pencil>",
          "Pin Tab <Pin>",
          "Mute Tab <BellOff>",
          "-",
          "Copy Directory <Copy>",
          "-",
          "New Tab [Ctrl+T] <Plus>",
          "-",
          "Move Left <ArrowLeft>",
          "Move Right <ArrowRight> disabled",
          {
            "Move to Workspace <ArrowRightLeft>": [
              "two",
              "-",
              "New Workspace… <FolderPlus>",
            ],
          },
          "Move to New Window <ExternalLink>",
          "-",
          "Close Tab <X> danger",
          "Close Other Tabs <X> danger hold:Ends 3 terminals.",
          "Close Tabs to the Right <X> disabled danger",
          "Close Tabs to the Left <X> danger hold:Ends 3 terminals.",
        ],
        "tabOther": [
          "Rename Tab <Pencil>",
          "Pin Tab <Pin>",
          "Mute Tab <BellOff>",
          "-",
          "Copy Directory <Copy>",
          "Open in VS Code <CodeIcon>",
          "-",
          "New Tab [Ctrl+T] <Plus>",
          "-",
          "Move Left <ArrowLeft>",
          "Move Right <ArrowRight>",
          {
            "Move to Workspace <ArrowRightLeft>": [
              "two",
              "-",
              "New Workspace… <FolderPlus>",
            ],
          },
          "Move to New Window <ExternalLink>",
          "-",
          "Close Tab <X> danger",
          "Close Other Tabs <X> danger hold:Ends 2 terminals.",
          "Close Tabs to the Right <X> danger",
          "Close Tabs to the Left <X> danger hold:Ends 2 terminals.",
        ],
        "tabShown": [
          "Rename Tab <Pencil>",
          "Pin Tab <Pin>",
          "Mute Tab <BellOff>",
          "-",
          "Copy Directory <Copy>",
          "Open in VS Code <CodeIcon>",
          "-",
          "New Tab [Ctrl+T] <Plus>",
          "-",
          "Move Left <ArrowLeft> disabled",
          "Move Right <ArrowRight>",
          {
            "Move to Workspace <ArrowRightLeft>": [
              "two",
              "-",
              "New Workspace… <FolderPlus>",
            ],
          },
          "Move to New Window <ExternalLink>",
          "-",
          "Close Tab [Ctrl+Shift+W] <X> danger",
          "Close Other Tabs <X> danger hold:Ends 2 terminals.",
          "Close Tabs to the Right <X> danger hold:Ends 2 terminals.",
          "Close Tabs to the Left <X> disabled danger",
        ],
        "workspaceOther": [
          "Edit Workspace… <Pencil>",
          "Mute Workspace <BellOff>",
          "-",
          "New Tab <Plus>",
          "-",
          "Move Up <ArrowUp>",
          "Move Down <ArrowDown> disabled",
          "-",
          "Close Workspace <X> danger",
          "Close Other Workspaces <X> danger hold:Ends 3 terminals.",
        ],
        "workspaceShown": [
          "Edit Workspace… <Pencil>",
          "Mute Workspace <BellOff>",
          "-",
          "New Tab [Ctrl+T] <Plus>",
          "-",
          "Copy Directory <Copy>",
          "Open in VS Code <CodeIcon>",
          "-",
          "Move Up <ArrowUp> disabled",
          "Move Down <ArrowDown>",
          "-",
          "Close Workspace <X> danger",
          "Close Other Workspaces <X> danger hold:Ends 1 terminal.",
        ],
      }
    `);
  });

  it('with a key bound to every command', () => {
    const unbind = bindAll();
    try {
      expect(all()).toMatchInlineSnapshot(`
        {
          "machine": [
            "New Workspace… <FolderPlus>",
            "-",
            "Machine Settings… <Settings>",
            "Rename Machine <Pencil>",
            "-",
            "Move Up <ArrowUp> disabled",
            "Move Down <ArrowDown>",
            "-",
            {
              "Troubleshooting <Wrench>": [
                "Restart Terminal Service… <RotateCw>",
                "Start Terminal Service <Play>",
                "-",
                "Stop Terminal Service (Ends All Terminals)… <Square> danger",
              ],
            },
            "Disable Machine… <PowerOff>",
            "-",
            "Stop VS Code on m… <Power>",
            "-",
          ],
          "newTab": [
            "Terminal [Ctrl+T] <SquareTerminal>",
            "-",
            "VS Code <CodeIcon>",
          ],
          "paneCode": [
            "Reload VS Code <RotateCw>",
            "Stop VS Code on m… <Power>",
            "-",
            "Copy Directory <Copy>",
            "-",
            "Split Right [Ctrl+Shift+D] <Columns2>",
            "Split Down [Ctrl+Shift+O] <Rows2>",
            "Maximize Pane [Ctrl+Shift+Enter] <Maximize2>",
            {
              "Move to Workspace <ArrowRightLeft>": [
                "two",
                "-",
                "New Workspace… <FolderPlus>",
              ],
            },
            "-",
            "Close Pane [Ctrl+K E] <X> danger",
          ],
          "paneFocused": [
            "Rename Pane [Ctrl+K A] <Pencil>",
            "Copy Directory <Copy>",
            "-",
            "Split Right [Ctrl+Shift+D] <Columns2>",
            "Split Down [Ctrl+Shift+O] <Rows2>",
            "Maximize Pane [Ctrl+Shift+Enter] <Maximize2>",
            {
              "Move to Workspace <ArrowRightLeft>": [
                "two",
                "-",
                "New Workspace… <FolderPlus>",
              ],
            },
            "-",
            "Interrupt (Ctrl+C) <CircleStop>",
            "End Program <Skull> danger hold:Ends 1 terminal.",
            "Restart Program <RotateCcw> danger hold:Ends 1 terminal and starts its program again.",
            "-",
            "Open in VS Code [Ctrl+K V] <CodeIcon>",
            "Show Changes in VS Code [Ctrl+K W] <FileDiff>",
            "Open Git Graph [Ctrl+K X] <GitGraph>",
            "-",
            "Close Pane [Ctrl+K E] <X> danger",
          ],
          "paneOther": [
            "Rename Pane <Pencil>",
            "Copy Directory <Copy>",
            "-",
            "Split Right [Ctrl+Shift+D] <Columns2>",
            "Split Down [Ctrl+Shift+O] <Rows2>",
            "Maximize Pane [Ctrl+Shift+Enter] <Maximize2>",
            {
              "Move to Workspace <ArrowRightLeft>": [
                "two",
                "-",
                "New Workspace… <FolderPlus>",
              ],
            },
            "-",
            "Interrupt (Ctrl+C) <CircleStop>",
            "End Program <Skull> danger hold:Ends 1 terminal.",
            "Restart Program <RotateCcw> danger hold:Ends 1 terminal and starts its program again.",
            "-",
            "Open in VS Code [Ctrl+K V] <CodeIcon>",
            "Show Changes in VS Code [Ctrl+K W] <FileDiff>",
            "Open Git Graph [Ctrl+K X] <GitGraph>",
            "-",
            "Close Pane [Ctrl+K E] <X> danger",
          ],
          "panePreview": [
            "Open in VS Code <CodeIcon>",
            "Copy Path <Copy>",
            "-",
            "Split Right [Ctrl+Shift+D] <Columns2>",
            "Split Down [Ctrl+Shift+O] <Rows2>",
            "Maximize Pane [Ctrl+Shift+Enter] <Maximize2>",
            {
              "Move to Workspace <ArrowRightLeft>": [
                "two",
                "-",
                "New Workspace… <FolderPlus>",
              ],
            },
            "-",
            "Close Pane [Ctrl+K E] <X> danger",
          ],
          "sidebar": [
            "New Workspace… [Ctrl+Shift+N] <FolderPlus>",
            "Add Machine… <ServerPlus>",
          ],
          "surface": [
            "Copy <Copy>",
            "Paste <ClipboardPaste>",
            "Select All <SquareDashedText>",
            "Find… [Ctrl+Shift+F] <Search>",
            "-",
            "Split Right [Ctrl+Shift+D] <Columns2>",
            "Split Down [Ctrl+Shift+O] <Rows2>",
            "-",
            "Rename Pane [Ctrl+K A] <Pencil>",
            "Copy Directory <Copy>",
            "-",
            "Interrupt (Ctrl+C) <CircleStop>",
            "End Program <Skull> danger hold:Ends 1 terminal.",
            "Restart Program <RotateCcw> danger hold:Ends 1 terminal and starts its program again.",
            "-",
            "Close Pane [Ctrl+K E] <X> danger",
            "-",
            "Clear Screen <Eraser>",
          ],
          "tabCode": [
            "Reload VS Code <RotateCw>",
            "Stop VS Code on m… <Power>",
            "-",
            "Rename Tab <Pencil>",
            "Pin Tab <Pin>",
            "Mute Tab <BellOff>",
            "-",
            "Copy Directory <Copy>",
            "-",
            "New Tab [Ctrl+T] <Plus>",
            "-",
            "Move Left <ArrowLeft>",
            "Move Right <ArrowRight> disabled",
            {
              "Move to Workspace <ArrowRightLeft>": [
                "two",
                "-",
                "New Workspace… <FolderPlus>",
              ],
            },
            "Move to New Window <ExternalLink>",
            "-",
            "Close Tab <X> danger",
            "Close Other Tabs <X> danger hold:Ends 3 terminals.",
            "Close Tabs to the Right <X> disabled danger",
            "Close Tabs to the Left <X> danger hold:Ends 3 terminals.",
          ],
          "tabOther": [
            "Rename Tab <Pencil>",
            "Pin Tab <Pin>",
            "Mute Tab <BellOff>",
            "-",
            "Copy Directory <Copy>",
            "Open in VS Code <CodeIcon>",
            "-",
            "New Tab [Ctrl+T] <Plus>",
            "-",
            "Move Left <ArrowLeft>",
            "Move Right <ArrowRight>",
            {
              "Move to Workspace <ArrowRightLeft>": [
                "two",
                "-",
                "New Workspace… <FolderPlus>",
              ],
            },
            "Move to New Window <ExternalLink>",
            "-",
            "Close Tab <X> danger",
            "Close Other Tabs <X> danger hold:Ends 2 terminals.",
            "Close Tabs to the Right <X> danger",
            "Close Tabs to the Left <X> danger hold:Ends 2 terminals.",
          ],
          "tabShown": [
            "Rename Tab [Ctrl+K G] <Pencil>",
            "Pin Tab [Ctrl+K H] <Pin>",
            "Mute Tab [Ctrl+K J] <BellOff>",
            "-",
            "Copy Directory <Copy>",
            "Open in VS Code <CodeIcon>",
            "-",
            "New Tab [Ctrl+T] <Plus>",
            "-",
            "Move Left <ArrowLeft> disabled",
            "Move Right <ArrowRight>",
            {
              "Move to Workspace <ArrowRightLeft>": [
                "two",
                "-",
                "New Workspace… <FolderPlus>",
              ],
            },
            "Move to New Window <ExternalLink>",
            "-",
            "Close Tab [Ctrl+Shift+W] <X> danger",
            "Close Other Tabs [Ctrl+K M] <X> danger hold:Ends 2 terminals.",
            "Close Tabs to the Right [Ctrl+K N] <X> danger hold:Ends 2 terminals.",
            "Close Tabs to the Left <X> disabled danger",
          ],
          "workspaceOther": [
            "Edit Workspace… <Pencil>",
            "Mute Workspace <BellOff>",
            "-",
            "New Tab <Plus>",
            "-",
            "Move Up <ArrowUp>",
            "Move Down <ArrowDown> disabled",
            "-",
            "Close Workspace <X> danger",
            "Close Other Workspaces <X> danger hold:Ends 3 terminals.",
          ],
          "workspaceShown": [
            "Edit Workspace… [Ctrl+K P] <Pencil>",
            "Mute Workspace [Ctrl+K Q] <BellOff>",
            "-",
            "New Tab [Ctrl+T] <Plus>",
            "-",
            "Copy Directory <Copy>",
            "Open in VS Code <CodeIcon>",
            "-",
            "Move Up <ArrowUp> disabled",
            "Move Down <ArrowDown>",
            "-",
            "Close Workspace [Ctrl+K S] <X> danger",
            "Close Other Workspaces [Ctrl+K T] <X> danger hold:Ends 1 terminal.",
          ],
        }
      `);
    } finally {
      unbind();
    }
  });

  it('as the panes, tabs, workspaces and machines change', async () => {
    const unbind = bindAll();
    try {
      useStore.getState().setZoomed({ m: 'm', pane: 'p1' });
      hub.model.mutate('m', (l) => L.muteWorkspace(L.muteTab(L.pinTab(l, W1, 1, true), W1, 0, true), W2, true));
      await settle();
      useStore
        .getState()
        .setMachines([
          { id: 'm', label: 'm', kind: 'local', status: 'connecting' } as unknown as MachineState,
          { id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready', target: 'u@gpu' } as unknown as MachineState,
        ]);
      expect({
        paneZoomed: shape(paneMenu('m', 'p1')),
        tabs: hub.layout('m')!.workspaces[0].tabs.map((_, i) => shape(tabMenu('m', W1, i))),
        workspaceMuted: shape(workspaceMenu('m', W2)),
        machineConnecting: shape(machineMenu('m')),
        machineSsh: shape(machineMenu('gpu')),
      }).toMatchInlineSnapshot(`
        {
          "machineConnecting": [
            "New Workspace… <FolderPlus> disabled",
            "-",
            "Machine Settings… <Settings>",
            "Rename Machine <Pencil>",
            "-",
            "Move Up <ArrowUp> disabled",
            "Move Down <ArrowDown>",
            "-",
            "Stop <Square>",
            {
              "Troubleshooting <Wrench>": [
                "Restart Terminal Service… <RotateCw> disabled",
                "Start Terminal Service <Play> disabled",
                "-",
                "Stop Terminal Service (Ends All Terminals)… <Square> disabled danger",
              ],
            },
            "Disable Machine… <PowerOff>",
            "-",
            "-",
          ],
          "machineSsh": [
            "New Workspace… <FolderPlus>",
            "-",
            "Machine Settings… <Settings>",
            "Rename Machine <Pencil>",
            "Copy SSH Host <Copy>",
            "-",
            "Move Up <ArrowUp>",
            "Move Down <ArrowDown> disabled",
            "-",
            {
              "Troubleshooting <Wrench>": [
                "Restart Terminal Service… <RotateCw>",
                "Start Terminal Service <Play>",
                "-",
                "Stop Terminal Service (Ends All Terminals)… <Square> danger",
              ],
            },
            "Disable Machine… <PowerOff>",
            "-",
            "Stop VS Code on gpu… <Power>",
            "-",
            "Remove Machine… <Trash> danger",
          ],
          "paneZoomed": [
            "Rename Pane [Ctrl+K A] <Pencil>",
            "Copy Directory <Copy>",
            "-",
            "Split Right [Ctrl+Shift+D] <Columns2>",
            "Split Down [Ctrl+Shift+O] <Rows2>",
            "Restore Pane [Ctrl+Shift+Enter] <Minimize2>",
            {
              "Move to Workspace <ArrowRightLeft>": [
                "two",
                "-",
                "New Workspace… <FolderPlus>",
              ],
            },
            "-",
            "Interrupt (Ctrl+C) <CircleStop>",
            "End Program <Skull> danger hold:Ends 1 terminal.",
            "Restart Program <RotateCcw> danger hold:Ends 1 terminal and starts its program again.",
            "-",
            "Open in VS Code [Ctrl+K V] <CodeIcon>",
            "Show Changes in VS Code [Ctrl+K W] <FileDiff>",
            "Open Git Graph [Ctrl+K X] <GitGraph>",
            "-",
            "Close Pane [Ctrl+K E] <X> danger",
          ],
          "tabs": [
            [
              "Rename Tab <Pencil>",
              "Unpin Tab <PinOff>",
              "Unmute Tab <Bell>",
              "-",
              "Copy Directory <Copy>",
              "Open in VS Code <CodeIcon>",
              "-",
              "New Tab [Ctrl+T] <Plus>",
              "-",
              "Move Left <ArrowLeft> disabled",
              "Move Right <ArrowRight>",
              {
                "Move to Workspace <ArrowRightLeft>": [
                  "two",
                  "-",
                  "New Workspace… <FolderPlus>",
                ],
              },
              "Move to New Window <ExternalLink>",
              "-",
              "Close Tab <X> danger",
              "Close Other Tabs <X> danger hold:Ends 2 terminals.",
              "Close Tabs to the Right <X> danger hold:Ends 2 terminals.",
              "Close Tabs to the Left <X> disabled danger",
            ],
            [
              "Rename Tab [Ctrl+K G] <Pencil>",
              "Pin Tab [Ctrl+K H] <Pin>",
              "Mute Tab [Ctrl+K J] <BellOff>",
              "-",
              "Copy Directory <Copy>",
              "Open in VS Code <CodeIcon>",
              "-",
              "New Tab [Ctrl+T] <Plus>",
              "-",
              "Move Left <ArrowLeft>",
              "Move Right <ArrowRight>",
              {
                "Move to Workspace <ArrowRightLeft>": [
                  "two",
                  "-",
                  "New Workspace… <FolderPlus>",
                ],
              },
              "Move to New Window <ExternalLink>",
              "-",
              "Close Tab [Ctrl+Shift+W] <X> danger",
              "Close Other Tabs [Ctrl+K M] <X> danger hold:Ends 1 terminal.",
              "Close Tabs to the Right [Ctrl+K N] <X> danger hold:Ends 1 terminal.",
              "Close Tabs to the Left <X> disabled danger",
            ],
            [
              "Rename Tab <Pencil>",
              "Pin Tab <Pin>",
              "Mute Tab <BellOff>",
              "-",
              "Copy Directory <Copy>",
              "Open in VS Code <CodeIcon>",
              "-",
              "New Tab [Ctrl+T] <Plus>",
              "-",
              "Move Left <ArrowLeft>",
              "Move Right <ArrowRight>",
              {
                "Move to Workspace <ArrowRightLeft>": [
                  "two",
                  "-",
                  "New Workspace… <FolderPlus>",
                ],
              },
              "Move to New Window <ExternalLink>",
              "-",
              "Close Tab <X> danger",
              "Close Other Tabs <X> danger hold:Ends 1 terminal.",
              "Close Tabs to the Right <X> danger",
              "Close Tabs to the Left <X> danger hold:Ends 1 terminal.",
            ],
            [
              "Reload VS Code <RotateCw>",
              "Stop VS Code on m… <Power> disabled",
              "-",
              "Rename Tab <Pencil>",
              "Pin Tab <Pin>",
              "Mute Tab <BellOff>",
              "-",
              "Copy Directory <Copy>",
              "-",
              "New Tab [Ctrl+T] <Plus>",
              "-",
              "Move Left <ArrowLeft>",
              "Move Right <ArrowRight> disabled",
              {
                "Move to Workspace <ArrowRightLeft>": [
                  "two",
                  "-",
                  "New Workspace… <FolderPlus>",
                ],
              },
              "Move to New Window <ExternalLink>",
              "-",
              "Close Tab <X> danger",
              "Close Other Tabs <X> danger hold:Ends 2 terminals.",
              "Close Tabs to the Right <X> disabled danger",
              "Close Tabs to the Left <X> danger hold:Ends 2 terminals.",
            ],
          ],
          "workspaceMuted": [
            "Edit Workspace… <Pencil>",
            "Unmute Workspace <Bell>",
            "-",
            "New Tab <Plus>",
            "-",
            "Move Up <ArrowUp>",
            "Move Down <ArrowDown> disabled",
            "-",
            "Close Workspace <X> danger",
            "Close Other Workspaces <X> danger hold:Ends 3 terminals.",
          ],
        }
      `);
    } finally {
      unbind();
    }
  });

  it('of several tabs, workspaces or machines selected together', async () => {
    const unbind = bindAll();
    try {
      selectTabRange('m', W1, 'p1', 'p3');
      const both = [wsKey('m', W1), wsKey('m', W2)];
      const out: Record<string, unknown> = {
        tabs: shape(tabsMenu('m', W1, ['p1', 'p2', 'p3'])),
        workspaces: shape(workspacesMenu(both)),
        machines: shape(machinesMenu(['m', 'gpu'])),
      };
      hub.model.mutate('m', (l) => L.muteWorkspace(L.muteWorkspace(l, W1, true), W2, true));
      await settle();
      out.workspacesMuted = shape(workspacesMenu(both));
      expect(out).toMatchInlineSnapshot(`
        {
          "machines": [
            "Enable Machine <Power>",
            "Disable Machine… <PowerOff>",
            "-",
            "Remove Machine… <Trash> danger",
          ],
          "tabs": [
            {
              "Move to Workspace <ArrowRightLeft>": [
                "two",
                "-",
                "New Workspace… <FolderPlus>",
              ],
            },
            "-",
            "Close 3 Tabs [Ctrl+Shift+W] <X> danger hold:Ends 3 terminals.",
          ],
          "workspaces": [
            "Mute 2 Workspaces <BellOff>",
            "-",
            "Close 2 Workspaces <X> danger hold:Ends 4 terminals.",
          ],
          "workspacesMuted": [
            "Unmute 2 Workspaces <Bell>",
            "-",
            "Close 2 Workspaces <X> danger hold:Ends 4 terminals.",
          ],
        }
      `);
    } finally {
      unbind();
    }
  });

  it('view only', () => {
    useStore.getState().setViewOnly(true);
    try {
      expect({ ...all(), tabs: shape(tabsMenu('m', W1, ['p1', 'p2'])), machines: shape(machinesMenu(['m'])) }).toMatchInlineSnapshot(`
        {
          "machine": [],
          "machines": [],
          "newTab": [],
          "paneCode": [
            "Copy Directory <Copy>",
          ],
          "paneFocused": [
            "Copy Directory <Copy>",
          ],
          "paneOther": [
            "Copy Directory <Copy>",
          ],
          "panePreview": [
            "Copy Path <Copy>",
          ],
          "sidebar": [],
          "surface": [
            "Copy <Copy>",
            "Paste <ClipboardPaste>",
            "Select All <SquareDashedText>",
            "Find… [Ctrl+Shift+F] <Search>",
            "-",
            "Copy Directory <Copy>",
            "-",
            "Clear Screen <Eraser>",
          ],
          "tabCode": [
            "Copy Directory <Copy>",
          ],
          "tabOther": [
            "Copy Directory <Copy>",
          ],
          "tabShown": [
            "Copy Directory <Copy>",
          ],
          "tabs": [],
          "workspaceOther": [],
          "workspaceShown": [],
        }
      `);
    } finally {
      useStore.getState().setViewOnly(false);
    }
  });
});

/** The disabled items of a menu and its submenus that do not say why. */
function unexplained(entries: MenuEntry[], at = ''): string[] {
  return entries.flatMap((e) =>
    !isItem(e)
      ? []
      : [
          ...(e.disabled && e.disabledReason === undefined ? [`${at}${e.label}`] : []),
          ...(e.submenu ? unexplained(e.submenu, `${at}${e.label} › `) : []),
        ],
  );
}

/** How many items of a menu and its submenus are disabled. */
const disabledCount = (entries: MenuEntry[]): number =>
  entries.reduce((n, e) => n + (isItem(e) ? (e.disabled ? 1 : 0) + (e.submenu ? disabledCount(e.submenu) : 0) : 0), 0);

describe('kernel menus say why an item is disabled', () => {
  /** Every kernel menu of what the layout has now, unshaped. */
  function menusNow(): Record<string, MenuEntry[]> {
    const layout = hub.layout('m')!;
    const out: Record<string, MenuEntry[]> = {
      newTab: newTabMenu('m', layout.workspaces[0].id),
      sidebar: sidebarMenu(),
      machine: machineMenu('m'),
      machineSsh: machineMenu('gpu'),
      workspaces: workspacesMenu(layout.workspaces.map((w) => wsKey('m', w.id))),
      machines: machinesMenu(['m', 'gpu']),
      surface: surfaceMenu({ ctx: { m: 'm', pane: L.tabPanes(layout.workspaces[0].tabs[0])[0], cwd: '/src' }, paste: () => {} }),
    };
    for (const w of layout.workspaces) {
      out[`workspace ${w.id}`] = workspaceMenu('m', w.id);
      out[`tabs of ${w.id}`] = tabsMenu(
        'm',
        w.id,
        w.tabs.map((tb) => L.tabPanes(tb)[0]),
      );
      w.tabs.forEach((tb, i) => {
        out[`tab ${w.id} ${i}`] = tabMenu('m', w.id, i);
        for (const pane of L.tabPanes(tb)) out[`pane ${pane}`] = paneMenu('m', pane);
      });
    }
    return out;
  }

  it('in every state of the fixtures: each disabled item carries a reason', async () => {
    let disabled = 0;
    const check = (state: string) => {
      for (const [name, entries] of Object.entries(menusNow())) {
        disabled += disabledCount(entries);
        expect(unexplained(entries), `${state}: ${name}`).toEqual([]);
      }
    };
    check('default');
    useStore.getState().setViewOnly(true);
    check('view only');
    useStore.getState().setViewOnly(false);
    // A pane maximized, tabs pinned and muted, a machine connecting and
    // another busy with its terminal service.
    useStore.getState().setZoomed({ m: 'm', pane: 'p1' });
    hub.model.mutate('m', (l) => L.muteWorkspace(L.muteTab(L.pinTab(l, W1, 1, true), W1, 0, true), W2, true));
    await settle();
    useStore
      .getState()
      .setMachines([
        { id: 'm', label: 'm', kind: 'local', status: 'connecting' } as unknown as MachineState,
        { id: 'gpu', label: 'gpu', kind: 'ssh', status: 'ready' } as unknown as MachineState,
      ]);
    useStore.getState().setHcBusy('gpu', true);
    check('changed');
    useStore.getState().setHcBusy('gpu', false);
    // One workspace of one tab left: nothing beside them.
    hub.model.mutate('m', (l) => ({ ...l, workspaces: [{ ...l.workspaces[1] }] }));
    await settle();
    check('alone');
    // Not vacuous: the fixtures do disable items.
    expect(disabled).toBeGreaterThan(10);
  });

  it('as the commands say why on their own (keys, the palette, the application menu)', async () => {
    hub.model.mutate('m', (l) => ({ ...l, workspaces: [{ ...l.workspaces[1] }] }));
    await settle();
    const why = (id: string) => {
      const r = commandDisabledReason(id);
      return r === undefined ? undefined : typeof r === 'object' ? r.text : r;
    };
    // One tab of one pane in one workspace.
    expect(commandEnabled('tab.closeOthers')).toBe(false);
    expect(why('tab.closeOthers')).toBe(t('menu.disabled.noOtherTabs'));
    expect(why('tab.closeRight')).toBe(t('menu.disabled.noTabsRight'));
    expect(why('workspace.closeOthers')).toBe(t('menu.disabled.noOtherWorkspaces'));
    expect(why('workspace.next')).toBe(t('menu.disabled.noOtherWorkspaces'));
    expect(why('tab.next')).toBe(t('menu.disabled.oneTab'));
    useStore.getState().setViewOnly(true);
    expect(why('tab.closeOthers')).toBe('viewOnly');
    useStore.getState().setViewOnly(false);
  });
});
