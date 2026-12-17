// @state price-publications | Hub and publication key | new signed revision or expiry | verify persisted snapshot | preserve rollback protection | Signed price releases
// The last accepted sequence and both envelope digests outlive damaged
// or missing publication rows. Authentication alone does not establish
// which signed document the administrator selected.
import { createHash, randomUUID } from 'node:crypto';
import { type ManifestPublicKey } from '../../../backend/shared/artifacts/manifest.ts';
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { openShared, type DB } from '../../../backend/shared/store/index.ts';
import { bundledPricing, PRICING_RULES } from '../shared/index.ts';
import { verifyPricing, type Publication, type VerifiedPricing } from '../shared/signed.ts';

const schema = [
  "CREATE TABLE deps_pricing (slot TEXT PRIMARY KEY CHECK(slot IN ('available','active')), raw TEXT NOT NULL, signature TEXT NOT NULL)",
  'CREATE TABLE deps_pricing_check (id INTEGER PRIMARY KEY CHECK(id=1),source TEXT NOT NULL,token TEXT NOT NULL,attemptedAt TEXT NOT NULL,checkedAt TEXT,failure TEXT)',
  `CREATE TABLE deps_pricing_pins (
    id INTEGER PRIMARY KEY CHECK(id=1),
    sequence INTEGER NOT NULL,
    revision TEXT NOT NULL,
    selected TEXT
  );
  INSERT INTO deps_pricing_pins VALUES(1, CASE WHEN EXISTS(SELECT 1 FROM deps_pricing) THEN -1 ELSE 0 END, '', NULL);`,
];
interface Check {
  source: string;
  token: string;
  attemptedAt: string;
  checkedAt?: string | null;
  failure?: string | null;
}
const sourceKey = (url: string) => createHash('sha256').update(url).digest('hex');
type Slot = 'available' | 'active';
interface Pins {
  sequence: number;
  revision: string;
  selected: string | null;
}
type State = Partial<Record<Slot, VerifiedPricing>> & { pins: Pins };
const empty = (): State => ({ pins: { sequence: 0, revision: '', selected: null } });
const digest = /^[a-f0-9]{64}$/;
function savePins(db: DB, pins: Pins) {
  db.run('UPDATE deps_pricing_pins SET sequence=?,revision=?,selected=? WHERE id=1', pins.sequence, pins.revision, pins.selected);
}

export class PricingStore {
  private cached = empty();
  private db?: DB;
  private check?: Check;
  private readonly path: string;
  private readonly keys: readonly ManifestPublicKey[];
  private readonly now: () => number;
  constructor(path: string, keys: readonly ManifestPublicKey[], now: () => number) {
    this.path = path;
    this.keys = keys;
    this.now = now;
  }

  private open() {
    if (this.path && !this.db) {
      const db = openShared(this.path);
      try {
        // Table names and the 'deps_pricing' migration key predate this plugin
        // and identify persisted rollback-prevention state; renaming requires
        // appending an ALTER TABLE migration rather than creating a new table.
        db.migrate('deps_pricing', schema);
        // A legacy pair has no independent checkpoint. Bind only after
        // verifying both rows under the writer lock, including on restart
        // after an interrupted migration. Never invent a zero floor.
        const pending = () => db.get('SELECT 1 FROM deps_pricing_pins WHERE id=1 AND sequence=-1');
        if (pending())
          db.durable(() => {
            if (!pending()) return;
            const old: Partial<Record<Slot, VerifiedPricing>> = {};
            const now = this.now();
            for (const { slot, raw, signature } of db.all<Publication & { slot: Slot }>('SELECT slot,raw,signature FROM deps_pricing'))
              old[slot] = verifyPricing({ raw, signature }, this.keys, now);
            const high = old.available?.info;
            const active = old.active?.info;
            if (
              !high ||
              (active && (active.sequence > high.sequence || (active.sequence === high.sequence && active.revision !== high.revision)))
            )
              throw new Fail('manifest_downgrade', 409);
            savePins(db, { sequence: high.sequence, revision: high.revision, selected: active?.revision ?? null });
          });
        this.db = db;
      } catch (e) {
        db.close();
        throw e;
      }
    }
    return this.db;
  }
  private latest() {
    const db = this.open();
    return db ? db.get<Check>('SELECT source,token,attemptedAt,checkedAt,failure FROM deps_pricing_check WHERE id=1') : this.check;
  }
  history(url: string) {
    if (!url) return {};
    const row = this.latest();
    if (!row || row.source !== sourceKey(url)) return {};
    return { attemptedAt: row.attemptedAt, checkedAt: row.checkedAt ?? undefined, failure: row.failure ?? undefined };
  }
  begin(url: string) {
    const db = this.open();
    const row = { source: sourceKey(url), token: randomUUID(), attemptedAt: new Date(this.now()).toISOString() };
    if (db)
      db.run(
        'INSERT INTO deps_pricing_check(id,source,token,attemptedAt) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET source=excluded.source,token=excluded.token,attemptedAt=excluded.attemptedAt,checkedAt=CASE WHEN source=excluded.source THEN checkedAt END,failure=NULL',
        row.source,
        row.token,
        row.attemptedAt,
      );
    else this.check = { ...row, checkedAt: this.history(url).checkedAt };
    return row.token;
  }
  failed(token: string, code: string) {
    if (this.db) this.db.run('UPDATE deps_pricing_check SET failure=? WHERE id=1 AND token=?', code, token);
    else if (this.check?.token === token) this.check.failure = code;
  }
  private finish(token?: string) {
    if (token && this.latest()?.token !== token) throw new Fail('cancelled', 499);
    if (!token) {
      if (this.db) this.db.run("UPDATE deps_pricing_check SET token='' WHERE id=1");
      else if (this.check) this.check.token = '';
      return;
    }
    const checkedAt = new Date(this.now()).toISOString();
    if (this.db) this.db.run("UPDATE deps_pricing_check SET token='',checkedAt=?,failure=NULL WHERE id=1", checkedAt);
    else if (this.check) this.check = { ...this.check, token: '', checkedAt, failure: undefined };
  }

  private load(db: DB, now: number): State {
    // A single statement sees both rows and their pins at one commit
    // even when another hub switches the active revision concurrently.
    const rows = db.all<Pins & Publication & { slot: Slot | null }>(`SELECT sequence, revision, selected, slot, raw, signature
      FROM deps_pricing_pins LEFT JOIN deps_pricing ON 1 WHERE id=1`);
    const head = rows[0];
    if (
      !head ||
      !Number.isSafeInteger(head.sequence) ||
      head.sequence < 0 ||
      (head.sequence === 0 ? head.revision !== '' || head.selected !== null || head.slot !== null : !digest.test(head.revision)) ||
      (head.selected !== null && !digest.test(head.selected))
    )
      throw new Fail('manifest_downgrade', 409);
    const { sequence, revision, selected } = head;
    const state: State = { pins: { sequence, revision, selected } };
    for (const { slot, raw, signature } of rows) {
      if (!slot || typeof raw !== 'string' || typeof signature !== 'string') continue;
      const value = this.cached[slot];
      let item: VerifiedPricing;
      try {
        item =
          value && value.publication.raw === raw && value.publication.signature === signature
            ? value
            : verifyPricing({ raw, signature }, this.keys, now);
      } catch (error) {
        if (!(error instanceof Fail)) throw error;
        continue;
      }
      if (item.info.revision !== (slot === 'available' ? revision : selected)) continue;
      if (item.info.sequence > sequence || (item.info.sequence === sequence) !== (item.info.revision === revision))
        throw new Fail('manifest_downgrade', 409);
      state[slot] = item;
    }
    return state;
  }

  private access<T>(write: boolean, run: (state: State, now: number) => T): T {
    const db = this.open();
    const execute = () => {
      const now = this.now();
      const state = db ? this.load(db, now) : { ...this.cached, pins: { ...this.cached.pins } };
      const result = run(state, now);
      if (db && write) {
        savePins(db, state.pins);
        for (const slot of ['available', 'active'] as const) {
          const row = state[slot]?.publication;
          if (row) db.run('INSERT OR REPLACE INTO deps_pricing(slot,raw,signature) VALUES(?,?,?)', slot, row.raw, row.signature);
          else if (slot === 'active' && state.pins.selected === null) db.run('DELETE FROM deps_pricing WHERE slot=?', slot);
        }
      }
      return { state, result };
    };
    const { state, result } = write && db ? db.durable(execute) : execute();
    this.cached = state;
    return result;
  }
  current() {
    return this.access(false, (state) => state.active);
  }
  status() {
    return this.access(false, ({ active, available, pins }, now) => ({
      unavailable: { active: pins.selected !== null && !active, available: pins.sequence > 0 && !available },
      rules: PRICING_RULES,
      bundled: bundledPricing.version,
      version: active?.info.version ?? bundledPricing.version,
      active: active?.info,
      available: available?.info,
      stale: !!active && Date.parse(active.info.expiresAt) <= now,
    }));
  }
  stage(input: Publication, activate = false, token?: string) {
    const candidate = verifyPricing(input, this.keys, this.now());
    return this.access(true, (state, now) => {
      const { sequence, revision, expiresAt } = candidate.info;
      const old = state.pins;
      if (sequence < old.sequence || (sequence === old.sequence && revision !== old.revision)) throw new Fail('manifest_downgrade', 409);
      if (Date.parse(expiresAt) <= now) throw new Fail('manifest_expired', 400);
      this.finish(token);
      state.available = candidate;
      state.pins = { sequence, revision, selected: activate ? revision : state.pins.selected };
      if (activate) state.active = candidate;
      return candidate.info;
    });
  }
  apply(revision: string) {
    return this.access(true, (state, now) => {
      if (revision === 'bundled') {
        this.finish();
        state.pins.selected = null;
        delete state.active;
        return bundledPricing.version;
      }
      const item = state.available;
      if (!item || item.info.revision !== revision) throw new Fail('manifest_downgrade', 409);
      if (Date.parse(item.info.expiresAt) <= now) throw new Fail('manifest_expired', 400);
      this.finish();
      state.pins.selected = revision;
      state.active = item;
      return item.info.version;
    });
  }
  close() {
    this.db?.close();
    this.db = undefined;
    this.cached = empty();
    this.check = undefined;
  }
}
