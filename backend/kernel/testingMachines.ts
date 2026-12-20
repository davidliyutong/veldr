// Test fixtures shared with the desktop and mobile runners. Importing them must not create temporary files.
import { discard, type Logger } from '#shared/lib/log.ts';
import { auditLog } from './audit.ts';
import type { Dialer } from './machines/machine.ts';
import { Machines } from './machines/manager.ts';
import { Registry } from './machines/registry.ts';
import { LOCAL_ID, type Spec } from './machines/spec.ts';

/** An audit log in memory: its records parsed, and their lines. */
export function memoryAudit() {
  const lines: string[] = [];
  const audit = auditLog((l) => void lines.push(l));
  return {
    audit,
    lines,
    records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
    text: () => lines.join(''),
  };
}

/** A Dialer that fails at once; machines it serves never connect. */
export const noDial: Dialer = async () => {
  throw new Error('no dial in this test');
};

export const sshSpec = (id: string, target = id, label = id, enabled = true): Spec => ({ id, label, kind: 'ssh', target, enabled });
export const localSpec = (label = 'local', enabled = true): Spec => ({ id: LOCAL_ID, label, kind: 'local', enabled });

/** Machines over specs and a registry (in memory by default). */
export function testMachines(
  specs: readonly Spec[],
  o: {
    registry?: Registry;
    dial?: Dialer;
    logger?: Logger;
    localSupported?: boolean;
  } = {},
): Machines {
  return new Machines({
    specs,
    registry: o.registry ?? Registry.memory(),
    storage: { kind: 'memory' },
    dial: o.dial ?? noDial,
    logger: o.logger ?? discard,
    localSupported: o.localSupported ?? true,
    timing: { backoffMinMs: 20, backoffMaxMs: 100, sessionRetryMs: 20, authRetryMs: 100, helloTimeoutMs: 2000 },
    removeWaitMs: 2000,
  });
}
