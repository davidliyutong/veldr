// Purposes: what each feature uses a model for (a commit message, inline
// completion, chats with Claude Code, later a built-in agent), each the
// setting purpose.<id> holding "<entry id>/<model>" — one value, so that
// choosing another entry can never leave the previous entry's model
// behind. '' is off; an empty model is the agent's own default (agents
// only); @last is the model chosen last (chats only). A purpose may take a
// backup, purpose.<id>.fallback, a value of the same kind ('' is none),
// which its feature runs on when its own choice cannot be used or fails.
// A feature declares its purposes in its settings module with
// purposeSettings and passes the declarations to the registry
// (hosts/common/compose.ts).
import { text, type Setting } from '#kernel/config/settings/index.ts';
import { ID_RE, MODEL_ID_RE, type PurposeDecl } from './types.ts';

/** The settings section of the registry and of every purpose; a feature
 * with purposes declares it too (declared alike, it is one section). */
export const SECTION = 'aiproviders';
export const PURPOSES_SECTION = { id: SECTION, order: 75, domain: 'ai' } as const;

/** The model a chat starts with when it is the one chosen last. */
export const LAST = '@last';

export const purposeKey = (id: string): string => `purpose.${id}`;

/** The setting of a purpose's backup. */
export const fallbackKey = (id: string): string => `purpose.${id}.fallback`;

/** A purpose's value split at its first slash: OpenRouter's model ids have
 * slashes of their own. */
export function parsePurpose(value: string): { provider: string; model: string } | undefined {
  const v = value.trim();
  if (!v) return undefined;
  const i = v.indexOf('/');
  if (i <= 0) return undefined;
  return { provider: v.slice(0, i), model: v.slice(i + 1) };
}

export const purposeValue = (provider: string, model: string): string => `${provider}/${model}`;

/** Why a value is not one of the purpose's; undefined when it is. */
export function checkPurpose(d: Pick<PurposeDecl, 'allowDefault' | 'allowLast'>, value: string): string | undefined {
  if (value === '') return undefined;
  const p = parsePurpose(value);
  if (!p || !ID_RE.test(p.provider)) return 'a purpose is "<provider>/<model>", or empty for off';
  if (p.model === '') return d.allowDefault ? undefined : 'choose a model';
  if (p.model === LAST) return d.allowLast ? undefined : `${LAST} is for chats only`;
  return MODEL_ID_RE.test(p.model) ? undefined : 'model must be 1–128 characters (letters, digits, . _ : / @ + -)';
}

/** The setting of a purpose, in the registry's section: a provider and a
 * model, chosen from the lists the providers grow. Its backup is off
 * until chosen, whatever the purpose's default. */
export function purposeSetting(d: PurposeDecl, backup = false): Setting {
  return text({
    owner: 'backend',
    default: backup ? '' : (d.default ?? ''),
    section: SECTION,
    group: `${d.plugin}Purposes`,
    order: d.order,
    growing: true,
    ...(d.entity ? { entity: d.entity } : {}),
    check: (v) => checkPurpose(d, v),
  });
}

/** The settings of a feature's purposes and their backups, for its
 * settings module. */
export function purposeSettings(decls: readonly PurposeDecl[]): Record<string, Setting> {
  return Object.fromEntries(
    decls.flatMap((d) => [[purposeKey(d.id), purposeSetting(d)], ...(d.fallback ? [[fallbackKey(d.id), purposeSetting(d, true)]] : [])]),
  );
}
