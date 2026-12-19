// @state price-snapshots | Hub database | successful refresh | load last usable table | replace atomically | Normalized LiteLLM rates
import { randomUUID } from 'node:crypto';
import { openShared, type DB } from '../../../backend/shared/store/index.ts';
import { createPricing, type PricingSnapshot } from '../shared/index.ts';

export class PricingStore {
  readonly scope: string;
  private readonly db?: DB;
  current?: PricingSnapshot;
  checkedAt?: string;
  constructor(path: string) {
    if (!path) {
      this.scope = randomUUID();
      return;
    }
    const db = openShared(path);
    try {
      db.migrate('model_pricing', [
        `
       DROP TABLE IF EXISTS deps_pricing;
       DROP TABLE IF EXISTS deps_pricing_check;
       DROP TABLE IF EXISTS deps_pricing_pins;
       CREATE TABLE model_pricing(id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT NOT NULL, providers TEXT, checked TEXT);
     `,
      ]);
      db.run('INSERT OR IGNORE INTO model_pricing(id,scope) VALUES(1,?)', randomUUID());
      const row = db.get<{ scope: string; providers: string | null; checked: string | null }>(
        'SELECT scope,providers,checked FROM model_pricing WHERE id=1',
      )!;
      this.scope = row.scope;
      if (row.providers) {
        try {
          this.current = createPricing(JSON.parse(row.providers));
          this.checkedAt = row.checked ?? undefined;
        } catch {
          /* An unreadable snapshot needs a fresh download. */
        }
      }
      this.db = db;
    } catch (error) {
      db.close();
      throw error;
    }
  }
  replace(snapshot: PricingSnapshot, at: string) {
    this.db?.run('UPDATE model_pricing SET providers=?,checked=? WHERE id=1', JSON.stringify(snapshot.providers), at);
    this.current = snapshot;
    this.checkedAt = at;
  }
  close() {
    this.db?.close();
  }
}
