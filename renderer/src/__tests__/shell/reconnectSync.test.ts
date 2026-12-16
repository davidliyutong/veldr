import { expect, it, vi } from 'vitest';
import { expectConsole } from '../consoleGuard';
import { emitReconnect, onReconnect } from '../../lib/reconnect';

it('isolates reconnect failures, omits private details and skips listeners retired during dispatch', async () => {
  const warn = expectConsole('Reconnect listener failed');
  const next = vi.fn();
  const retired = vi.fn();
  const stop = [
    onReconnect(() => {
      retire();
      throw new Error('private sync detail');
    }),
    onReconnect(async () => {
      throw new Error('private async detail');
    }),
    onReconnect(next),
  ];
  const retire = onReconnect(retired);
  try {
    emitReconnect();
    await Promise.resolve();
    expect(next).toHaveBeenCalledOnce();
    expect(retired).not.toHaveBeenCalled();
    expect(warn.calls.map((c) => c.args)).toEqual([['Reconnect listener failed'], ['Reconnect listener failed']]);
  } finally {
    retire();
    for (const off of stop) off();
    warn.restore();
  }
});
