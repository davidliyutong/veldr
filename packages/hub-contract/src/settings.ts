/** The type of a setting's value, as the API lists it. */
export type SettingType = 'bool' | 'number' | 'string' | 'enum' | 'color' | 'list';

/** Which machines may have their own value: none (app), any, or those
 * other than the hub's host. */
export type Scope = 'app' | 'machine' | 'remote-machine';

/** Which half of the hub owns a setting: the local UI side (stays on the
 * client's host, must have scope 'app') or the backend (shared by every
 * client of that backend, may vary per machine). */
export type SettingPlacement = { owner: 'ui'; scope?: 'app' } | { owner: 'backend'; scope?: Scope };
export type SettingOwner = SettingPlacement['owner'];
export type SettingTarget = Required<SettingPlacement>;

export type SettingValue = boolean | number | string | string[];

/** When a change applies, when not at once: the UIs say so beside it
 * ('reload': a change reloads the window, which reads it only when it
 * starts). */
export type Effect = 'reload' | 'newTerminals' | 'newPanes' | 'newChats' | 'reconnect' | 'restart' | 'coreStart';

/** A setting matters only while another one has one of values (canonical
 * form): the UIs grey it out and say which. */
export interface Requirement {
  key: string;
  values: readonly SettingValue[];
}

/** The member of a family a setting is about (chat.permissionMode.claude is
 * about the agent claude): its key is the family's key, a dot and id. */
export interface Entity {
  kind: 'agent' | 'usageProvider';
  id: string;
}

/** How an enum is chosen: its few values side by side, or from a list. */
export type Control = 'segmented' | 'select';

export interface SettingFields<T extends SettingValue = SettingValue> {
  readonly type: SettingType;
  readonly default: T;
  readonly section: string;
  readonly order: number;
  readonly group?: string;
  readonly flag?: string;
  /** The values of an enum. */
  readonly enum?: readonly string[];
  /** A number's bounds (absent: unbounded); integer refuses fractions;
   * step is what the UIs' stepper adds (absent: 1). */
  readonly min?: number;
  readonly max?: number;
  readonly integer?: boolean;
  readonly step?: number;
  /** A number setting its value may not exceed. */
  readonly atMost?: string;
  /** A list's items; length the number it must have (absent: up to
   * MAX_ITEMS); options the strings the UIs offer, others can be added. */
  readonly item?: 'string' | 'color';
  readonly length?: number;
  readonly options?: readonly string[];
  /** A string of several lines (the UIs edit it in a text area). */
  readonly multiline?: boolean;
  readonly requires?: readonly Requirement[];
  readonly effect?: Effect;
  readonly advanced?: boolean;
  readonly entity?: Entity;
  /** An enum's vocabulary: settings of the same values share their words
   * (vocab.<vocab>.<value>) and their control. */
  readonly vocab?: string;
  /** An enum's control, when its vocabulary does not decide it. */
  readonly control?: Control;
  /** Its set of options grows (a language, a font, a provider, values that
   * come from data): an enum, or a string the UIs offer a list for. The UIs
   * choose it from a list, never side by side, however few it has today,
   * so adding one never changes its control; a growing setting may not be
   * segmented (definitions refuses it). */
  readonly growing?: boolean;
  /** The setting an enum's "inherit" value follows (the UIs show what it
   * resolves to). */
  readonly inheritsFrom?: string;
  /** What other settings an enum's values need ("full" needs
   * chat.allowFullAccess): the UIs disable such a value and say why. */
  readonly optionRequires?: Readonly<Record<string, readonly Requirement[]>>;
}

export type SettingDefinition = SettingFields & Readonly<SettingTarget> & { readonly key: string };

/** Registry hints can fill in presentation details, never scope or ownership. */
export type SettingHints = Pick<
  SettingFields,
  'requires' | 'effect' | 'advanced' | 'entity' | 'vocab' | 'control' | 'growing' | 'inheritsFrom' | 'optionRequires' | 'atMost'
>;

/** The areas the UIs' navigation gathers the settings' pages in, in their
 * order: General & Appearance, Terminal, AI & Agents, Plugins & Tools,
 * Remote Access & Security, System & Maintenance. */
export const DOMAINS = ['general', 'terminal', 'ai', 'plugins', 'remote', 'system'] as const;
export type Domain = (typeof DOMAINS)[number];

/** A group of settings in the UIs, a page of their navigation: in its
 * domain, by order (the UIs' own pages, such as the keyboard shortcuts,
 * take their places among them). A feature's section names its feature
 * (plugin): the UIs say when it is off. */
export interface Section {
  id: string;
  order: number;
  /** Absent: plugins for a feature's section, general otherwise
   * (domainOf). */
  domain?: Domain;
  plugin?: string;
}

/** The domain a section's page is in. */
export const domainOf = (s: Pick<Section, 'domain' | 'plugin'>): Domain => s.domain ?? (s.plugin ? 'plugins' : 'general');

/** Where a setting's current value comes from. */
export type Source = 'default' | 'global' | 'machine' | 'flag';

/** A setting's state for the API: its global value and source, machines'
 * own values, and whether a flag fixes it. */
export interface SettingState {
  value: SettingValue;
  source: Source;
  machines?: Record<string, SettingValue>;
  locked?: boolean;
}

/** Mutations are scoped to the definitions read from this owner. */
export const DEFS_HEADER = 'X-Settings-Defs-Rev';
