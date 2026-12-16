// Operators can free a machine's code-server even when the editor is off.
// This route receives only the stop operation of the hub's existing owner.
import { defineFeature } from '../../../backend/kernel/feature.ts';
import type { Machine } from '../../../backend/kernel/machines/machine.ts';

export function codestopFeature(stop: (machine: Machine, signal: AbortSignal) => Promise<void>) {
  return defineFeature({
    id: 'codestop',
    operation: 'vscode',
    toggle: false,
    audit: 'code_server',
    setup(ctx) {
      ctx.route('/api/m/:id').post('/code/stop', ctx.mutating('stop'), async (c) => {
        await stop(c.var.machine, c.req.raw.signal);
        return c.json({ ok: true });
      });
    },
  });
}
