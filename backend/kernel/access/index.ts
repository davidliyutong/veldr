// Authorization (SECURITY.md, docs/features/08): what a user may do is
// given by the hub's grants, kept in its database (store.ts), never by a
// flag of the command line. A grant gives a subject, the user an
// authenticating proxy names (audit.ts whoOf) or * for every user, a level
// on the resources that carry a tag, * for every resource. Levels are
// ordered: view reads; operate also changes (the mutating routes, terminal
// input, chats' commands, program windows' input); admin also changes
// what reaches outside the hub for every user (the AI providers' endpoints
// and keys, FeatureContext.admin). The desktop app's windows are admin. Resources carry no tags of
// their own, so the grants on * decide; a new database holds one, which
// gives every user admin.
import type { Who } from '../audit.ts';
import type { Client } from '../http/env.ts';

export const LEVELS = ['view', 'operate', 'admin'] as const;
export type Level = (typeof LEVELS)[number];

/** The subject and the tag that match every user and every resource. */
export const ANY = '*';

export interface Grant {
  /** A user's name as the proxy sends it, or ANY. */
  subject: string;
  /** A tag, or ANY. */
  tag: string;
  level: Level;
}

/** What a new database holds, and a hub without a database uses: every
 * user is admin on every resource. */
export const DEFAULT_GRANTS: readonly Grant[] = [{ subject: ANY, tag: ANY, level: 'admin' }];

const rank = (l: Level) => LEVELS.indexOf(l);

export const isLevel = (v: unknown): v is Level => typeof v === 'string' && (LEVELS as readonly string[]).includes(v);

/** Whether have (none: undefined) allows what need does. */
export const atLeast = (have: Level | undefined, need: Level): boolean => have !== undefined && rank(have) >= rank(need);

export class Access {
  private readonly grants: readonly Grant[];

  constructor(grants: readonly Grant[] = DEFAULT_GRANTS) {
    this.grants = grants.filter((g) => isLevel(g.level));
  }

  /** Whether any grant targets a specific named subject rather than ANY. */
  hasNamedSubjects(): boolean {
    return this.grants.some((g) => g.subject !== ANY);
  }

  /** The level of who, from client, on a resource that carries tags;
   * undefined when no grant applies. */
  levelOf(who: Who, client: Client, tags: readonly string[] = []): Level | undefined {
    if (client === 'desktop') return 'admin';
    let best: Level | undefined;
    for (const g of this.grants) {
      if (g.subject !== ANY && g.subject !== who.user) continue;
      if (g.tag !== ANY && !tags.includes(g.tag)) continue;
      if (best === undefined || rank(g.level) > rank(best)) best = g.level;
    }
    return best;
  }
}
