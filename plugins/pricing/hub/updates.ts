import { Fail } from '../../../backend/plugin-api/errors.ts';
import { publicMetadata, type FetchLike } from '../../../backend/plugin-api/network.ts';
import { liteLLMPricing } from './litellm.ts';
import type { PricingStore } from './store.ts';

/** What a check did: the table now in force, and whether it replaced another. */
export interface CheckResult {
  version: string;
  changed: boolean;
}

export class PriceUpdates {
  private pending?: Promise<CheckResult>;
  private readonly controller = new AbortController();
  private failures = 0;
  private timer?: ReturnType<typeof setTimeout>;
  attemptedAt?: string;
  /** The error code of the last check when it failed; cleared by a success. */
  failure?: string;
  /** When the next automatic check runs. */
  nextAt?: string;
  private readonly store: PricingStore;
  private readonly options: { offline: boolean; fetch?: FetchLike; now: () => number; interval: number; changed: () => void };
  constructor(store: PricingStore, options: PriceUpdates['options']) {
    this.store = store;
    this.options = options;
  }
  start() {
    if (this.options.offline) return;
    this.schedule(0);
  }
  async stop() {
    clearTimeout(this.timer);
    this.nextAt = undefined;
    this.controller.abort();
    await this.pending?.catch(() => {});
  }
  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.nextAt = new Date(this.options.now() + delay).toISOString();
    this.timer = setTimeout(() => {
      void this.check().catch(() => {});
    }, delay);
    this.timer.unref?.();
  }
  async check() {
    if (this.options.offline) throw new Fail('offline', 400);
    if (this.controller.signal.aborted) throw new Fail('cancelled', 499);
    if (this.pending) return this.pending;
    const { signal } = this.controller;
    this.pending = this.refresh(signal).finally(() => {
      this.pending = undefined;
      if (signal.aborted) return;
      const interval = this.options.interval;
      this.schedule(this.failures ? Math.min(interval, 60000 * 2 ** Math.min(this.failures - 1, 11)) : interval);
    });
    return this.pending;
  }
  private async refresh(signal: AbortSignal): Promise<CheckResult> {
    const o = this.options;
    this.attemptedAt = new Date(o.now()).toISOString();
    try {
      const [bytes] = await publicMetadata({ purpose: 'model-prices' }, { offline: o.offline, signal, fetch: o.fetch });
      signal.throwIfAborted();
      const snapshot = liteLLMPricing(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)));
      const changed = snapshot.version !== this.store.current?.version;
      this.store.replace(snapshot, new Date(o.now()).toISOString());
      this.failures = 0;
      this.failure = undefined;
      if (changed) o.changed();
      return { version: snapshot.version, changed };
    } catch (error) {
      if (signal.aborted) throw new Fail('cancelled', 499);
      this.failures++;
      const fail = error instanceof Fail ? error : new Fail('pricing_invalid', 502);
      this.failure = fail.code;
      throw fail;
    }
  }
}
