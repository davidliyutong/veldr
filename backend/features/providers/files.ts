// The registry's two files beside settings.json (userfile.ts: atomic,
// 0600, hand edits noticed by their signature):
//
//   ai-providers.json    the entries: what the user edits or backs up.
//   ai-credentials.json  the entries' keys, apart, so that the first can be
//                        shared or backed up without them. The routes never
//                        return a key (only whether one is set and, to
//                        admins, its first and last characters).
//
// Without ai-providers.json the registry holds one entry per coding agent
// and the local engine, and writes nothing until the first change.
import { z } from 'zod';
import { read, sameSig, stat, write, type Sig } from '#shared/host/userfile.ts';
import type { Logger } from '#shared/lib/log.ts';
import { defaultRedactor } from '#shared/lib/redact.ts';
import { AGENT_KINDS, API_TYPES, FIM_STYLES, ID_RE, LOCAL_ID, MAX_MODELS, MAX_NAME, MODEL_ID_RE, type Entry } from './types.ts';
import { checkBaseUrl } from './url.ts';

const models = z.array(z.string().regex(MODEL_ID_RE)).max(MAX_MODELS).default([]);
const base = {
  id: z.string().regex(ID_RE),
  name: z.string().max(MAX_NAME).default(''),
  enabled: z.boolean().default(true),
  visibleModels: models,
  manualModels: models,
};
const entrySchema = z.discriminatedUnion('type', [
  z.object({ ...base, type: z.enum(API_TYPES), baseUrl: z.string(), fim: z.enum(FIM_STYLES).optional() }),
  z.object({ ...base, type: z.literal('agent'), kind: z.enum(AGENT_KINDS) }),
  z.object({ ...base, type: z.literal('local') }),
]);

/** The entries a registry without a file holds. */
export function defaultEntries(): Entry[] {
  return [
    ...AGENT_KINDS.map((kind): Entry => ({ id: kind, type: 'agent', kind, name: '', enabled: true, visibleModels: [], manualModels: [] })),
    { id: LOCAL_ID, type: 'local', name: '', enabled: true, visibleModels: [], manualModels: [] },
  ];
}

/** The entries of a file's text; an entry that is not valid is left out
 * and named in problems. Throws when the text is not a list of entries. */
export function parseEntries(text: string): { entries: Entry[]; problems: string[] } {
  const j = JSON.parse(text) as { version?: unknown; providers?: unknown };
  if (!j || typeof j !== 'object' || !Array.isArray(j.providers)) throw new Error('no providers list');
  const entries: Entry[] = [];
  const problems: string[] = [];
  const ids = new Set<string>();
  for (const [i, raw] of (j.providers as unknown[]).entries()) {
    const r = entrySchema.safeParse(raw);
    if (!r.success) {
      problems.push(`providers[${i}]: ${r.error.issues[0]?.message ?? 'invalid'}`);
      continue;
    }
    const e = r.data as Entry;
    if (ids.has(e.id)) {
      problems.push(`providers[${i}]: duplicate id ${e.id}`);
      continue;
    }
    if (e.type === 'agent' && e.id !== e.kind) {
      problems.push(`providers[${i}]: an agent's id is its kind (${e.kind})`);
      continue;
    }
    if ((e.type === 'local') !== (e.id === LOCAL_ID)) {
      problems.push(`providers[${i}]: id ${LOCAL_ID} is the local engine's`);
      continue;
    }
    if (e.type !== 'agent' && e.type !== 'local') {
      const u = checkBaseUrl(e.baseUrl);
      if (!u.ok) {
        problems.push(`providers[${i}]: baseUrl: ${u.why}`);
        continue;
      }
      e.baseUrl = u.url;
      if (!e.name.trim()) e.name = e.id;
    }
    ids.add(e.id);
    entries.push(e);
  }
  return { entries, problems };
}

/** ai-providers.json. */
export class ProvidersFile {
  readonly path: string;
  #entries: Entry[] = defaultEntries();
  #sig: Sig = { exists: false, mtimeNs: 0n, size: 0 };
  #rev = 0;
  #problems: string[] = [];
  readonly #log: Logger;

  constructor(path: string, log: Logger) {
    this.path = path;
    this.#log = log;
  }

  /** Grows with every change: the routes' rev, the broadcast's. */
  get rev(): number {
    return this.#rev;
  }

  get problems(): readonly string[] {
    return this.#problems;
  }

  entries(): readonly Entry[] {
    return this.#entries;
  }

  get(id: string): Entry | undefined {
    return this.#entries.find((e) => e.id === id);
  }

  /** Reads the file; returns whether what it holds changed. A file that
   * cannot be read keeps the entries read last. */
  load(): boolean {
    if (!this.path) return false;
    let r: ReturnType<typeof read>;
    try {
      r = read(this.path);
    } catch (e) {
      this.#log(`ai providers: ${(e as Error).message}`);
      return false;
    }
    if (sameSig(r.sig, this.#sig) && this.#rev > 0) return false;
    this.#sig = r.sig;
    if (r.data === null) {
      this.#entries = defaultEntries();
      this.#problems = [];
    } else {
      try {
        const p = parseEntries(r.data.toString('utf8'));
        this.#entries = p.entries;
        this.#problems = p.problems;
        for (const why of p.problems) this.#log(`ai providers: ${why}`);
      } catch (e) {
        this.#problems = [`not read: ${(e as Error).message}`];
        this.#log(`ai providers: ${this.path}: ${(e as Error).message}`);
        return false;
      }
    }
    this.#rev++;
    return true;
  }

  /** Whether the file changed since it was read or written. */
  changedOnDisk(): boolean {
    return !!this.path && !sameSig(stat(this.path), this.#sig);
  }

  /** Replaces the entries and writes them. */
  save(entries: Entry[]): void {
    const text = JSON.stringify({ version: 1, providers: entries }, null, 2) + '\n';
    if (this.path) this.#sig = write(this.path, text);
    this.#entries = entries;
    this.#problems = [];
    this.#rev++;
  }
}

interface KeyRecord {
  apiKey: string;
  /** Normalized target base URL (checkBaseUrl) this credential is bound to.
   * Absent only in records written before endpoint binding (accepted solely
   * for an official provider still pointing at its unmodified default URL). */
  baseUrl?: string;
  setAt: string;
}

export type CredentialResolution = { status: 'ok'; apiKey: string } | { status: 'missing' } | { status: 'mismatch' };

/** ai-credentials.json: the entries' endpoint-bound keys. */
export class Credentials {
  readonly path: string;
  #keys = new Map<string, KeyRecord>();
  #redactions = new Map<string, () => void>();
  #sig: Sig = { exists: false, mtimeNs: 0n, size: 0 };
  #read = false;
  readonly #log: Logger;

  constructor(path: string, log: Logger) {
    this.path = path;
    this.#log = log;
  }

  #registerKey(id: string, apiKey: string): void {
    this.#redactions.get(id)?.();
    this.#redactions.set(id, defaultRedactor.register(apiKey, `provider:${id}`));
  }

  #unregisterKey(id: string): void {
    this.#redactions.get(id)?.();
    this.#redactions.delete(id);
  }

  #clearRedactions(): void {
    for (const dispose of this.#redactions.values()) dispose();
    this.#redactions.clear();
  }

  #load(): void {
    if (!this.path) {
      this.#read = true;
      return;
    }
    const sig = stat(this.path);
    if (this.#read && sameSig(sig, this.#sig)) return;
    this.#read = true;
    try {
      const r = read(this.path);
      this.#sig = r.sig;
      this.#keys.clear();
      this.#clearRedactions();
      if (r.data === null) return;
      const j = JSON.parse(r.data.toString('utf8')) as { keys?: Record<string, unknown> };
      for (const [id, v] of Object.entries(j.keys ?? {})) {
        const rec = v as Partial<KeyRecord>;
        if (!ID_RE.test(id) || typeof rec.apiKey !== 'string' || !rec.apiKey) continue;
        let boundUrl: string | undefined;
        if (rec.baseUrl !== undefined) {
          if (typeof rec.baseUrl !== 'string') {
            this.#log(`ai credentials: ${id}: invalid bound baseUrl, ignoring credential`);
            continue;
          }
          const u = checkBaseUrl(rec.baseUrl);
          if (!u.ok) {
            this.#log(`ai credentials: ${id}: invalid bound baseUrl (${u.why}), ignoring credential`);
            continue;
          }
          boundUrl = u.url;
        }
        this.#keys.set(id, {
          apiKey: rec.apiKey,
          ...(boundUrl !== undefined ? { baseUrl: boundUrl } : {}),
          setAt: typeof rec.setAt === 'string' ? rec.setAt : '',
        });
        this.#registerKey(id, rec.apiKey);
      }
    } catch (e) {
      this.#log(`ai credentials: ${(e as Error).message}`);
    }
  }

  #save(): void {
    if (!this.path) return;
    const keys = Object.fromEntries([...this.#keys].sort(([a], [b]) => a.localeCompare(b)));
    this.#sig = write(this.path, JSON.stringify({ version: 1, keys }, null, 2) + '\n');
  }

  /** Resolves the stored key for id only when the provider's normalized
   * baseUrl matches the credential's bound endpoint. Legacy records without
   * baseUrl are accepted solely when baseUrl matches legacyAllowedUrl
   * (an official provider's unmodified default endpoint); otherwise fails
   * closed with mismatch. */
  resolve(id: string, baseUrl: string, legacyAllowedUrl?: string): CredentialResolution {
    this.#load();
    const rec = this.#keys.get(id);
    if (!rec) return { status: 'missing' };
    const u = checkBaseUrl(baseUrl);
    if (!u.ok) return { status: 'mismatch' };
    if (rec.baseUrl !== undefined) {
      return rec.baseUrl === u.url ? { status: 'ok', apiKey: rec.apiKey } : { status: 'mismatch' };
    }
    if (legacyAllowedUrl !== undefined && u.url === legacyAllowedUrl) {
      return { status: 'ok', apiKey: rec.apiKey };
    }
    return { status: 'mismatch' };
  }

  key(id: string, baseUrl: string, legacyAllowedUrl?: string): string {
    const r = this.resolve(id, baseUrl, legacyAllowedUrl);
    return r.status === 'ok' ? r.apiKey : '';
  }

  has(id: string, baseUrl: string, legacyAllowedUrl?: string): boolean {
    return this.resolve(id, baseUrl, legacyAllowedUrl).status === 'ok';
  }

  /** The key's first three and last four characters, for admins to tell
   * keys apart; a short key shows none of it. */
  hint(id: string, baseUrl: string, legacyAllowedUrl?: string): string | undefined {
    const k = this.key(id, baseUrl, legacyAllowedUrl);
    if (!k) return undefined;
    return k.length >= 12 ? `${k.slice(0, 3)}…${k.slice(-4)}` : '••••';
  }

  set(id: string, apiKey: string, baseUrl: string): void {
    const u = checkBaseUrl(baseUrl);
    if (!u.ok) throw new Error(`baseUrl: ${u.why}`);
    this.#load();
    this.#keys.set(id, { apiKey, baseUrl: u.url, setAt: new Date().toISOString() });
    this.#registerKey(id, apiKey);
    this.#save();
  }

  delete(id: string): boolean {
    this.#load();
    if (!this.#keys.delete(id)) return false;
    this.#unregisterKey(id);
    this.#save();
    return true;
  }

  /** Whether ai-credentials.json changed on disk since last read or write. */
  changedOnDisk(): boolean {
    return !!this.path && !sameSig(stat(this.path), this.#sig);
  }

  /** Reloads ai-credentials.json when modified externally on disk. */
  reload(): boolean {
    if (!this.changedOnDisk()) return false;
    this.#load();
    return true;
  }
}
