// The web UI's side of plugins: features built into the app that add
// panels to the right sidebar, kinds of panes, commands, status bar items,
// palette items and handlers of their messages from the hub (/ws
// plugin {plugin, m, data}). The hub's side of each is in backend/kernel/feature.ts;
// docs/features/27-plugins.md has the design. Plugins are compiled in.
import type { ComponentType, ReactNode } from 'react';
import type { MenuEntry } from '../contextMenu';
import type { MessageKey } from '../i18n';
import type { AgentStatus } from '../lib/machine';
import type { SettingDef, SettingsDomainId, SettingValue } from '../settings';
import type { NotificationTarget } from '../host';
import type { Leaf, PluginView, TerminalLeaf } from '../term/layout';
import type { StandaloneRoute } from '../windowMode';
import type { ActivationEvent, OverlayDef, PluginCapability, PluginContext, PluginTrustTier } from './platform';

export type { ActivationEvent, OverlayDef, PluginCapability, PluginContext, PluginTrustTier };

/** An icon: lucide's, or one drawn the same way (components/icons.tsx). */
export type IconComponent = ComponentType<{ className?: string }>;

/** A collapsible section a plugin adds at the bottom of the left sidebar. */
export interface SidebarSectionDef {
  /** Unique among all sidebar sections: <plugin> or <plugin>.<name>. */
  id: string;
  component: ComponentType;
}

/** A colored indicator shown on a plugin pane's tab header (e.g. browser profile color). */
export interface TabIndicator {
  color: string;
  title?: string;
}

/** A panel of the right sidebar. */
export interface PanelDef {
  /** Unique among all panels: <plugin> or <plugin>.<name>. */
  id: string;
  title: MessageKey;
  icon: IconComponent;
  component: ComponentType;
  /** The command that shows it (declared in backend/kernel/config/keybindings). */
  command?: string;
  /** Its header's actions, after its title: in the right sidebar and in
   * its pane's header when it is a pane. Actions that act on what its body
   * holds (a selection, a query, the tab shown) the body draws with
   * PanelActions (web/src/ui) into the same place, after these. */
  actions?: ComponentType;
}

export interface PaneViewProps {
  m: string;
  /** The pane's key (view:<id>). */
  pane: string;
  view: PluginView;
  focused: boolean;
  /** False while the pane stays mounted hidden across tab switches (keptPanes.ts). */
  shown?: boolean;
}

/** What a plugin pane's custom header receives inside PaneHeader (PaneViewDef.header). */
export interface PaneHeaderViewProps {
  m: string;
  /** The pane's key (view:<id>). */
  pane: string;
  view: PluginView;
  home?: string;
}

/** Which hidden panes a pane stays mounted with (keptPanes.ts): the
 * documents (editors, diffs) or the conversations (chats, kept while they
 * work). */
export type KeepMounted = 'document' | 'conversation';

/** A kind of pane a plugin draws: the layout's leaf {view: {id, plugin,
 * kind, ...}}, whose other fields are the plugin's. */
export interface PaneViewDef {
  icon: IconComponent;
  /** An icon chosen for this pane's view (e.g. a chat's agent brand mark);
   * falls back to `icon` when omitted or returning undefined. The same
   * component each time for the same icon: the app compares them to know
   * when to draw it again. */
  iconFor?(m: string, view: PluginView): IconComponent | undefined;
  /** The pane's title, for its header and tab. */
  title(m: string, view: PluginView): string;
  /** A path the pane is about (header, status bar), if any. */
  path?(m: string, view: PluginView): string | undefined;
  /** The directory new terminals beside it start in. */
  directory?(m: string, view: PluginView): string | undefined;
  /** Whether the pane is a preview, which the next one replaces (its title
   * is in italics, as VS Code's preview editors). */
  preview?(m: string, view: PluginView): boolean;
  /** Calls fn whenever what iconFor, title, path, directory or preview give
   * may have changed for a reason other than the view (the plugin's state
   * they read, as a chat's title); returns an unsubscribe. Every place the
   * app draws them (tabs, pane headers, window titles, the sidebar, the
   * status bar) draws them again then (registry.ts useViewsOf); without
   * it they are taken to follow the view alone. */
  subscribe?(fn: () => void): () => void;
  /** A React hook, called wherever the pane's title is drawn (its header,
   * its tab): undefined while what the pane shows is there, else what is
   * said of it (the file was deleted or moved away). The title is then
   * struck through and its tooltip ends with that, as VS Code marks the
   * editors of deleted files. */
  useGone?(m: string, view: PluginView): string | undefined;
  /** Optional custom heading + plugin actions rendered inside the pane's
   * single header bar before PaneActions, replacing the default heading. */
  header?: ComponentType<PaneHeaderViewProps>;
  /** Optional rename trigger called by PaneHeader keyboard shortcuts (F2 /
   * Enter on the header or editable title) when the pane supports inline rename. */
  startRename?(m: string, view: PluginView): void;
  /** Optional React hook returning a colored indicator for the pane's tab header. */
  useTabIndicator?(m: string, view: PluginView): TabIndicator | undefined;
  /** Entries the menus of the pane's header and tab start with. */
  menu?(m: string, view: PluginView): MenuEntry[];
  /** Whether the pane keeps its icon on a tab that has a custom user-assigned
   * name (e.g. a chat pane's agent brand mark). */
  showIconOnNamedTab?: boolean;
  /** Whether the pane stays mounted while hidden, so that it shows at once
   * when shown again, and with which (KeepMounted); absent or undefined, it
   * is drawn afresh. Never one that plays audio or video. */
  keepMounted?(view: PluginView): KeepMounted | undefined;
  component: ComponentType<PaneViewProps>;
}

/** What runs a command declared in backend/kernel/config/keybindings. */
export interface CommandDef {
  enabled?(): boolean;
  run(): void;
  /** Permitted inside a detached standalone tab window (shortcuts, menu, palette). */
  detached?: boolean;
  /** Intercepted in capture phase inside Monaco editors and pane inputs (when enabled()).
   * Excluded from Settings tab inputs. */
  captureInEditor?: boolean;
}

export interface PaletteItem {
  id: string;
  label: string;
  hint?: string;
  run(): void;
}

/** What a plugin's page in Settings ends with: actions that are no
 * setting (an import and an export). */
export interface PluginSettingsProps {
  viewOnly: boolean;
  /** The machine whose scope is shown (an extra with extraInMachineScope);
   * undefined in the user's scope. */
  machine?: string;
}

/** What lays out a plugin's settings on its page: the settings of its
 * section the scope shows, in their order, and what draws some of them as
 * the dialog's rows (each with its control, a heading where a group
 * starts). */
export interface PluginSettingsLayoutProps extends PluginSettingsProps {
  defs: SettingDef[];
  rows(defs: SettingDef[]): ReactNode;
  /** The plugin and its switch, which a page shows before its settings:
   * the layout draws it on its first page. */
  lead?: ReactNode;
  /** The plugin's extra section (SettingsDef.extra), which a layout with
   * sub-pages draws on its first page only. */
  footer?: ReactNode;
  /** The machine id when viewing a machine's scope; undefined in user scope. */
  machine?: string;
  /** Counts the times the page was chosen in the dialog's list: a layout
   * with pages of its own shows its first one again when it changes. */
  visit: number;
}

/** A control of a plugin's own for one of its settings: the dialog's row
 * keeps its title, description, menu and errors around it. */
export interface SettingControlProps {
  d: SettingDef;
  value: SettingValue;
  disabled: boolean;
  onChange(v: SettingValue): void;
}

/** Something a settings page shows besides its settings' rows (a list, a
 * panel: the chat's trusted folders, the vault's biometrics, the hub's
 * users), which the settings' search finds the page by. */
export interface SettingsItem {
  /** Its name. */
  label: MessageKey;
  /** Words it is found by besides its name and its page's (names of
   * products, not translated). */
  keywords?: readonly string[];
  /** Where on its page (openSettings's row), when the page can show it. */
  row?: string;
  /** Whether it is there now (absent: always). */
  visible?(): boolean;
}

/** A plugin's page in Settings. */
export interface PluginSettingsDef {
  /** The section of its settings (backend/kernel/config/settings), whose page the
   * Plugins page's settings button opens. The hub's section names its
   * plugin as well; a section without settings is a page for extra alone. */
  section: string;
  /** Lays out the page's settings in place of their rows one after the
   * other (pages of its own within the page); a search shows the rows it
   * finds as on any page. */
  layout?: ComponentType<PluginSettingsLayoutProps>;
  /** Drawn at the end of the page. */
  extra?: ComponentType<PluginSettingsProps>;
  /** The extra is also drawn in a machine's scope, about that machine
   * (what lives on each machine: its processes, its folders). */
  extraInMachineScope?: boolean;
  /** Controls which scope(s) render `extra`: 'user' (default), 'both' (same as
   * extraInMachineScope: true), or 'machine' (machine scope only; does not force
   * an empty user-scope page when the hub exposes no user-scoped settings). */
  extraScope?: 'user' | 'both' | 'machine';
  /** Dynamic predicate for keeping a user-scope settings page even when the hub
   * has no settings defs for `section` (e.g. desktop Web Apps). */
  hasPage?(): boolean;
  /** Legacy or shorthand page IDs resolving to `section` (e.g. ['webapps', 'webApps']). */
  aliases?: readonly string[];
  /** Extra untranslated search keywords matching this settings page (e.g. ['vscode']). */
  keywords?: readonly string[];
  /** Setting keys owned by this section omitted from generic SettingRow lists
   * because the plugin renders a custom UI for them (e.g. ['gui.gpuChoice']). */
  hiddenKeys?: readonly string[];
  /** Controls of its own for some of its settings, by key, in place of
   * the dialog's control of their type (in the user's scope). */
  controls?: Record<string, ComponentType<SettingControlProps>>;
  /** What its extra or layout shows besides rows (the chat's trusted
   * folders, the vault's biometrics), for the settings' search to find
   * the page by. */
  items?: readonly SettingsItem[];
}

/** The groups of the new-tab menu that gather several plugins' items
 * (NewTabItem.group). */
export const NewTabGroup = {
  /** The scratchpad and the whiteboard. */
  Notes: 'notes',
} as const;
export type NewTabGroup = (typeof NewTabGroup)[keyof typeof NewTabGroup];

/** A kind of tab a plugin offers in the tab bar's new-tab menu, after
 * Terminal; the plugin's items follow each other, a separator between
 * plugins, or between groups where items name one. */
export interface NewTabItem {
  id: string;
  title: MessageKey;
  /** Shown in place of title's message when the item is the user's (a Web App's name). */
  label?: string;
  icon: IconComponent;
  /** Shows the item together with the items of other plugins naming the
   * same group (NewTabGroup.Notes: the scratchpad and the whiteboard),
   * where the first of them is in plugin order, instead of with its
   * plugin's others. */
  group?: NewTabGroup;
  /** Opens the tab on machine m, in the workspace with id `workspace`
   * (the one shown). */
  run(m: string, workspace: string): void | Promise<void>;
}

/** A visible status bar widget that users can hide or show from the status
 * bar's menu. Plain components in statusItems (portal dialogs, overlays)
 * always stay mounted and are not listed as widgets. */
export interface StatusWidgetDef {
  /** Unique widget id (e.g. "<plugin>" or "<plugin>.<name>"). */
  id: string;
  title: MessageKey;
  component: ComponentType;
  /** The setting that shows it for every client (monitor.statusBar): hidden
   * in this browser while that setting is on, its row in Settings says so
   * (localOverrides.ts). */
  setting?: string;
}

export type StatusItemDef = ComponentType | StatusWidgetDef;

export function isStatusWidget(item: StatusItemDef): item is StatusWidgetDef {
  return typeof item === 'object' && item !== null && 'component' in item;
}

/** What a terminal pane's header gives the buttons plugins add to it. */
export interface TerminalHeaderProps {
  m: string;
  /** The terminal's address (its pane's key). */
  terminal: string;
  leaf: TerminalLeaf;
}

/** Buttons a plugin adds to a terminal pane's header, before the pane's
 * own (PaneHeader.tsx; registry.ts TerminalHeaderActions). The header is
 * one stop of the Tab key, its buttons reached with the arrows: they take
 * tabIndex -1. A press leaves the keyboard where it is. */
export type HeaderActionsComponent = ComponentType<TerminalHeaderProps>;

/** Descriptor form of a terminal header action allowing opt-in narrow-pane pinning
 * and stable ID matching for lazy plugins. */
export interface HeaderActionEntry {
  /** Optional unique id matched by lazyPlugin stubs. */
  id?: string;
  component: HeaderActionsComponent;
  /** Keep visible even in narrow terminal headers (<26rem) instead of hiding into the menu. */
  keepInNarrow?: boolean;
}

export type HeaderActionDef = HeaderActionsComponent | HeaderActionEntry;

export function isHeaderActionEntry(item: HeaderActionDef): item is HeaderActionEntry {
  return typeof item === 'object' && item !== null && 'component' in item;
}

/** Typed context payloads for core context-menu contribution slots. */
export interface PluginMenuContexts {
  /** Context menu of a terminal pane. */
  terminalPane: { m: string; pane: string; cwd?: string };
  /** Context menu of a machine in the sidebar. */
  machine: { m: string; label: string; ready: boolean };
  /** Context menu / place entries of a workspace. */
  workspace: { m: string; dir?: string };
  /** Context menu / place entries of a terminal tab. */
  terminalTab: { m: string; directory?: string };
  /** Context menu of a file or directory path (previews, links, transcripts, explorer). */
  filePath: {
    m: string;
    path: string;
    line?: number;
    col?: number;
    from?: string;
    isDir?: boolean;
    includeMedia?: boolean;
    labelStyle?: 'short' | 'named';
  };
}

export type PluginMenuSlot = keyof PluginMenuContexts;

/** Context-menu entries contributed by a plugin into core UI menus. */
export type PluginMenusDef = {
  [K in PluginMenuSlot]?: (ctx: PluginMenuContexts[K]) => MenuEntry[];
};

/** Persisted non-PluginLeaf layout kinds adapted into synthetic plugin views. */
export type LegacyLeafKind = 'code';

/** Submission readiness and post-save hook reported by a WorkspaceDialog extension. */
export interface WorkspaceDialogExtensionHandle {
  /** Whether the section's current inputs allow submitting the dialog (default true). */
  valid: boolean;
  /** Optional async commit invoked AFTER the workspace layout mutation succeeds,
   * receiving the final (machine, workspaceId). The section owns its own error
   * handling/toasts and captures immutable snapshot values so it remains safe
   * after WorkspaceDialog unmounts. */
  commit?(m: string, workspaceId: string): Promise<void>;
}

/** Props passed to each plugin section rendered inside WorkspaceDialog. */
export interface WorkspaceDialogSectionProps {
  /** Currently selected machine in the dialog (updates when pickMachine changes). */
  m: string;
  /** Existing workspace ID when editing; undefined when creating a new workspace. */
  workspaceId?: string;
  /** Whether the page is view-only. */
  viewOnly: boolean;
  /** Updates this section's validity and post-save commit hook. */
  onStateChange(handle: WorkspaceDialogExtensionHandle): void;
  /** Submits the enclosing WorkspaceDialog (e.g. Enter key in a section input). */
  onSubmit(): void;
  /** Dismisses the enclosing WorkspaceDialog (e.g. "Open Vault" button clicked). */
  onCancel(): void;
}

/** A form section a plugin contributes inside WorkspaceDialog. */
export interface WorkspaceDialogSectionDef {
  /** Unique section ID: <plugin> or <plugin>.<name>. */
  id: string;
  component: ComponentType<WorkspaceDialogSectionProps>;
}

/** A compact status/metadata icon + tooltip contributed to a workspace row in Sidebar. */
export interface WorkspaceIndicator {
  /** Localized tooltip and aria-label text. */
  label: string;
  icon: IconComponent;
  /** Semantic color tone styled by core `.ws-indicator` (default 'accent'). */
  tone?: 'accent' | 'muted';
}

/** Reactive workspace indicator provider contributed by a plugin. */
export interface WorkspaceIndicatorDef {
  /** Pure read of the indicator for workspace `ws` on machine `m`, or undefined. */
  get(m: string, ws: string): WorkspaceIndicator | undefined;
  /** Calls `fn` when any workspace indicator may have changed; returns unsubscribe. */
  subscribe(fn: () => void): () => void;
}

/** An active or attention-needing conversation/agent without an open pane. */
export interface UnopenedAgent {
  id: string;
  title: string;
  directory?: string;
  status: AgentStatus;
  /** Latest event sequence number, used to fingerprint attention dismissals. */
  seq?: number;
  open(): void;
  /** Marks the unopened agent seen/dismissed directly without opening a pane. */
  dismiss?(): void;
}

/** Options passed to `ViewStatusDef.seen` / `viewSeen`. */
export interface ViewSeenOptions {
  /** Explicit user click/dismiss: bypass client-side dedup cache and re-send seen. */
  force?: boolean;
}

/** Status of a plugin's panes as terminal agents have it, for dots, badges, the attention list and
 * notifications (registry.ts viewStatus; notify.ts, seen.ts). */
export interface ViewStatusDef {
  /** Status of the pane showing `view` on machine m: 'working' | 'blocked' | 'done' | 'idle', or undefined.
   * Pure: reads state only. */
  status(m: string, view: PluginView): AgentStatus | undefined;
  /** Optional fingerprint string encoding version/seq for attention dismissal tombstones.
   * Pure: reads state only. */
  fingerprint?(m: string, view: PluginView): string | undefined;
  /** Whether the pane showing `view` on machine m has an actively working,
   * waiting, or starting task whose mounted render context should be protected
   * across tab/workspace switches. Pure: reads state only. */
  isActive?(m: string, view: PluginView): boolean;
  /** Calls fn whenever a status may have changed; returns an unsubscribe. */
  subscribe(fn: () => void): () => void;
  /** The pane key (`view:<id>`) an agent notification of this plugin (the /ws agent data, which has
   * plugin-specific members such as `chat`) points to on machine m, if a pane shows it. */
  paneOf?(m: string, data: Record<string, unknown>): string | undefined;
  /** The user saw the pane (it is visible and focused while the page is visible) and its status was done. */
  seen?(m: string, view: PluginView, opts?: ViewSeenOptions): void;
  /** Conversations/agents on machine m that do not currently have an open pane. */
  unopened?(m: string): UnopenedAgent[];
  /** Opens/focuses a chat target when a notification without an open pane
   * is clicked; with o.workspace in that workspace of the layout, and with
   * o.select false in a tab behind, changing nothing shown (an agent
   * another agent started, docs/features/47). */
  openTarget?(
    target: Extract<NotificationTarget, { kind: 'chat' }>,
    o?: { workspace?: string; select?: boolean },
  ): void | Promise<string | undefined | void>;
  /** Sets the title of a chat target (a list of another plugin that names
   * the chats renames one in place); a failure is the plugin's to say. */
  renameTarget?(target: Extract<NotificationTarget, { kind: 'chat' }>, title: string): void | Promise<void>;
}

/** A followed file's state (PluginDef.followFile): there or not, its size
 * and modification time (Unix ms), and for a directory the hub watches the
 * changes it saw inside it. */
export interface FollowedState {
  exists: boolean;
  size: number;
  mtime: number;
  rev?: number;
}

export interface PluginDef {
  /** As the hub's plugin (backend/kernel/feature.ts): lower-case letters and digits. */
  id: string;
  title: MessageKey;
  description?: MessageKey;
  icon: IconComponent;
  /** The setting that turns it on and off: plugins.<id>.enabled unless
   * it has one of its own; none for parts of the app that are always on. */
  enableSetting?: string | null;
  /** Declarative lazy activation events (e.g. 'onStartupFinished',
   * 'onService:git.repo', 'onCommand:...'). */
  activationEvents?: readonly ActivationEvent[];
  /** Declared host capabilities exercised by this plugin's activate(ctx). */
  capabilities?: readonly PluginCapability[];
  /** Trust boundary for this plugin ('trusted' by default). */
  trustTier?: PluginTrustTier;
  /** First-class background overlays and modal portals rendered independently
   * of the status bar (replaces invisible statusItems components). */
  overlays?: readonly OverlayDef[];
  /** Lifecycle hook invoked by PluginHost with a capability-scoped
   * PluginContext when the plugin activates. */
  activate?(ctx: PluginContext): void | Promise<void>;
  /** Optional cleanup hook invoked when the plugin deactivates or is suspended
   * (in addition to ctx.disposables and ctx.onDeactivate). */
  deactivate?(): void;
  /** Its settings page. */
  settings?: PluginSettingsDef;
  /** Where the Plugins page lists it without a settings page of its own
   * (absent: Plugins & Tools); one with a page is listed where its page is. */
  domain?: SettingsDomainId;
  panels?: PanelDef[];
  /** Collapsible sections rendered at the bottom of the left sidebar. */
  sidebar?: SidebarSectionDef[];
  /** By kind. */
  paneViews?: Record<string, PaneViewDef>;
  /** By command id. */
  commands?: Record<string, CommandDef>;
  /** Shown in the status bar, right of the machine's line. StatusWidgetDef
   * entries can be toggled from the status bar's menu; plain components stay
   * mounted (portal dialogs, overlays). */
  statusItems?: StatusItemDef[];
  paletteItems?(): PaletteItem[];
  /** The kinds of tab it adds to the new-tab menu for machine m: any
   * number, in the order it lists them. Nothing while the plugin is off. */
  newTabItems?(m: string): NewTabItem[];
  /** A message of its hub side for machine m ("" for the hub's). */
  onMessage?(m: string, data: unknown): void;
  /** Legacy top-level /ws event types owned by this plugin (e.g. 'gui', 'bridge.*'). */
  hubEvents?: Readonly<Record<string, (msg: Record<string, unknown>) => void>>;
  /** Runs before a detached tab window closes to dock back into the main window
   * (e.g. reparenting live native WebContentsViews back to 'main'). */
  beforeDock?(m: string, leaves: readonly Leaf[]): void | Promise<void>;
  /** Claims a persisted legacy leaf kind (e.g. 'code') so core adapts it through
   * this plugin's paneViews without hardcoding the plugin ID. */
  legacyLeafKind?: LegacyLeafKind;
  /** When true, disabling this plugin with open panes shows the stronger
   * "live views will close" danger confirmation dialog (Browser, VS Code). */
  liveViews?: boolean;
  /** Context-menu entries contributed to core menus (PluginMenusDef). */
  menus?: PluginMenusDef;
  /** Synchronous web-link opener hook; returns true when the plugin handles the URL
   * (or starts an async in-app flow) and false to fall back to window.open synchronously. */
  openWebLink?(url: string, m: string, opts?: { ask?: boolean }): boolean;
  /** Standalone secondary window routes served outside <App /> (windowMode.ts). */
  standaloneRoutes?: readonly StandaloneRoute[];
  /** Form sections contributed inside WorkspaceDialog. */
  workspaceDialogSections?: WorkspaceDialogSectionDef[];
  /** Compact status/metadata indicator contributed to workspace rows in Sidebar. */
  workspaceIndicator?: WorkspaceIndicatorDef;
  /** The user made workspace ws on machine m (a new workspace, or one
   * panes or tabs moved into): what the plugin needs to know before its
   * use there (the chat plugin asks which agents m can start). */
  workspaceCreated?(m: string, ws: string): void;
  /** Buttons in terminals' panes' headers (HeaderActionDef). */
  headerActions?: HeaderActionDef[];
  /** The agent status of its panes, which the app shows and counts as it
   * does terminals' agents' (ViewStatusDef). */
  viewStatus?: ViewStatusDef;
  /** A React hook, as PaneViewDef.useGone, for a file of machine m: the
   * app's own panes that show a file (previews) mark their titles with
   * what the first plugin that is on with one says (the file explorer's);
   * with none on, nothing is marked. */
  useFileGone?(m: string, path: string): string | undefined;
  /** Follows a file of machine m for a pane that shows it (a preview of an
   * image, a PDF, a video): listener hears its state (there or not, size
   * and modification time) once known and each time it changed and
   * settled, until the returned function is called. The app's panes use
   * the first plugin that is on with one (the file explorer's); with none
   * on, they follow nothing. */
  followFile?(m: string, path: string, listener: (s: FollowedState) => void): () => void;
  /** A path of machine m that a text named (a link in a pane): when it is
   * a folder, the plugin shows it (the file explorer expands it in its
   * tree) and resolves true; false when it is no folder or its state is
   * not known, for the app to open it as a file. */
  openFolder?(m: string, path: string): Promise<boolean>;
  /** The browser plugin: opens url (machine m's loopback address through a
   * forward the pane asks the user for) in a browser pane of id o.id, in a
   * tab of workspace o.workspace, behind the tab shown unless o.select (an
   * agent's open_browser, docs/features/47). Resolves the pane's key. */
  openPage?(m: string, url: string, o: { id: string; workspace?: string; select: boolean }): Promise<string | undefined>;
}
