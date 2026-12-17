// @vitest-environment jsdom
//
// Cross-window propagation of `forgetClientScope` via BroadcastChannel,
// distinguishing local vs remote origin without re-broadcast loops.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_SLUG } from '@workspace/client-core/brand';

function stubBroadcastChannel() {
  const channels = new Set<{ name: string; onmessage: ((ev: MessageEvent) => void) | null }>();
  const posted: Array<{ name: string; data: unknown }> = [];
  class FakeBroadcastChannel {
    onmessage: ((ev: MessageEvent) => void) | null = null;
    constructor(readonly name: string) {
      channels.add(this);
    }
    postMessage(data: unknown) {
      posted.push({ name: this.name, data });
      for (const ch of channels) {
        if (ch !== this && ch.name === this.name) ch.onmessage?.({ data } as MessageEvent);
      }
    }
    close() {
      channels.delete(this);
    }
  }
  vi.stubGlobal('BroadcastChannel', FakeBroadcastChannel);
  return { posted, FakeBroadcastChannel };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('clientScope cross-window forgetClientScope propagation', () => {
  it('propagates forgetClientScope to peer windows with remote origin and never re-broadcasts', async () => {
    const { posted } = stubBroadcastChannel();
    vi.resetModules();
    const scopeA = await import('@workspace/client-core/clientScope');
    vi.resetModules();
    const scopeB = await import('@workspace/client-core/clientScope');

    const aForget = vi.fn();
    const bForget = vi.fn();
    const offA = scopeA.onForgetClientScope(aForget);
    const offB = scopeB.onForgetClientScope(bForget);
    try {
      scopeB.setClientScope('hubA');
      expect(scopeB.clientScope()).toBe('hubA');

      scopeA.forgetClientScope('hubA');

      expect(aForget).toHaveBeenCalledTimes(1);
      expect(aForget).toHaveBeenCalledWith('hubA', 'local');
      expect(bForget).toHaveBeenCalledTimes(1);
      expect(bForget).toHaveBeenCalledWith('hubA', 'remote');
      expect(scopeB.clientScope()).toBe('');
      expect(posted.filter((p) => p.name === `${APP_SLUG}:client-scope`).map((p) => p.data)).toEqual([{ scope: 'hubA' }]);
    } finally {
      offA();
      offB();
    }
  });
});
