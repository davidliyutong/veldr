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
import { createHmac, randomBytes } from 'node:crypto';
import { z } from '../../../backend/shared/vendor/zod.ts';
import { Fail } from '../../../backend/plugin-api/errors.ts';
import { changedOnDisk, missing, read, readPrivateJson, sameSig, write, type Sig } from '../../../backend/plugin-api/userfile.ts';
import type { FileLockOptions } from '../../../backend/plugin-api/filesystem.ts';
import type { Logger } from '../../../backend/plugin-api/log.ts';
import { defaultRedactor } from '../../../backend/plugin-api/log.ts';
import { AGENT_KINDS, API_TYPES, FIM_STYLES, ID_RE, LOCAL_ID, MAX_MODELS, MAX_NAME, MODEL_ID_RE, type Entry } from '../shared/types.ts';
import { checkBaseUrl } from './url.ts';

export const providerChanged = () => new Fail('provider_changed', 409, 'provider changed');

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
  if (j.version !== undefined && j.version !== 1) throw new Error('unsupported providers version');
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

function encodeProviders(entries: readonly Entry[]): string {
  return JSON.stringify({ version: 1, providers: entries }, null, 2) + '\n';
}

/** ai-providers.json. */
export class ProvidersFile {
  readonly path: string;
  #entries: Entry[] = defaultEntries();
  #lastText: string | null = null;
  #sig: Sig | undefined = missing;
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

  /** Whether ai-providers.json currently exists on disk (as last loaded or written). */
  get exists(): boolean {
    return Boolean(this.#sig?.exists);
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
      this.#sig = undefined;
      this.#problems = ['not read'];
      this.#log(`ai providers: ${(e as Error).message}`);
      return false;
    }
    if (this.#sig && sameSig(r.sig, this.#sig) && this.#rev > 0) return false;
    this.#sig = r.sig;
    if (r.data === null) {
      this.#entries = defaultEntries();
      this.#lastText = null;
      this.#problems = [];
    } else {
      try {
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(r.data);
        const p = parseEntries(decoded);
        this.#entries = p.entries;
        this.#lastText = decoded;
        this.#problems = p.problems;
        for (const why of p.problems) this.#log(`ai providers: ${why}`);
      } catch {
        this.#problems = ['not read: invalid providers file'];
        this.#log(`ai providers: ${this.path}: invalid providers file`);
      }
    }
    this.#rev++;
    return true;
  }

  /** Whether the file changed since it was read or written. */
  changedOnDisk(): boolean {
    return changedOnDisk(this.path, this.#sig);
  }

  assertWritable(): Sig {
    if (!this.#sig || this.#problems.length || this.changedOnDisk()) throw providerChanged();
    return this.#sig;
  }

  prepareSave(entries: Entry[]): { text: string; expected: Sig; rollbackData?: string } {
    const expected = this.assertWritable();
    const text = encodeProviders(entries);
    return expected.exists ? { text, expected, rollbackData: this.#lastText ?? encodeProviders(this.#entries) } : { text, expected };
  }

  commitPrepared(entries: Entry[], text: string, sig: Sig): void {
    this.#sig = sig;
    this.#entries = entries;
    this.#lastText = text;
    this.#problems = [];
    this.#rev++;
  }

  adoptSig(sig: Sig): void {
    this.#sig = sig;
  }

  /** Replaces the entries and writes them. */
  save(entries: Entry[], beforeCommit?: () => void, opts?: { lock?: false | FileLockOptions }): void {
    const { text, expected } = this.prepareSave(entries);
    let sig: Sig = expected;
    if (this.path) {
      sig = write(this.path, text, {
        expected,
        beforeCommit,
        changed: providerChanged,
        ...(opts?.lock !== undefined ? { lock: opts.lock } : {}),
      });
    } else beforeCommit?.();
    this.commitPrepared(entries, text, sig);
  }
}

interface KeyRecord {
  apiKey: string;
  // Independent random key, kept only with the credential. A manual edit
  // that leaves the timestamp or the visible hint intact still changes scope.
  cacheKey: string;
  /** Normalized target base URL (checkBaseUrl) this credential is bound to.
   * Absent only in records written before endpoint binding (accepted solely
   * for an official provider still pointing at its unmodified default URL). */
  baseUrl?: string;
  setAt: string;
}

const credentialFile = z.object({
  version: z.literal(1).optional(),
  keys: z.record(z.string(), z.unknown()),
});
const credential = z.object({
  apiKey: z.string().min(1),
  baseUrl: z.string().optional(),
  cacheKey: z.string().optional(),
  setAt: z.string().default(''),
});

export type CredentialResolution =
  { status: 'unreadable' } | { status: 'ok'; apiKey: string } | { status: 'missing' } | { status: 'mismatch' };

function encodeCredentials(keys: ReadonlyMap<string, KeyRecord>): string {
  const sorted = Object.fromEntries([...keys].sort(([a], [b]) => a.localeCompare(b)));
  return JSON.stringify({ version: 1, keys: sorted }, null, 2) + '\n';
}

export type CredentialChange = { readonly kind: 'set'; readonly apiKey: string; readonly baseUrl: string } | { readonly kind: 'delete' };

/** ai-credentials.json: the entries' endpoint-bound keys. */
export class Credentials {
  readonly path: string;
  #keys = new Map<string, KeyRecord>();
  #redactions = new Map<string, () => void>();
  #source: { state: 'ready' | 'partial'; sig: Sig } | undefined = { state: 'ready', sig: missing };
  readonly #log: Logger;
  readonly #providers: ProvidersFile;

  constructor(path: string, log: Logger, providers: ProvidersFile) {
    this.path = path;
    this.#log = log;
    this.#providers = providers;
  }

  /** Never persist a partial table. Valid sibling keys remain usable. */
  assertWritable(): Sig {
    if (this.#source?.state !== 'ready' || changedOnDisk(this.path, this.#source.sig, { private: true })) throw providerChanged();
    return this.#source.sig;
  }

  isWritable(): boolean {
    return this.#source?.state === 'ready' && !changedOnDisk(this.path, this.#source.sig, { private: true });
  }

  /** Stored credential provider IDs (keys only, never secrets). */
  keys(): readonly string[] {
    return [...this.#keys.keys()];
  }

  reload(): boolean {
    if (!changedOnDisk(this.path, this.#source?.sig, { private: true })) return false;
    const previous = this.#source;
    for (const dispose of this.#redactions.values()) dispose();
    this.#redactions.clear();
    this.#keys.clear();
    let observed: Sig | undefined;
    let complete = false;
    try {
      const data = readPrivateJson(this.path, (sig) => {
        observed = sig;
      });
      const records = data === undefined ? {} : credentialFile.parse(data).keys;
      let invalid = false;
      for (const [id, value] of Object.entries(records)) {
        const rec = credential.safeParse(value);
        const url = rec.success && rec.data.baseUrl !== undefined ? checkBaseUrl(rec.data.baseUrl) : undefined;
        if (!ID_RE.test(id) || !rec.success || (url && !url.ok)) {
          invalid = true;
          continue;
        }
        const { apiKey, cacheKey, setAt } = rec.data;
        this.#keys.set(id, {
          apiKey,
          cacheKey: cacheKey && /^[a-f0-9]{64}$/.test(cacheKey) ? cacheKey : randomBytes(32).toString('hex'),
          ...(url ? { baseUrl: url.url } : {}),
          setAt,
        });
        this.#redactions.set(id, defaultRedactor.register(apiKey, `provider:${id}`));
      }
      complete = !invalid;
    } catch {
      // Neither JSON nor schema errors may echo raw credentials.
    }
    this.#source = observed ? { state: complete ? 'ready' : 'partial', sig: observed } : undefined;
    if (!complete && (previous || observed)) this.#log('ai credentials: incomplete or unreadable credentials file');
    return !!previous || !!observed;
  }

  prepareChange(
    id: string,
    change: CredentialChange,
  ): {
    changed: boolean;
    expected: Sig;
    text: string;
    rollbackData?: string;
    next: Map<string, KeyRecord>;
    record?: KeyRecord;
  } {
    let record: KeyRecord | undefined;
    if (change.kind === 'set') {
      const u = checkBaseUrl(change.baseUrl);
      if (!u.ok) throw new Error(`baseUrl: ${u.why}`);
      record = { apiKey: change.apiKey, cacheKey: randomBytes(32).toString('hex'), baseUrl: u.url, setAt: new Date().toISOString() };
    }
    const expected = this.assertWritable();
    this.#providers.assertWritable();
    const next = new Map(this.#keys);
    if (record) next.set(id, record);
    else if (!next.delete(id)) return { changed: false, expected, text: '', next };
    const text = encodeCredentials(next);
    return {
      changed: true,
      expected,
      text,
      ...(expected.exists ? { rollbackData: encodeCredentials(this.#keys) } : {}),
      next,
      record,
    };
  }

  commitPrepared(id: string, next: Map<string, KeyRecord>, record: KeyRecord | undefined, sig?: Sig): void {
    if (sig) this.#source = { state: 'ready', sig };
    this.#keys = next;
    this.#redactions.get(id)?.();
    if (record) this.#redactions.set(id, defaultRedactor.register(record.apiKey, `provider:${id}`));
    else this.#redactions.delete(id);
  }

  adoptSig(sig: Sig): void {
    if (this.#source) this.#source = { state: this.#source.state, sig };
  }

  #save(id: string, change: CredentialChange, opts?: { lock?: false | FileLockOptions }): boolean {
    const prep = this.prepareChange(id, change);
    if (!prep.changed) return false;
    let sig: Sig | undefined;
    if (this.path) {
      sig = write(this.path, prep.text, {
        expected: prep.expected,
        private: true,
        beforeCommit: () => this.#providers.assertWritable(),
        changed: providerChanged,
        ...(opts?.lock !== undefined ? { lock: opts.lock } : {}),
      });
    }
    this.commitPrepared(id, prep.next, prep.record, sig);
    return true;
  }

  /** Removes every stored key whose provider id is not in keepIds. */
  prune(keepIds: ReadonlySet<string>, opts?: { lock?: false | FileLockOptions }): string[] {
    const expected = this.assertWritable();
    this.#providers.assertWritable();
    const next = new Map<string, KeyRecord>();
    const removed: string[] = [];
    for (const [id, rec] of this.#keys) {
      if (keepIds.has(id)) next.set(id, rec);
      else removed.push(id);
    }
    if (removed.length === 0) return [];
    removed.sort();
    const text = encodeCredentials(next);
    let sig: Sig | undefined;
    if (this.path) {
      sig = write(this.path, text, {
        expected,
        private: true,
        beforeCommit: () => this.#providers.assertWritable(),
        changed: providerChanged,
        ...(opts?.lock !== undefined ? { lock: opts.lock } : {}),
      });
    }
    if (sig) this.#source = { state: 'ready', sig };
    this.#keys = next;
    for (const id of removed) {
      this.#redactions.get(id)?.();
      this.#redactions.delete(id);
    }
    return removed;
  }

  /** Resolves the stored key for id only when the provider's normalized
   * baseUrl matches the credential's bound endpoint. Legacy records without
   * baseUrl are accepted solely when baseUrl matches legacyAllowedUrl
   * (an official provider's unmodified default endpoint); otherwise fails
   * closed with mismatch. */
  resolve(id: string, baseUrl: string, legacyAllowedUrl?: string): CredentialResolution {
    this.reload();
    const rec = this.#keys.get(id);
    if (!rec) return { status: this.#source?.state === 'ready' ? 'missing' : 'unreadable' };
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

  /** Whether any credential record exists for id, regardless of endpoint binding. */
  hasRecord(id: string): boolean {
    return this.#keys.has(id);
  }

  /** Hub-private cache binding. Neither this value nor the key used for
   * it is the revision sent to a renderer. Legacy records get an ephemeral
   * binding until the next explicit credential save. */
  modelScope(id: string): string {
    this.reload();
    const rec = this.#keys.get(id);
    return rec
      ? createHmac('sha256', rec.cacheKey)
          .update(JSON.stringify([id, rec.baseUrl, rec.apiKey]))
          .digest('hex')
      : 'anonymous';
  }

  /** The key's first three and last four characters, for admins to tell
   * keys apart; a short key shows none of it. */
  hint(id: string, baseUrl: string, legacyAllowedUrl?: string): string | undefined {
    const k = this.key(id, baseUrl, legacyAllowedUrl);
    if (!k) return undefined;
    return k.length >= 12 ? `${k.slice(0, 3)}…${k.slice(-4)}` : '••••';
  }

  set(id: string, apiKey: string, baseUrl: string, opts?: { lock?: false | FileLockOptions }): void {
    this.#save(id, { kind: 'set', apiKey, baseUrl }, opts);
  }

  delete(id: string, opts?: { lock?: false | FileLockOptions }): boolean {
    return this.#save(id, { kind: 'delete' }, opts);
  }
}
