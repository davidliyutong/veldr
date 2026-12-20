// This private endpoint is for the local CLI, including when remote access
// is disabled. It is never part of the client.sock relay or a paired session.
import { randomBytes } from 'node:crypto';
import { lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { ensurePrivateDirSync, runDir } from '#shared/host/hostdirs.ts';
import { read, write } from '#shared/host/userfile.ts';
import { MAX_ZIP } from '#shared/plugins/archive.ts';
import { connectSocket, listenSocket } from '#shared/proto/hublink/socket.ts';
import type { Transport } from '#shared/proto/hublink/transport.ts';
import { waitForResult } from '#shared/lib/wait.ts';
import { RpcError, RpcPeer, type BinaryPort, type Method } from '../../../packages/services/src/rpc.ts';
import { packageAction, type PackageAction, type PackageStatus, type PluginPackages } from './plugin-packages.ts';
import { SLUG } from '#shared/lib/brand.ts';

type Control = { run: Method<{ secret: string; request: PackageAction }, PackageStatus> };
const maxBytes = MAX_ZIP + 65536;
const maxMessage = maxBytes + 8;
const timeout = 90_000;
const secretPath = (dir: string) => join(dir, 'pkg.key');
const endpoint = (dir: string, secret: string) =>
  process.platform === 'win32' ? '\\\\.\\pipe\\' + SLUG + '-plugins-' + secret.slice(0, 24) : join(dir, 'pkg.sock');
function port(transport: Transport): BinaryPort {
  const lane = transport.lanes.control;
  return {
    listen(receive, closed) {
      transport.onClose(closed);
      lane.onMessage(receive);
    },
    send: (data) => lane.send(data),
    close: () => transport.close(),
  };
}

export async function servePackages(base: string, manager: PluginPackages) {
  const dir = runDir(base);
  ensurePrivateDirSync(dir);
  const secret = randomBytes(32).toString('hex');
  const path = endpoint(dir, secret);
  if (process.platform !== 'win32' && lstatSync(path, { throwIfNoEntry: false })?.isSocket() === false)
    throw Error('occupied plugin socket');
  const connections = new Set<Transport>();
  const server = await listenSocket(
    path,
    (transport) => {
      if (connections.size >= 8) return transport.close();
      connections.add(transport);
      const expiry = setTimeout(() => transport.close(), timeout);
      transport.onClose(() => {
        clearTimeout(expiry);
        connections.delete(transport);
      });
      let used = false;
      new RpcPeer<{}, Control>(
        port(transport),
        {
          async run(input, { bytes }) {
            if (used || input?.secret !== secret) throw new RpcError('refused');
            used = true;
            try {
              return { value: await manager.run(packageAction.parse(input.request), bytes) };
            } catch (error) {
              throw new RpcError(error instanceof Error ? error.message : 'plugin command failed');
            }
          },
        },
        { maxBytes },
      );
    },
    { maxMessage },
  );
  try {
    write(secretPath(dir), secret);
  } catch (error) {
    await server.close();
    throw error;
  }
  return async () => {
    const closed = server.close();
    for (const transport of connections) transport.close();
    rmSync(secretPath(dir), { force: true });
    await Promise.all([closed, manager.idle()]);
  };
}

export async function requestPackages(base: string, request: PackageAction, bytes?: Uint8Array) {
  const dir = runDir(base);
  const secret = read(secretPath(dir), { private: true, maxBytes: 64 }).data?.toString();
  if (!secret || !/^[a-f0-9]{64}$/.test(secret)) throw Error('plugin manager unavailable');
  const transport = await connectSocket(endpoint(dir, secret), { maxMessage, timeoutMs: 5000 });
  const rpc = new RpcPeer<Control, {}>(port(transport), {}, { maxBytes });
  try {
    const response = await waitForResult(rpc.call('run', { secret, request }, { bytes }), AbortSignal.timeout(timeout));
    return response.value;
  } finally {
    rpc.close();
  }
}
