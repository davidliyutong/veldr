import { Fail } from '../../../backend/shared/lib/fail.ts';
import { publicMetadata, type FetchLike } from '../../../backend/shared/lib/http.ts';
import { liteLLMPricing } from './litellm.ts';
import type { PricingStore } from './store.ts';

export class PriceUpdates {
  private pending?: Promise<string>;
  private controller = new AbortController();
  private failures = 0;
  private timer?: ReturnType<typeof setTimeout>;
  attemptedAt?: string;
  private readonly store: PricingStore;
  private readonly options: { offline: boolean; fetch?: FetchLike; now: () => number; interval: number; changed: () => void };
  constructor(store: PricingStore, options: PriceUpdates['options']) {
    this.store = store;
    this.options = options;
  }
  start() {
    if (this.options.offline) return;
    if (this.controller.signal.aborted) this.controller = new AbortController();
    this.schedule(0);
  }
  stop() {
    clearTimeout(this.timer);
    this.controller.abort();
    this.pending = undefined;
    this.failures = 0;
  }
  private schedule(delay: number) {
    clearTimeout(this.timer);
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
      if (signal.aborted) return;
      this.pending = undefined;
      const interval = this.options.interval;
      this.schedule(this.failures ? Math.min(interval, 60000 * 2 ** Math.min(this.failures - 1, 11)) : interval);
    });
    return this.pending;
  }
  private async refresh(signal: AbortSignal) {
    const o = this.options;
    this.attemptedAt = new Date(o.now()).toISOString();
    try {
      const [bytes] = await publicMetadata({ purpose: 'model-prices' }, { offline: o.offline, signal, fetch: o.fetch });
      signal.throwIfAborted();
      const snapshot = liteLLMPricing(JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)));
      const changed = snapshot.version !== this.store.current?.version;
      this.store.replace(snapshot, new Date(o.now()).toISOString());
      this.failures = 0;
      if (changed) o.changed();
      return snapshot.version;
    } catch (error) {
      if (signal.aborted) throw new Fail('cancelled', 499);
      this.failures++;
      throw error instanceof Fail ? error : new Fail('pricing_invalid', 502);
    }
  }
}
