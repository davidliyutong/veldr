// What a branch or tag may be named: the check of the quick inputs that
// ask for one (ops.ts) and of the branch pickers' "create" rows.

import { t } from '../../i18n';

/** Why a name cannot be a branch or tag (the machine checks it with
 * git's rules too). */
export function badRefName(s: string): string | undefined {
  if (!s.trim()) return t('git.name.empty');
  // eslint-disable-next-line no-control-regex
  if (/^-|\.\.|@\{|\/\/|^\/|\/$|\.$|\.lock$|[\s~^:?*[\\\x00-\x1f\x7f]/.test(s)) return t('git.name.invalid');
  return undefined;
}
