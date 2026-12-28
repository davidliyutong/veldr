// Temporary herdr-core inventory. A reserved helper still occupies that
// service, even when there are no visible terminals. Do not contact any
// other machine service to decide whether this one is empty.
import * as hostid from '#shared/host/hostid.ts';
import { hidden, HIDDEN_LABEL, type CoreInventory, type CoreInventoryUnknownReason } from '#shared/proto/agentproto/index.ts';
import { coreKindOf, type Hello, type Terminal } from '#shared/proto/hc/index.ts';
import { dialWithHello } from './hcConnection.ts';

export async function inventoryOf(
  instance: string,
  socket: string,
  expected: Hello | null,
  layout: string,
  parent?: AbortSignal,
): Promise<CoreInventory> {
  const host = hostid.id();
  const unknown = (reason: CoreInventoryUnknownReason): CoreInventory => ({ instance, host, state: 'unknown', reason });
  if (!expected) return unknown('stopped');
  if (!expected.core?.id) return unknown('incomplete');
  const timeout = AbortSignal.timeout(5000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  try {
    const { hello, conn } = await dialWithHello(socket, signal);
    try {
      if (hello.core?.id !== expected.core.id || hello.version !== expected.version || coreKindOf(hello) !== coreKindOf(expected))
        return unknown('changed');
      const list = await conn.call<{ terminals?: Terminal[] }>('terminal.list', {}, { signal });
      if (!Array.isArray(list.terminals)) return unknown('incomplete');
      let live = 0;
      let occupied = false;
      for (const t of list.terminals) {
        if (!t || typeof t.address !== 'string' || !t.address) return unknown('incomplete');
        if (t.state === 'finished') continue;
        if (t.state !== 'live') return unknown('incomplete');
        occupied = true;
        if (!hidden(t.name ?? '', t.labels?.[HIDDEN_LABEL] ?? '')) live++;
      }
      const doc = await conn.call<{ version: number; value: unknown }>('doc.get', { name: layout }, { signal });
      if (!Number.isSafeInteger(doc.version) || doc.version < 0 || doc.value === undefined || (doc.version > 0 && doc.value === null))
        return unknown('incomplete');
      const layoutVersion = doc.version;
      if (coreKindOf(hello) === 'internal') return { instance, host, state: 'internal', live, layoutVersion };
      return occupied
        ? { instance, host, state: 'legacy-occupied', live, layoutVersion }
        : { instance, host, state: 'legacy-empty', live: 0, layoutVersion };
    } finally {
      conn.close();
    }
  } catch {
    // A missing socket, a changed build or an interrupted read remains unknown.
    return unknown('unreachable');
  }
}
