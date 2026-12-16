// One administrative observation. Keep all terminal metadata, documents and
// chat contents local. Incomplete answers never establish an empty core.
import { connect } from 'node:net';
import { posix } from 'node:path';
import * as hostid from '#shared/host/hostid.ts';
import { Reader, write } from '#shared/lib/streamio.ts';
import { hidden, HIDDEN_LABEL, type CoreInventory } from '#shared/proto/agentproto/index.ts';
import * as chat from '#shared/proto/chatproto/index.ts';
import { coreKindOf, type Hello, type Terminal } from '#shared/proto/hc/index.ts';
import { dialWithHello } from './hidden.ts';

export function activity(status: chat.HostStatus | undefined, address: string): CoreInventory['chatActivity'] {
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

async function chatActivity(socket: string, address: string, signal: AbortSignal): Promise<CoreInventory['chatActivity']> {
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
  const info: CoreInventory = { instance, host: hostid.id(), state: 'unknown' };
  if (!expected?.core?.id) return info;
  const timeout = AbortSignal.timeout(5000);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  try {
    const { hello, conn } = await dialWithHello(socket, signal);
    try {
      if (hello.core?.id !== expected.core.id || hello.version !== expected.version || coreKindOf(hello) !== coreKindOf(expected))
        return info;
      const list = await conn.call<{ terminals?: Terminal[] }>('terminal.list', {}, { signal });
      if (!Array.isArray(list.terminals)) return info;
      let live = 0;
      const hosts: string[] = [];
      for (const t of list.terminals) {
        if (!t || typeof t.address !== 'string' || !t.address) return info;
        if (t.state === 'finished') continue;
        if (t.state !== 'live') return info;
        if (hidden(t.name ?? '', t.labels?.[HIDDEN_LABEL] ?? '')) hosts.push(t.address);
        else live++;
      }
      info.live = live;
      info.chatHosts = hosts.length;
      if (hosts.length) info.chatActivity = hosts.length === 1 ? await chatActivity(socket, hosts[0]!, signal) : 'unknown';
      const doc = await conn.call<{ version: number; value: unknown }>('doc.get', { name: layout }, { signal });
      if (!Number.isSafeInteger(doc.version) || doc.version < 0 || doc.value === undefined || (doc.version > 0 && doc.value === null))
        return info;
      info.layoutVersion = doc.version;
      info.state = coreKindOf(hello) === 'internal' ? 'internal' : live + hosts.length ? 'legacy-occupied' : 'legacy-empty';
    } finally {
      conn.close();
    }
  } catch {
    // A missing socket, a changed build or an interrupted read remains unknown.
  }
  return info;
}
