// The administrator selects the publication URL separately from dependency
// updates. A manual check only stages the result. Only a scheduled check
// under a still-current subscription can activate it in the same commit.
import { Fail } from '../../../backend/shared/lib/fail.ts';
import { publicMetadata, type FetchLike } from '../../../backend/shared/lib/http.ts';
import type { PricingStore } from './store.ts';

interface Options {
  store: PricingStore;
  policy: () => { url: string; automatic: boolean };
  offline: boolean;
  fetch?: FetchLike;
  activated: () => void;
}

export class PriceUpdates {
  private readonly options: Options;
  private current?: AbortController;
  private failures = 0;
  constructor(options: Options) {
    this.options = options;
  }
  state() {
    const { url } = this.options.policy();
    return { ...this.options.store.history(url), ...this.policy() };
  }
  policy() {
    const { url, automatic } = this.options.policy();
    return { configured: !!url, automatic, offline: this.options.offline };
  }
  cancel() {
    this.current?.abort();
    this.current = undefined;
  }
  reset() {
    this.cancel();
    this.failures = 0;
  }
  delay(interval: number) {
    return this.failures ? Math.min(interval, 60_000 * 2 ** Math.min(this.failures - 1, 11)) : interval;
  }
  async check(mode: 'manual' | 'scheduled', parent: AbortSignal) {
    const o = this.options;
    const { url, automatic } = o.policy();
    if (o.offline) throw new Fail('offline', 400);
    if (!url) throw new Fail('channel_pinned', 400);
    const auto = mode === 'scheduled';
    if (parent.aborted || (auto && !automatic)) throw new Fail('cancelled', 499);
    if (this.current) throw new Fail('busy', 409);
    const token = o.store.begin(url);
    const controller = (this.current = new AbortController());
    const signal = AbortSignal.any([parent, controller.signal]);
    try {
      const [doc, sig] = await publicMetadata({ purpose: 'signed-pricing', url }, { offline: o.offline, signal, fetch: o.fetch });
      const latest = o.policy();
      if (signal.aborted || latest.url !== url || (auto && !latest.automatic)) throw new Fail('cancelled', 499);
      const utf8 = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
      const info = o.store.stage({ raw: utf8.decode(doc), signature: utf8.decode(sig) }, auto, token);
      this.failures = 0;
      if (auto) o.activated();
      return info;
    } catch (error) {
      if (signal.aborted) throw new Fail('cancelled', 499);
      const fail = error instanceof Fail ? error : new Fail('manifest_fetch_failed', 502);
      if (controller === this.current && fail.code !== 'cancelled') {
        this.failures++;
        o.store.failed(token, fail.code);
      }
      throw fail;
    } finally {
      if (controller === this.current) this.current = undefined;
    }
  }
}
