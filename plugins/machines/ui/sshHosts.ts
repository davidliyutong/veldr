// The hosts of the hub host's ssh configuration, offered where an ssh
// destination is typed (the Add Machine dialog, a machine's settings), and
// the check a destination passes before the hub is asked.

import { validTarget } from '@host/machine';

/** A Host alias of the hub host's ssh configuration (GET /api/ssh/hosts). */
export interface SSHHost {
  alias: string;
  hostname?: string;
  user?: string;
}

/** A machine to add: its ssh destination, and a name (empty: the host's). */
export interface AddMachineForm {
  target: string;
  label: string;
}

/** Why the form cannot be sent, as the hub checks it too: a target is an
 * ssh destination that does not read as an option and holds no whitespace,
 * control character or shell metacharacter (validTarget). */
export function addMachineProblem(f: AddMachineForm): 'target' | undefined {
  return validTarget(f.target.trim()) ? undefined : 'target';
}

/** What a host connects to, as shown beside its alias: user@hostname. */
export function hostDetail(h: SSHHost): string {
  const host = h.hostname && h.hostname !== h.alias ? h.hostname : '';
  return h.user ? `${h.user}@${host || h.alias}` : host;
}

/** The hosts offered for what is typed: all of them for nothing typed,
 * else those whose alias starts with it, then those whose alias, host name
 * or user holds it; none once the alias is typed out. */
export function matchHosts(hosts: readonly SSHHost[], typed: string): SSHHost[] {
  const q = typed.trim().toLowerCase();
  if (!q) return [...hosts];
  if (hosts.some((h) => h.alias.toLowerCase() === q)) return [];
  const starts = hosts.filter((h) => h.alias.toLowerCase().startsWith(q));
  const holds = hosts.filter(
    (h) => !starts.includes(h) && [h.alias, h.hostname ?? '', h.user ?? ''].some((v) => v.toLowerCase().includes(q)),
  );
  return [...starts, ...holds];
}

/** The hub host's ssh aliases that are no machine yet; none when the hub
 * cannot say. */
export async function loadHosts(): Promise<SSHHost[]> {
  try {
    const r = await fetch('/api/ssh/hosts');
    const list = r.ok ? ((await r.json()) as unknown) : [];
    return Array.isArray(list) ? list.filter((h): h is SSHHost => typeof h?.alias === 'string') : [];
  } catch {
    return [];
  }
}
