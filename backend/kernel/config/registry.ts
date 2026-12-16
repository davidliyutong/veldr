// What the hub registers in its settings and keybindings, written for the
// clients that need it before or without a hub (spec/generated/registry.json):
//
//   - "settings": each setting's default, which the web UI uses until the
//     hub's values arrive;
//   - "commands" and "keybindings": the commands and the default bindings
//     of each platform, which the web UI and the desktop app's shell use
//     until they have read the hub's;
//   - "i18n": the translation keys the web UI needs for the settings and
//     commands it shows; its tests fail when it lacks one;
//   - "settingHints": what the UIs need to render a setting beyond its
//     default (its requirements, vocabulary, control…, settings/define.ts),
//     and "sections": each section's place in the navigation (its domain
//     and order), which the web UI uses with a hub of an earlier release
//     that does not send them;
//   - "agents": the kinds of coding agents (shared/agents), which the web
//     UI starts, resumes and shows the conversations of.
//
// It also writes the tables of every setting and of every command with its
// default keys into docs/reference.md, between the markers there.
//
// The hub's input is the features the host composes (registryInput of
// hosts/common/compose.ts describedFeatures): scripts/registry.ts writes the
// files, or with --check only compares them (pnpm registry, make tokens).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as agentkinds from '#shared/agents/kinds.ts';
import { COMMANDS, Keybindings, SECTIONS, type Command, type Platform } from './keybindings/index.ts';
import { REMOTE } from './remote.ts';
import { DOMAINS, domainOf, hintsOf, Settings, type Def, type Module } from './settings/index.ts';
import { toggles, type Switchable } from './toggles.ts';
import { UI } from './ui/index.ts';

/** What hubModules reads of a feature (FeatureDef's members). */
export type FeatureSettings = Switchable & { settings?: Module };

/** The settings modules of the hub: the user interface's, the switches
 * of the features that can be turned off, the features' own modules, in
 * the order the host composes the features (hosts/common/compose.ts
 * hubFeatures), which is the order the UIs list them in, and the hub's
 * remote publishing (remote.ts). */
export function hubModules(features: readonly FeatureSettings[]): Module[] {
  return [UI, toggles(features), ...features.flatMap((f) => (f.settings ? [f.settings] : [])), REMOTE];
}

export interface RegistryInput {
  modules: readonly Module[];
  commands: readonly Command[];
  agents: readonly agentkinds.Kind[];
}

/** The registry's input of a hub of features: their settings, every
 * command, every kind of coding agent. */
export const registryInput = (features: readonly FeatureSettings[]): RegistryInput => ({
  modules: hubModules(features),
  commands: COMMANDS,
  agents: agentkinds.all(),
});

const sorted = (list: Iterable<string>) => [...new Set(list)].sort();

/** A setting's label key: its own, or its family's for a member of one
 * (chat.permissionMode.claude: settings.chat.permissionMode.$agent, said
 * with the agent's name). */
export function labelKey(d: Pick<Def, 'key' | 'entity'>): string {
  if (!d.entity) return `settings.${d.key}`;
  const family = d.key.slice(0, -d.entity.id.length - 1);
  return `settings.${family}.$` + d.entity.kind;
}

/** The translation keys of the UI: every section in use, group, setting
 * label and enum option (its vocabulary's word; an option following
 * another setting is said with that setting's value), and every command
 * with its section. */
export function translationKeys(i: RegistryInput): string[] {
  const settings = new Settings('', { modules: i.modules });
  const defs = settings.defs();
  const used = new Set(defs.map((d) => d.section));
  return sorted([
    ...defs.flatMap((d) => [
      labelKey(d),
      ...(d.group ? [`settings.group.${d.group}`] : []),
      ...(d.enum ?? [])
        .filter((o) => !(o === 'inherit' && d.inheritsFrom))
        .map((o) => (d.vocab ? `vocab.${d.vocab}.${o}` : `${labelKey(d)}.${o}`)),
    ]),
    ...settings
      .sections()
      .filter((s) => used.has(s.id))
      .map((s) => `settings.section.${s.id}`),
    ...SECTIONS.map((s) => `command.section.${s.id}`),
    ...i.commands.map((c) => `command.${c.id}`),
  ]);
}

function registryDocument(i: RegistryInput) {
  const settings = new Settings('', { modules: i.modules });
  const keys = new Keybindings('', { commands: i.commands });
  const settingKeys = sorted(settings.defs().map((d) => d.key));
  const doc = {
    agents: i.agents,
    commands: keys.commands(),
    i18n: translationKeys(i),
    keybindings: keys.allDefaults(),
    sections: Object.fromEntries(
      [...settings.sections()].sort((a, b) => (a.id < b.id ? -1 : 1)).map((s) => [s.id, { domain: domainOf(s), order: s.order }]),
    ),
    settingHints: Object.fromEntries(
      settingKeys.flatMap((k) => {
        const h = hintsOf(settings.lookup(k)!);
        return Object.keys(h).length ? [[k, h]] : [];
      }),
    ),
    settingOwners: Object.fromEntries(settingKeys.map((k) => [k, settings.lookup(k)!.owner])),
    settings: Object.fromEntries(settingKeys.map((k) => [k, settings.lookup(k)!.default])),
  };
  return doc;
}

const serialize = (doc: unknown) => JSON.stringify(doc, null, 2) + '\n';

export function buildRegistry(i: RegistryInput): string {
  return serialize(registryDocument(i));
}

/** The values a setting takes, for the reference. */
function values(d: Def): string {
  switch (d.type) {
    case 'enum':
      return (d.enum ?? []).map((e) => `\`${e}\``).join(', ');
    case 'number': {
      const kind = d.integer ? 'integer' : 'number';
      return d.min !== undefined && d.max !== undefined ? `${kind}, ${d.min}–${d.max}` : kind;
    }
    case 'color':
      return 'color `#rrggbb`';
    case 'list': {
      const item = d.item === 'color' ? 'colors' : 'strings';
      return d.length ? `${d.length} ${item}` : `list of ${item}`;
    }
    case 'bool':
      return '`true`, `false`';
    case 'string':
      return d.multiline ? 'string, several lines' : 'string';
  }
  return d.type;
}

/** A setting's default as JSON; a palette is named by its length. */
function defaultOf(d: Def): string {
  if (Array.isArray(d.default) && d.item === 'color' && d.default.length > 4) return `${d.default.length} colors of \`spec/tokens.json\``;
  return `\`${JSON.stringify(d.default)}\``;
}

const SCOPES = { app: '–', machine: 'per machine', 'remote-machine': 'per remote machine' } as const;
const OWNERS = { ui: '`ui`', backend: '`backend`' } as const;

/** Every setting, in the order of the settings' navigation: by the
 * domain of its section, the section's order, its own. */
export function settingsTable(modules: readonly Module[]): string {
  const settings = new Settings('', { modules });
  const rank = new Map(settings.sections().map((s) => [s.id, DOMAINS.indexOf(domainOf(s)) * 1e6 + s.order]));
  const defs = [...settings.defs()].sort((a, b) => rank.get(a.section)! - rank.get(b.section)! || a.order - b.order);
  const rows = defs.map(
    (d) =>
      `| \`${d.key}\` | ${values(d)} | ${defaultOf(d)} | ${d.flag ? `\`--${d.flag}\`` : '–'} | ${SCOPES[d.scope]} | ${OWNERS[d.owner]} |\n`,
  );
  return '| Setting | Values | Default | Flag | Scope | Owner |\n| --- | --- | --- | --- | --- | --- |\n' + rows.join('');
}

/** Every command with its default keys per platform. */
export function commandsTable(commands: readonly Command[] = COMMANDS): string {
  const keys = new Keybindings('', { commands });
  const defaults = keys.allDefaults();
  const platforms: readonly Platform[] = ['mac', 'windows', 'linux'];
  const head = `| Command | When | ${platforms.map((p) => `\`${p}\``).join(' | ')} |\n| --- | --- |${' --- |'.repeat(platforms.length)}\n`;
  const rows = keys.commands().map((c) => {
    const cells = platforms.map((p) => {
      const bound = defaults[p].filter((r) => r.command === c.id).map((r) => `\`${r.key}\``);
      return bound.length ? bound.join(', ') : '–';
    });
    return `| \`${c.id}\` | \`${c.when}\` | ${cells.join(' | ')} |\n`;
  });
  return head + rows.join('');
}

const markers = (name: string) => [`<!-- make tokens: ${name} -->`, `<!-- end of make tokens: ${name} -->`] as const;

/** doc (docs/reference.md) with each generated table between its markers. */
export function fillReference(doc: string, i: RegistryInput): string {
  for (const [name, table] of [
    ['settings', settingsTable(i.modules)],
    ['commands', commandsTable(i.commands)],
  ] as const) {
    const [begin, end] = markers(name);
    const a = doc.indexOf(begin);
    const b = doc.indexOf(end);
    if (a < 0 || b < a) throw new Error(`docs/reference.md: markers ${JSON.stringify(begin)} and ${JSON.stringify(end)} missing`);
    doc = doc.slice(0, a + begin.length) + '\n\n' + table + '\n' + doc.slice(b);
  }
  return doc;
}

/** Writes (or with check, only compares) the registry and the reference
 * of i under root; returns the files that were stale. */
export function updateRegistry(root: string, i: RegistryInput, check = false): string[] {
  const stale: string[] = [];
  const update = (rel: string, want: string) => {
    const path = join(root, rel);
    let old: string | undefined;
    try {
      old = readFileSync(path, 'utf8');
    } catch {
      // missing
    }
    if (old === want) return;
    stale.push(rel);
    if (check) return;
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, want);
  };
  const doc = registryDocument(i);
  update('spec/generated/registry.json', serialize(doc));
  // Shared inputs must not depend on the desktop's commands or plugin catalogs.
  const settings = Object.fromEntries(Object.entries(doc.settings).filter(([key]) => key.startsWith('terminal.')));
  update('spec/generated/session.json', serialize({ agents: doc.agents, settings }));
  update('docs/reference.md', fillReference(readFileSync(join(root, 'docs/reference.md'), 'utf8'), i));
  return stale;
}
