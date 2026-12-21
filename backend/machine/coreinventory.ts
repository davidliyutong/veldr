// One administrative observation. Keep all terminal metadata, documents and
// chat contents local. Incomplete answers never establish an empty core.
import { connect } from 'node:net';
import { posix } from 'node:path';
import * as hostid from '#shared/host/hostid.ts';
import { Reader, write } from '#shared/lib/streamio.ts';
import {
  hidden,
  HIDDEN_LABEL,
  type CoreChatActivity,
  type CoreInventory,
  type CoreInventoryUnknownReason,
} from '#shared/proto/agentproto/index.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import { coreKindOf, type Hello, type Terminal } from '#shared/proto/hc/index.ts';
import { dialWithHello } from './hidden.ts';

export function activity(status: chat.HostStatus | undefined, address: string): CoreChatActivity {
  if (
    !status ||
    status.proto !== chat.PROTO ||
    status.terminalId !== address ||
    !Array.isArray(status.sessions) ||
    status.sessions.length !== status.liveAgents
  )
    return 'unknown';
  if (
    status.busy === true ||
    status.ending > 0 ||
    status.sessions.some(
      (s) => s?.starting || s?.state === chat.State.Working || s?.state === chat.State.Waiting || s?.state === chat.State.Starting,
    )
  )
    return 'busy';
  return status.busy === false && status.ending === 0 && status.sessions.every((s) => s?.state === chat.State.Idle) ? 'idle' : 'unknown';
}

async function chatActivity(socket: string, address: string, signal: AbortSignal): Promise<CoreChatActivity> {
  const c = connect(posix.join(posix.dirname(socket), chat.SOCKET_NAME));
  const abort = () => c.destroy();
  c.on('error', () => {});
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const reader = new Reader(c);
    const hello = JSON.parse((await chat.readLine(reader, 64 << 10)).toString()) as chat.Hello;
    if (hello.host?.proto !== chat.PROTO || !Number.isSafeInteger(hello.host.pid) || hello.host.pid <= 1) return 'unknown';
    await write(c, chat.line({ op: chat.Op.HostStatus }));
    const result = JSON.parse((await chat.readLine(reader)).toString()) as chat.Response;
    if (!result.ok || result.hostStatus?.pid !== hello.host.pid) return 'unknown';
    return activity(result.hostStatus, address);
  } catch {
    return 'unknown';
  } finally {
    signal.removeEventListener('abort', abort);
    c.destroy();
  }
}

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
      const hosts: string[] = [];
      for (const t of list.terminals) {
        if (!t || typeof t.address !== 'string' || !t.address) return unknown('incomplete');
        if (t.state === 'finished') continue;
        if (t.state !== 'live') return unknown('incomplete');
        if (hidden(t.name ?? '', t.labels?.[HIDDEN_LABEL] ?? '')) hosts.push(t.address);
        else live++;
      }
      const chatHosts = hosts.length;
      const observedActivity = chatHosts ? (chatHosts === 1 ? await chatActivity(socket, hosts[0]!, signal) : 'unknown') : undefined;
      const doc = await conn.call<{ version: number; value: unknown }>('doc.get', { name: layout }, { signal });
      if (!Number.isSafeInteger(doc.version) || doc.version < 0 || doc.value === undefined || (doc.version > 0 && doc.value === null))
        return unknown('incomplete');
      const layoutVersion = doc.version;
      if (coreKindOf(hello) === 'internal') {
        return {
          instance,
          host,
          state: 'internal',
          live,
          chatHosts,
          ...(observedActivity !== undefined ? { chatActivity: observedActivity } : {}),
          layoutVersion,
        };
      }
      if (live === 0 && chatHosts === 0) {
        return {
          instance,
          host,
          state: 'legacy-empty',
          live: 0,
          chatHosts: 0,
          layoutVersion,
        };
      }
      return {
        instance,
        host,
        state: 'legacy-occupied',
        live,
        chatHosts,
        ...(observedActivity !== undefined ? { chatActivity: observedActivity } : {}),
        layoutVersion,
      };
    } finally {
      conn.close();
    }
  } catch {
    // A missing socket, a changed build or an interrupted read remains unknown.
    return unknown('unreachable');
  }
}
