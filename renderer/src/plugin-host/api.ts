// The web UI's side of plugins: features built into the app that add
// panels (to a sidebar or the dock), kinds of panes, commands, status bar items,
// palette items and handlers of their messages from the hub (/ws
// plugin {plugin, m, data}). See docs/features/27-plugins.md.
import type { ComponentType, ReactNode } from 'react';
import type { MenuEntry } from '@workspace/ui/contextMenu';
import type { EditorPreview } from '../editor/preview';
import type { SelectionTarget } from '../editor/selection';
import type { MessageKey } from '../i18n';
import type { AgentStatus } from '../lib/machine';
import type { SettingDef, SettingValue } from '../core/settings';
import type { NotificationTarget } from '../host';
import type { ObjectKind, ObjectRef, ObjectRefOf } from '@workspace/ui/objects';
import type { PluginView, TerminalLeaf } from '../core/layout';
import type { DisabledReason } from '@workspace/ui/disabled';
import type { StandaloneRoute } from '../platform/windowMode';
import type { PanelPlace } from '../state/store';
import type { ActivationEvent, OverlayDef, PluginContext } from './platform';

export type { ActivationEvent, OverlayDef, PluginContext };

/** An icon: lucide's, or one drawn the same way. */
export type IconComponent = ComponentType<{ className?: string }>;

/** A colored indicator shown on a plugin pane's tab header (e.g. browser profile color). */
export interface TabIndicator {
  color: string;
  title?: string;
}

/** A panel of the right sidebar. */
export interface PanelDef {
  /** Lowercase extensions offering this panel alongside the regular editor. */
  editorExtensions?: readonly string[];
  /** Unique among all panels: <plugin> or <plugin>.<name>. */
  id: string;
  title: MessageKey;
  icon: IconComponent;
  component: ComponentType;
  /** The command that shows it (declared in backend/kernel/config/keybindings). */
  command?: string;
  /** Where the user may place it: the right sidebar and the dock unless it
   * says. 'left' is a section of the left sidebar under the machines, which
   * a panel opts into (Web Apps' one place). */
  places?: readonly PanelPlace[];
  /** Where it is until the user moves it: one of places ('right' when
   * allowed, else the first, by default). */
  defaultPlace?: PanelPlace;
  /** Whether this window can show it (Web Apps: the desktop app's only);
   * one that cannot is on no rail, dock or sidebar. A layout's pane may
   * still name it: its body says it is not available here. */
  available?(): boolean;
  /** Its header's actions, after its title: in the right sidebar and in
   * its pane's header when it is a pane. Actions that act on what its body
   * holds (a selection, a query, the tab shown) the body draws with
   * PanelActions (packages/ui/src/ui) into the same place, after these. */
  actions?: ComponentType;
  /** Whether the panel stays mounted (hidden/inert) when closed or while
   * another panel is shown in the same place, so returning to it is instant.
   * Panels that opt in should gate polling, watches, timers and find targets
   * on `usePanelShown()` from `@workspace/ui`. */
  keepMounted?: boolean;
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
  /** Editable document shown even when its component is not mounted. */
  doc?(m: string, view: PluginView): string | undefined;
  moved?(view: PluginView, to: string, relocate: (path: string) => string): Record<string, unknown> | undefined;
  icon: IconComponent;
  /** An icon chosen for this pane's view (e.g. a chat's agent brand mark);
   * falls back to `icon` when omitted or returning undefined. The same
   * component each time for the same icon: the app compares them to know
   * when to draw it again. */
  iconFor?(m: string, view: PluginView): IconComponent | undefined;
  /** The pane's title, for its header and tab. */
  title(m: string, view: PluginView): string;
  /** Optional long title for tooltips and the status bar when different from
   * `title` (e.g. VS Code shows folder name in the tab and "VS Code · ~/dir"
   * in the tooltip and status bar). */
  aboutTitle?(m: string, view: PluginView): string;
  /** A path the pane is about (header, status bar), if any. */
  path?(m: string, view: PluginView): string | undefined;
  /** The directory new terminals beside it start in. */
  directory?(m: string, view: PluginView): string | undefined;
  /** Whether the pane is a preview, which the next one replaces (its title
   * is in italics, as VS Code's preview editors). */
  preview?(m: string, view: PluginView): boolean;
  /** Whether unpinned preview path transitions record on the window's single
   * pane-history stack and restore by rewriting `path` (clearing line/col/
   * reveal). Leave unset for views whose identity depends on extra fields
   * besides `path` (e.g. a diff's mode/rev/repo). */
  pathHistory?: boolean;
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
  /** Optional focus handler invoked by PluginPane when focusing this pane
   * (e.g. forwarding keyboard focus to a native WebContentsView or iframe). */
  focus?(m: string, pane: string, view: PluginView): void;
  component: ComponentType<PaneViewProps>;
}

/** The objects a command is given to act on (objects.ts). */
export type CommandTargets = readonly ObjectRef[];

/** Whether a command takes these targets: one or more, each of a kind it
 * acts on, and several only when it acts on several at once. */
export function takesTargets(def: CommandDef | undefined, targets: CommandTargets): boolean {
  if (!def?.targets || !targets.length || (targets.length > 1 && !def.multiple)) return false;
  return targets.every((r) => def.targets!.includes(r.kind));
}

/** How a command was started, besides its targets. */
export interface RunOptions {
  /** The user held its menu item, which said what ends (MenuItem.hold): the
   * guard is answered and the command asks no more about it (actions/
   * context.ts CloseOptions). */
  held?: boolean;
  /** Where what it asks for opens (a name in a quick input): under the
   * control it was started from (its menu's button, its row). Absent (a
   * key, the palette, the application menu) it asks at the top of the
   * window, where the palette was. */
  anchor?: Element | { x: number; y: number };
}

/** What runs a command declared in backend/kernel/config/keybindings, and
 * how menus, the palette and the application menu show it. Called without
 * targets (its key, the palette, the application menu) it acts on what is
 * focused or shown, as it always has; called with targets (a menu's object,
 * a selection) on those, of the kinds it declares. keymap.ts refuses
 * targets of other kinds before any member sees them. */
export interface CommandDef {
  /** Whether to list this command in keyboard settings on this host. */
  shown?(): boolean;
  /** The kinds of object it acts on when given them; none: it takes none. */
  targets?: readonly ObjectKind[];
  /** It acts on several targets at once (closing tabs); else on one. */
  multiple?: boolean;
  /** Whether it can run now, on the targets when given. */
  enabled?(targets?: CommandTargets): boolean;
  /** Shown on the disabled menu item when enabled() returns false. */
  disabledReason?(targets?: CommandTargets): DisabledReason | undefined;
  run(targets?: CommandTargets, opts?: RunOptions): void;
  /** The objects its key acts on now (the focused pane, the tab shown), so
   * a menu item for other objects shows no key; [] when its key acts on no
   * object of its kinds. Absent: its key is shown with any targets. */
  keyTargets?(): CommandTargets | undefined;
  /** What a pointer holds its menu item for (MenuItem.hold): the text that
   * says what ends, undefined when nothing does. Held, it runs with `held`. */
  hold?(targets?: CommandTargets): string | undefined;
  /** A command that acts with one of several (an agent to hand to): its
   * menu items open these beside themselves, while its run (a key, the
   * palette) asks for one in a list. */
  submenu?(targets?: CommandTargets): MenuEntry[];
  /** It ends or removes something: its items are drawn as dangerous. */
  danger?: boolean;
  /** Its icon in menus. */
  icon?: IconComponent;
  /** Its name in the page (menus, the palette, the shortcuts) when it is
   * not command.<id>; the application menu, drawn by the shell from its
   * own strings, names it by command.<id> still. */
  label?: MessageKey;
  /** Its name on several targets, counting them as {n} (Close 3 Tabs): the
   * menu of a selection, its bar and the palette over it name it so. */
  labelMany?: MessageKey;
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
  /** The machine whose scope is shown;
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
  /** The reason shown when the setting is disabled. */
  disabledReason?: DisabledReason;
  onChange(v: SettingValue): void;
}

/** A searchable item presented by the page outside the standard setting rows. */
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
  /** Where the extra appears. Defaults to the user scope. */
  extraScope?: 'user' | 'both' | 'machine' | 'remote-machine';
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
  /** Internal settings families, including keys from newer hubs. */
  hiddenPrefixes?: readonly string[];
  /** Controls of its own for some of its settings, by key, in place of
   * the dialog's control of their type (in the user's scope). */
  controls?: Record<string, ComponentType<SettingControlProps>>;
  items?: readonly SettingsItem[];
}

/** A kind of tab a plugin offers in the tab bar's new-tab menu, after
 * Terminal; each plugin's items follow each other, with a separator between
 * plugins. */
export interface NewTabItem {
  id: string;
  title: MessageKey;
  /** Shown in place of title's message when the item is the user's (a Web
   * App's name) or a name of its own (an agent's). */
  label?: string;
  icon: IconComponent;
  /** A kind of tab (a browser, a task manager): one row of tiles with the
   * Terminal at the menu's top. The others (a chat's agents, the Web Apps)
   * are listed under it, a group per plugin. */
  kind?: boolean;
  /** Opens the tab on machine m, in the workspace with id `workspace`
   * (the one shown). */
  run(m: string, workspace: string): void | Promise<void>;
}

/** A visible status bar widget that users can hide or show from the status
 * bar's menu. */
export interface StatusWidgetDef {
  /** Unique widget id (e.g. "<plugin>" or "<plugin>.<name>"). */
  id: string;
  title: MessageKey;
  component: ComponentType;
  /** The setting that shows it for every client (monitor.statusBar): hidden
   * in this browser while that setting is on, its row in Settings says so
   * (localOverrides.ts). */
  setting?: string;
  /** How long it stays as the status bar narrows (higher stays longer; 20
   * by default, the bar's commands 10): the lowest fold into its "⋯". */
  priority?: number;
}

/** Props passed to a plugin overlay mounted inside a TerminalView. */
export interface TerminalOverlayProps {
  m: string;
  terminal: string;
  focused: boolean;
  shown: boolean;
}

/** An overlay a plugin contributes inside every TerminalView (e.g. the coding
 * agent's roll-down transcript preview curtain). */
export interface TerminalOverlayDef {
  /** Unique overlay id: <plugin> or <plugin>.<name>. */
  id: string;
  component: ComponentType<TerminalOverlayProps>;
}

/** What a terminal pane's header gives the buttons plugins add to it. */
export interface TerminalHeaderProps {
  m: string;
  /** The terminal's address (its pane's key). */
  terminal: string;
  leaf: TerminalLeaf;
}

/** Buttons a plugin adds to a terminal pane's header, before the pane's
 * own (PaneHeader.tsx terminalHeaderItems). The header is
 * one stop of the Tab key, its buttons reached with the arrows: they take
 * tabIndex -1. A press leaves the keyboard where it is. */
export type HeaderActionsComponent = ComponentType<TerminalHeaderProps>;

/** Descriptor form of a terminal header action allowing opt-in narrow-pane pinning
 * and stable ID matching for lazy plugins. */
export interface HeaderActionEntry {
  /** Optional unique id matched by lazyPlugin stubs. */
  id?: string;
  component: HeaderActionsComponent;
  /** How long its buttons stay as the header narrows (the kit's
   * ActionBar): higher stays longer, the lowest folding first into the
   * header's menu ("⋯"), as their buttons' names; 0 by default. The pane's
   * own buttons have 20 (split) to 40. The app's own, the most used staying
   * longest: program windows 50 (a window opened is found there), the
   * agent's preview 45 (an agent's transcript is read there while it runs),
   * dictation 35 (turned on to be used often), Continue in Chat 25 (a
   * hand-off made once), VS Code's three 5 (each has its key and menu item). */
  priority?: number;
  /** Never folds into the header's menu (the highest priority). */
  keepInNarrow?: boolean;
}

export type HeaderActionDef = HeaderActionsComponent | HeaderActionEntry;

export function isHeaderActionEntry(item: HeaderActionDef): item is HeaderActionEntry {
  return typeof item === 'object' && item !== null && 'component' in item;
}

/** How a menu that a plugin adds items to shows its object: what is not
 * the object itself (objects.ts names that), but where the menu is and how
 * its items should read. */
export interface MenuContext {
  /** The pane the menu is of, beside which what an item opens goes. */
  from?: string;
  /** The directory the object works in: a terminal's, its tab's terminal's,
   * a workspace's. */
  cwd?: string;
  /** Where in a file an item opens it. */
  line?: number;
  col?: number;
  /** Offer items for images, audio and video too (a preview of one). */
  includeMedia?: boolean;
  /** How items name the object: 'short' ("Open in VS Code"), or 'named'
   * ("Open a.ts in VS Code") where the menu is not the object's own (a
   * link in a terminal's text). */
  labelStyle?: 'short' | 'named';
  /** A machine's name as shown, and whether it is connected (a machine's menu). */
  label?: string;
  ready?: boolean;
}

/** A plugin's items in the menus of objects of a kind (a file's, a
 * terminal's, a machine's), by kind; registry.ts pluginMenuEntries calls
 * them, kept apart by kind, wherever the kernel draws such a menu:
 * - file, dir: a path's (previews, links, transcripts, the explorer);
 * - terminal: a terminal's pane;
 * - tab: a tab's (ctx.cwd while it shows a terminal);
 * - workspace: a workspace's (ctx.cwd its directory);
 * - machine: a machine's in the sidebar (ctx.label, ctx.ready). */
export type PluginMenusDef = {
  [K in ObjectKind]?: (ref: ObjectRefOf<K>, ctx: MenuContext) => MenuEntry[];
};

/** What an object gives a coding agent it is handed to (Hand to Agent and
 * the context basket, docs/features/07-agent-native-workflow.md): Markdown
 * about it, or a file or folder of the agent's machine, which a chat
 * attaches as its composer attaches one. */
export interface HandPart {
  text?: string;
  file?: { path: string; isDir?: boolean };
}

/** What reading an object's context is given. */
export interface HandReadOptions {
  /** The machine the agent runs on: what is of another machine says so,
   * and a file there is read rather than named. */
  target: string;
  signal: AbortSignal;
}

/** A plugin's context of the objects of a kind. */
export interface AgentContextKind<K extends ObjectKind> {
  /** What the object gives, read when it is handed (it may have changed
   * since it was picked); undefined when it is no more. Rejects with an
   * Error that says why it could not be read. */
  read(ref: ObjectRefOf<K>, o: HandReadOptions): Promise<HandPart | undefined>;
  /** Its name in a list of what is to be handed (the basket's rows), from
   * what the page has at hand; undefined: its fields name it. */
  label?(ref: ObjectRefOf<K>): string | undefined;
}

/** A plugin's context of objects, by kind (PluginDef.agentContext). */
export type AgentContextDef = { [K in ObjectKind]?: AgentContextKind<K> };

/** What is handed to an agent: Markdown, and files and folders of its
 * machine. */
export interface HandContext {
  text: string;
  files: readonly { path: string; isDir?: boolean }[];
}

/** An agent that takes what is handed to it as a draft the user sends
 * (a chat's composer), or one that starts with it. */
export interface HandTarget {
  /** Unique among its plugin's targets. */
  id: string;
  m: string;
  label: string;
  /** More words about it (its agent, its folder), which a list's filter
   * also matches. */
  detail?: string;
  icon?: IconComponent;
  /** Puts the context in its composer, unsent, and shows it there; rejects
   * with an Error that says why it could not (without words when it said
   * so itself). */
  take(context: HandContext, current?: () => boolean): Promise<void>;
  /** Recheck the destination while other providers prepare their parts. */
  current?(): boolean;
}

/** The agents of a plugin that take context (PluginDef.agentTargets). */
export interface AgentTargetsDef {
  /** Those at work now, the ones in panes first. */
  list(): HandTarget[];
  /** Those it can start on machine m, in dir when given (a new chat with
   * each agent the machine offers), the context their first draft. */
  start?(m: string, dir: string | undefined): HandTarget[];
}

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

export interface PluginDef {
  /** Supports agent models from a machine's own environment. */
  machineModels?: boolean;
  /** Supplies a transcript preview in terminal panes. */
  terminalPreview?: boolean;
  /** Document renderers for the focused file. Heavy bodies can be lazy. */
  editorPreviews?: readonly EditorPreview[];
  /** Lower-case letters and digits, as in the manifest. */
  id: string;
  title: MessageKey;
  description?: MessageKey;
  icon: IconComponent;
  /** The setting that turns it on and off: plugins.<id>.enabled unless
   * it has one of its own; none for parts of the app that are always on. */
  enableSetting?: string | null;
  activationEvents?: readonly ActivationEvent[];
  /** First-class background overlays and modal portals rendered independently
   * of the status bar. */
  overlays?: readonly OverlayDef[];
  /** Overlays mounted inside every TerminalView (e.g. agent preview curtain). */
  terminalOverlays?: readonly TerminalOverlayDef[];
  /** The context and its resources belong to this activation. */
  activate?(ctx: PluginContext): void | Promise<void>;
  /** Optional cleanup hook invoked when the plugin deactivates or is suspended
   * (in addition to ctx.disposables and ctx.onDeactivate). */
  deactivate?(): void;
  /** Its settings page. */
  settings?: PluginSettingsDef;
  /** A menu may request the editor's bounded selection while its registration is live. */
  selectionMenu?(capture: () => SelectionTarget | undefined): MenuEntry[];
  panels?: PanelDef[];
  /** By kind; `panel` is the core's (a panel shown as a pane). */
  paneViews?: Record<string, PaneViewDef>;
  /** By command id. */
  commands?: Record<string, CommandDef>;
  /** Visible widgets. Background components belong in overlays. */
  statusItems?: readonly StatusWidgetDef[];
  paletteItems?(): PaletteItem[];
  /** The kinds of tab it adds to the new-tab menu for machine m: any
   * number, in the order it lists them. Nothing while the plugin is off. */
  newTabItems?(m: string, currentWorkspace?: () => boolean): NewTabItem[];
  /** A message of its hub side for machine m ("" for the hub's). */
  onMessage?(m: string, data: unknown): void;
  /** Reconcile from the authoritative snapshot after lazy event queue overflow. */
  onMessageGap?(): void;
  /** Legacy top-level /ws event types owned by this plugin (e.g. 'gui', 'bridge.*'). */
  hubEvents?: Readonly<Record<string, (msg: Record<string, unknown>) => void>>;
  /** Claims a persisted legacy leaf kind (e.g. 'code') so core adapts it through
   * this plugin's paneViews without hardcoding the plugin ID. */
  legacyLeafKind?: LegacyLeafKind;
  /** When true, disabling this plugin with open panes shows the stronger
   * "live views will close" danger confirmation dialog (Browser, VS Code). */
  liveViews?: boolean;
  /** Consequences outside this window, requiring confirmation even with no local pane. */
  releaseNotice?: MessageKey;
  /** Its items in the kernel's menus of objects, by the objects' kind
   * (PluginMenusDef). */
  menus?: PluginMenusDef;
  /** What the objects of its kinds give an agent they are handed to
   * (AgentContextDef). */
  agentContext?: AgentContextDef;
  /** Its agents that take what is handed to them (AgentTargetsDef). */
  agentTargets?: AgentTargetsDef;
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
  /** The browser plugin: opens url (machine m's loopback address through a
   * forward the pane asks the user for) in a browser pane of id o.id, in a
   * tab of workspace o.workspace, behind the tab shown unless o.select (an
   * agent's open_browser, docs/features/47). Resolves the pane's key. */
  openPage?(m: string, url: string, o: { id: string; workspace?: string; select: boolean }): Promise<string | undefined>;
}
