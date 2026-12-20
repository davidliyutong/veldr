// @state keybinding-rules | Hub namespace and keybindings file | hand edit or rule replacement | retain the last good bindings on read failure | publish changes after a successful save or reload | Ordered rules and the current command catalog
// @state-input host-file-versions | A changed rule list invalidates an edit prepared from the previous one
// The one keybinding system of every client (web UI, desktop app), modeled
// on VS Code's: commands with default keys per platform (commands.ts), and
// a hand-editable JSONC file of the user's rules ({key, command, when};
// command "-<id>" removes a binding) on the hub host. The hub serves the
// effective bindings of every platform and their conflicts (GET
// /api/ui/keybindings); the clients only match keys. See
// docs/features/04-layout-and-keyboard.md.
import { getNodeValue } from 'jsonc-parser';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { watchFile } from '#shared/host/userfile.ts';
import { ConfigFail, detailed, saveFailed } from '../fail.ts';
import { insertValue, parseText, removeValue, UserFile } from '../jsonc.ts';
import {
  assembleSections,
  validateShortcuts,
  type Section,
  type Shortcut,
  commandId,
  validateCommands,
  conflicts,
  platformBindings,
  type Rule,
  type Conflict,
} from './core.ts';
import { isDeepStrictEqual } from 'node:util';
import { packagedSections, packagedOwners, builtinSections, builtinCommands } from './builtins.ts';
import { PLATFORMS, WHENS, type Command, type Platform, type When } from './commands.ts';
import { gestureOf, normalize } from './keys.ts';

export { conflicts, type Conflict, type Rule } from './core.ts';

/** Something wrong in the user's file: an entry that is not a valid rule
 * ("invalid"), a command no version of the hub has ("unknown"), a modifier
 * gesture for a command not held down ("gesture"), or a file that is not a
 * JSON array ("parse", index -1). */
export interface Problem {
  index: number;
  code: string;
  detail?: string;
}

/** A command as the API lists it. */
export interface CommandJSON {
  id: string;
  installed?: true;
  section: string;
  when: When;
  /** Its keys may be modifier gestures (Command.gestures). */
  gestures?: true;
}

/** The user's rules and what follows from them on every platform: what the
 * API returns and pushes after each change. */
export interface State {
  /** The file's entries as written, unknown and invalid ones included. */
  user: unknown[];
  revision: string;
  effective: Record<Platform, Rule[]>;
  conflicts: Record<Platform, Conflict[]>;
  problems: Problem[];
}

export interface KeybindingsOptions {
  commands?: readonly Command[];
  packages?: boolean;
  /** How often watch looks at the file. */
  pollMs?: number;
}

/** Bounds the user's rules. */
export const MAX_RULES = 1000;
const MAX_BYTES = 256 << 10;

// Comments and formatting belong to the latest JSONC text. The editor
// replaces the entire ordered array, including fields it cannot interpret.
const revisionOf = (user: readonly unknown[]) => createHash('sha256').update(JSON.stringify(user)).digest('hex');

/** The platforms as the API's objects list them (sorted). */
const SORTED_PLATFORMS = [...PLATFORMS].sort();

// An entry of the file: its members, null as none; others are kept but
// mean nothing.
const entry = z
  .object(
    {
      key: z.string().nullish(),
      command: z.string().nullish(),
      when: z.string().nullish(),
    },
    { error: 'not a rule object' },
  )
  .nullable();

/** Reads one entry of the file, its key normalized; throws an Error that
 * says why it is not a rule. */
function parseRule(raw: unknown): Rule {
  const r = entry.safeParse(raw);
  if (!r.success) throw new Error('not a rule object');
  const key = r.data?.key ?? '';
  const command = r.data?.command ?? '';
  const when = r.data?.when ?? '';
  if (!commandId.test(command)) throw new Error(`invalid command ${JSON.stringify(command)}`);
  if (when && !(WHENS as readonly string[]).includes(when)) throw new Error(`invalid when ${JSON.stringify(when)}`);
  // An empty key with "-<id>" removes every binding of the command.
  const rule: Rule = { key: !key && command.startsWith('-') ? '' : normalize(key), command };
  if (when) rule.when = when as When;
  return rule;
}

/** Holds the commands and the user's rules. */
export class Keybindings {
  readonly #base: readonly Shortcut[];
  readonly #sections: readonly Section[];
  #activeSections: readonly Section[];
  #installed: ReadonlySet<string> = new Set();
  get sections() {
    return this.#activeSections;
  }
  #byId: ReadonlyMap<string, Command>;
  readonly #file: UserFile;
  readonly #pollMs: number;
  readonly #subs = new Set<(commands?: CommandJSON[]) => void>();
  // The file's text and entries as last read or written.
  #text = '';
  #user: unknown[] = [];
  #revision = revisionOf(this.#user);
  #rules: Rule[] = []; // the entries that apply, in order
  #problems: Problem[] = [];
  // Set while the file is not a JSON array: the rules stay as they were and
  // nothing is written over it.
  #broken = false;
  // Cached derived views for GET /api/ui/keybindings (read by both the desktop
  // shell and the UI at startup); cleared whenever the user's rules change.
  #allDefaults?: Record<Platform, Rule[]>;
  #cachedState?: State;

  /** A store of the commands' bindings with the user's rules saved in
   * path ("" keeps them in memory). Invalid commands and default keys
   * throw: they are programming errors. */
  constructor(path = '', o: KeybindingsOptions = {}) {
    this.#base = o.packages ? builtinCommands.filter((c) => !packagedOwners.has(c.owner)) : builtinCommands;
    this.#sections = o.packages ? builtinSections.filter((s) => !packagedSections.has(s.id)) : builtinSections;
    this.#activeSections = assembleSections(this.#sections);
    this.#file = new UserFile(path);
    this.#pollMs = o.pollMs ?? 2000;
    this.#byId = o.commands ? validateCommands(o.commands) : validateShortcuts(this.#base, this.sections);
  }

  /** The keybindings file ("" in memory). */
  get path(): string {
    return this.#file.path;
  }

  /** Reads the file (a missing one has no rules); throws when it cannot be
   * read. */
  load(): void {
    if (this.path) this.#read();
  }

  /** Reads the file again if someone changed it since it was last read or
   * written, and notifies the subscribers. */
  reload(): void {
    if (!this.#file.changed()) return;
    try {
      this.#read();
    } catch {
      return;
    }
    this.#notify();
  }

  /** Reloads the file when it is edited by hand, watching its directory until
   * signal aborts (falling back to polling every pollMs / everyMs only when
   * filesystem watching is unavailable). */
  watch(signal: AbortSignal, everyMs = this.#pollMs): Promise<void> {
    return watchFile(signal, this.path, () => this.reload(), { fallbackPollMs: everyMs });
  }

  /** Validates and saves the user's rules (JSON values), replacing them.
   * Entries naming commands this version does not have are kept (another
   * version may); entries that are not rules are refused. Throws a Fail:
   * invalid, file, conflict, save. */
  setUser(user: readonly unknown[], expectedRevision: string): void {
    if (user.length > MAX_RULES) throw detailed('invalid', 400, `invalid keybindings: more than ${MAX_RULES} rules`);
    user.forEach((raw, i) => {
      let r: Rule;
      try {
        r = parseRule(raw);
      } catch (e) {
        throw detailed('invalid', 400, `invalid keybindings: rule ${i + 1}: ${(e as Error).message}`);
      }
      if (this.#gestureRefused(r)) throw detailed('invalid', 400, `invalid keybindings: rule ${i + 1}: ${r.command} takes no gesture`);
    });
    // A copy as JSON has it (the file's entries are JSON values).
    const next = JSON.parse(JSON.stringify(user)) as unknown[];
    const previous = this.#revision;
    if (this.#file.changed()) {
      try {
        this.#read();
      } catch (e) {
        throw saveFailed(e);
      }
    }
    // A file that is not an array is not written over: it is being edited
    // by hand.
    if (this.#broken) throw new ConfigFail('file', 409, 'the keybindings file has errors');
    if (expectedRevision !== this.#revision) {
      if (previous !== this.#revision) this.#notify();
      throw new ConfigFail('conflict', 409, 'keybindings changed');
    }
    const text = editArray(this.#text, this.#user, next);
    if (Buffer.byteLength(text) > MAX_BYTES) throw detailed('invalid', 400, 'invalid keybindings: too large');
    this.#file.write(text);
    this.#set(text, next);
    this.#notify();
  }

  /** Include the command list only when the catalog itself changed. */
  onChange(fn: (commands?: CommandJSON[]) => void): () => void {
    this.#subs.add(fn);
    return () => this.#subs.delete(fn);
  }

  /** Saved shortcuts survive uninstallation. Re-evaluate the most recent
   * in-memory rules on commit, including edits made during retirement. */
  prepareCommands(additions: readonly Shortcut[], sections: readonly Section[]) {
    const next = assembleSections([...this.#sections, ...sections]);
    const commands = validateShortcuts([...this.#base, ...additions], next);
    if (isDeepStrictEqual([...this.#byId.values()], [...commands.values()]) && isDeepStrictEqual(this.sections, next)) return;
    return () => {
      this.#activeSections = next;
      this.#installed = new Set(additions.map((e) => e.command.id));
      this.#byId = commands;
      this.#allDefaults = undefined;
      const problems = this.#problems;
      this.#set(this.#text, this.#user);
      if (this.#broken) this.#problems = problems;
      return () => this.#notify(this.commands());
    };
  }

  /** The commands for the API. */
  commands(): CommandJSON[] {
    return [...this.#byId.values()].map((c) => ({
      id: c.id,
      section: c.section,
      when: c.when,
      ...(c.gestures && { gestures: true as const }),
      ...(this.#installed.has(c.id) && { installed: true as const }),
    }));
  }

  /** Whether a rule binds a modifier gesture to a command this version has
   * that is not held down (removing one is always allowed). */
  #gestureRefused(r: Rule): boolean {
    const c = this.#byId.get(r.command);
    return !!c && !c.gestures && !!gestureOf(r.key);
  }

  /** The default bindings on a platform, in command order. */
  defaults(platform: Platform): Rule[] {
    return platformBindings([...this.#byId.values()], platform);
  }

  /** The default bindings of every platform. */
  allDefaults(): Record<Platform, Rule[]> {
    this.#allDefaults ??= Object.fromEntries(SORTED_PLATFORMS.map((p) => [p, this.defaults(p)])) as Record<Platform, Rule[]>;
    return structuredClone(this.#allDefaults);
  }

  /** The user's rules, the effective bindings and conflicts per platform,
   * and the problems of the file. */
  state(): State {
    if (!this.#cachedState) {
      const effective = Object.fromEntries(SORTED_PLATFORMS.map((p) => [p, this.#effective(p)])) as Record<Platform, Rule[]>;
      this.#cachedState = {
        user: this.#user,
        revision: this.#revision,
        effective,
        conflicts: Object.fromEntries(SORTED_PLATFORMS.map((p) => [p, conflicts(effective[p])])) as Record<Platform, Conflict[]>,
        problems: this.#problems.map((p) => ({ ...p })),
      };
    }
    return structuredClone(this.#cachedState);
  }

  /** The rules applied to the defaults on a platform. Clients run the
   * first binding of a key that applies, so a rule of the user's goes before
   * the first one of its key: where it and another command's binding both
   * apply, the user's runs (a conflict still reported), and where only the
   * other applies, that one does. A key of its own is added at the end. */
  #effective(platform: Platform): Rule[] {
    let out = this.defaults(platform);
    for (const r of this.#rules) {
      if (r.command.startsWith('-')) {
        const id = r.command.slice(1);
        out = out.filter((e) => !(e.command === id && (!r.key || e.key === r.key) && (!r.when || e.when === r.when)));
        continue;
      }
      const rule: Rule = { key: r.key, command: r.command, when: r.when ?? this.#byId.get(r.command)!.when };
      if (out.some((e) => e.key === rule.key && e.command === rule.command && e.when === rule.when)) continue;
      const at = out.findIndex((e) => e.key === rule.key);
      if (at < 0) out.push(rule);
      else out.splice(at, 0, rule);
    }
    return out;
  }

  /** Loads the file; throws when it cannot be read. A file that is not a
   * JSON array keeps the rules read before and is reported. */
  #read(): void {
    const text = this.#file.read();
    const parsed = parseText(text);
    const root = parsed.error === undefined ? parsed.tree : undefined;
    const detail = parsed.error ?? (root && root.type !== 'array' && root.type !== 'null' ? 'not a JSON array' : undefined);
    if (detail !== undefined) {
      this.#broken = true;
      this.#problems = [{ index: -1, code: 'parse', detail }];
      this.#cachedState = undefined;
      return;
    }
    this.#broken = false;
    this.#set(text, root?.type === 'array' ? (root.children ?? []).map((n) => getNodeValue(n) as unknown) : []);
  }

  /** Makes text, whose entries are user, the file's content. */
  #set(text: string, user: unknown[]): void {
    const rules: Rule[] = [];
    const problems: Problem[] = [];
    user.forEach((raw, index) => {
      let r: Rule;
      try {
        r = parseRule(raw);
      } catch (e) {
        problems.push({ index, code: 'invalid', detail: (e as Error).message });
        return;
      }
      if (!this.#byId.has(r.command.replace(/^-/, ''))) problems.push({ index, code: 'unknown', detail: r.command });
      else if (this.#gestureRefused(r)) problems.push({ index, code: 'gesture', detail: `${r.command}: ${r.key}` });
      else rules.push(r);
    });
    this.#text = text;
    this.#user = user;
    this.#revision = revisionOf(user);
    this.#rules = rules;
    this.#problems = problems;
    this.#cachedState = undefined;
  }

  #notify(commands?: CommandJSON[]): void {
    for (const fn of [...this.#subs]) fn(commands);
  }
}

/** Past this many entries changed, the array is written anew. */
const MAX_EDITS = 64;

/** text, whose array holds before, made to hold after: the entries that
 * stay (the longest common subsequence) keep their text and comments, the
 * others are removed or inserted. A text without an array gets a new one. */
function editArray(text: string, before: readonly unknown[], after: readonly unknown[]): string {
  const root = parseText(text);
  const fresh = JSON.stringify(after, null, 2) + '\n';
  if (root.error !== undefined || root.tree?.type !== 'array') return fresh;
  const a = before.map((v) => JSON.stringify(v));
  const b = after.map((v) => JSON.stringify(v));
  // lcs[i][j]: the longest common subsequence of a[i:] and b[j:].
  const lcs = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--)
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  }
  if (a.length + b.length - 2 * lcs[0]![0]! > MAX_EDITS) return fresh;
  let i = 0;
  let j = 0;
  let at = 0; // the position in the text's array
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i++;
      j++;
      at++;
    } else if (j < b.length && (i === a.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      text = insertValue(text, [], at, after[j]);
      j++;
      at++;
    } else {
      text = removeValue(text, [at]);
      i++;
    }
  }
  return text;
}
