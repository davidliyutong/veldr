// The terminal history feature's machine side. The node owns the worker
// and serves its results over the same history protocol.
import { defineMachine } from '../../../backend/machine/feature.ts';
import { machineWorker } from '../../../backend/machine/state-worker.ts';
import { StateWorker } from '../../../backend/shared/lib/state-worker.ts';
import { historyOperations, type HistoryEnvironment, type HistoryMachineOptions, type HistoryWorkerData } from './operations.ts';
import { historyProtocol } from '../protocol.ts';

export function terminalsMachine(o: HistoryMachineOptions = {}) {
  return defineMachine(historyProtocol, (env) => {
    const config: HistoryEnvironment = { base: env.base, home: env.home, hcSocket: env.hcSocket };
    const worker = new StateWorker<ReturnType<typeof historyOperations>>(() =>
      machineWorker<HistoryWorkerData>({ kind: 'history', config, timing: o.timing }),
    );
    // The capture tests share an in-memory clock and inspect the memo.
    const local = o.now || o.memory ? historyOperations(config, o) : undefined;
    return {
      actions: {
        capture: (p, ctx) => local?.capture(ctx.signal, p, ctx.client) ?? worker.request('capture', ctx.signal, p, ctx.client),
        list: async (_, ctx) => {
          const configHome = ctx.environ().XDG_CONFIG_HOME;
          const r = await (local?.list(ctx.signal, configHome) ?? worker.request('list', ctx.signal, configHome));
          // restore_screen is herdr-core's: the node's own core shows no
          // screen above a new shell (the page restores it).
          return (await env.coreKind(ctx.signal).catch(() => null)) === 'internal' ? { ...r, restoreScreen: false } : r;
        },
        read: (p, ctx) => local?.read(ctx.signal, p) ?? worker.request('read', ctx.signal, p),
        clear: (p, ctx) => local?.clear(ctx.signal, p) ?? worker.request('clear', ctx.signal, p),
        adopt: (p, ctx) => local?.adopt(ctx.signal, p) ?? worker.request('adopt', ctx.signal, p),
      },
      housekeep: (when) => local?.housekeep(env.signal, when) ?? worker.request('housekeep', env.signal, when),
      close: () => worker.close(),
    };
  });
}
