// A caller's authorization on a channel that outlives the request that
// opened it (the terminal protocol /api/v1/term, the chat page's WebSocket,
// the pages' event channel /ws). That request was let through for the
// channel, not for any machine: the channel asks for the caller's level on
// the machine each of its messages names, as a request to that machine's
// routes gets it (target.ts), and re-evaluates what it holds whenever the
// hub's grants, users or tags change (onChange), so that a grant taken away
// also ends what a channel opened before it
// (docs/features/08-web-access-and-security.md).
import type { Who } from '../audit.ts';
import type { Client } from '../http/env.ts';
import type { Access } from './index.ts';
import { pluginOperation } from './target.ts';
import type { DeviceClass, Level, Operation } from './types.ts';

/** The most levels a caller keeps between two changes of the grants: a
 * client names machines at will. */
const MAX_CACHED = 1024;

export class Caller {
  readonly who: Who;
  readonly client: Client;
  readonly deviceClass: DeviceClass;
  readonly deviceId?: string;
  private readonly access: Access;
  /** Levels by operation, plugin and machine (null: none) at the grants'
   * revision rev. */
  private readonly cache = new Map<string, Level | null>();
  private rev = -1;

  constructor(access: Access, who: Who, client: Client, deviceClass: DeviceClass, deviceId?: string) {
    this.access = access;
    this.who = who;
    this.client = client;
    this.deviceClass = deviceClass;
    this.deviceId = deviceId;
  }

  /** The caller's level on machine for operation now, as a request to one of
   * the machine's routes gets it, or with plugin to one of that plugin's
   * routes on the machine (the plugin's tags count too); undefined when no
   * grant gives it one, its user is disabled or its device class may not do
   * operation (none: a phone may not). */
  machineLevel(machine: string, operation: Operation | undefined, plugin?: string): Level | undefined {
    return this.level(machine, operation, plugin);
  }

  /** The caller's level across every machine for operation (and optionally
   * plugin): what holds for any machine regardless of its id or custom tags
   * (e.g. via *, defaultLevel, machine:* or the plugin's tags). Undefined
   * when access is only granted on specific machines, the user is disabled,
   * or the device class may not do operation. */
  allMachinesLevel(operation: Operation | undefined, plugin?: string): Level | undefined {
    return this.level(null, operation, plugin, true);
  }

  /** The caller's level now on plugin's routes of the hub's own (below
   * /api/p/<plugin>, which name no machine), as a request to them gets it:
   * the plugin's tags and its operation category (target.ts). */
  pluginLevel(plugin: string): Level | undefined {
    return this.level(null, pluginOperation(plugin), plugin);
  }

  /** Whether a message of plugin about machine ("" for one of the hub's own)
   * may reach the caller: whether a read of the plugin's routes for that
   * machine, or of the hub's own, would be let through (the /ws plugin
   * messages, kernel/hub.ts). */
  mayHear(plugin: string, machine: string): boolean {
    return (machine ? this.machineLevel(machine, pluginOperation(plugin), plugin) : this.pluginLevel(plugin)) !== undefined;
  }

  private level(machine: string | null, operation: Operation | undefined, plugin?: string, allMachines = false): Level | undefined {
    if (this.access.rev !== this.rev) {
      this.cache.clear();
      this.rev = this.access.rev;
    }
    const scope = allMachines ? '*' : machine === null ? '-' : `m:${machine}`;
    const key = `${operation ?? ''}\0${plugin ?? ''}\0${scope}`;
    const known = this.cache.get(key);
    if (known !== undefined) return known ?? undefined;
    const tags = allMachines ? ['machine:*'] : machine === null ? [] : this.access.tagsFor('machine', machine);
    if (plugin) for (const t of this.access.tagsFor('plugin', plugin)) if (!tags.includes(t)) tags.push(t);
    const d = this.access.evaluate({
      user: this.who,
      client: this.client,
      deviceClass: this.deviceClass,
      resourceTags: tags,
      requiredLevel: 'view',
      operation,
    });
    const level = d.allowed ? d.level : undefined;
    if (this.cache.size >= MAX_CACHED) this.cache.clear();
    this.cache.set(key, level ?? null);
    return level;
  }

  /** Runs fn after each change of the hub's grants, users or tags, once it
   * applies; returns what stops it. */
  onChange(fn: () => void): () => void {
    return this.access.onChange(() => fn());
  }
}
