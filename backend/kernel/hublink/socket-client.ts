import { connectSocket } from '../../shared/proto/hublink/socket.ts';
import type { PairedDevice } from '../../../packages/hub-contract/src/remote.ts';
import type { CloudOwnerResult, SocketOwnerRequest } from './socket-owner.ts';

type Payload<R extends SocketOwnerRequest> = R extends { op: 'cloud' }
  ? CloudOwnerResult
  : R extends { op: 'pair' }
    ? { device: PairedDevice }
    : R extends { action: 'list' }
      ? { devices: PairedDevice[] }
      : { revoked: string; disconnected: number };
export type SocketOwnerResponse<R extends SocketOwnerRequest = SocketOwnerRequest> =
  ({ ok: true; hubId: string; pubkey: string } & Payload<R>) | { ok: false; error: string; message: string };

/** One command per connection, sent without the relay prefix. */
export async function callSocketOwner<R extends SocketOwnerRequest>(
  socketPath: string,
  req: R,
  { timeoutMs = 5000 }: { timeoutMs?: number } = {},
): Promise<SocketOwnerResponse<R>> {
  const expected = req.op === 'cloud' ? 'cloud' : req.op === 'pair' ? 'device' : req.action === 'list' ? 'devices' : 'revoked';
  return ownerRequest<SocketOwnerResponse<R>>(socketPath, req, timeoutMs, expected);
}

export function workspaceReport(socketPath: string, details = false) {
  return ownerRequest<import('../../shared/host/report.ts').WorkspaceReport>(
    socketPath,
    { op: 'workspace', ...(details && { details }) },
    5000,
    'traffic',
  );
}

async function ownerRequest<Response>(
  socketPath: string,
  req: SocketOwnerRequest | { op: 'workspace'; details?: boolean },
  timeoutMs: number,
  expected: string,
) {
  const transport = await connectSocket(socketPath, { relayed: false, timeoutMs });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<Response>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`socket-owner command timed out after ${timeoutMs}ms`)), timeoutMs);
      timer.unref?.();
      transport.onClose((reason) => reject(new Error(`client.sock closed before reply: ${reason}`)));
      transport.lanes.control.onMessage((msg) => {
        try {
          const reply = JSON.parse(Buffer.from(msg.buffer, msg.byteOffset, msg.byteLength).toString('utf8'));
          if (typeof reply?.ok !== 'boolean' || (reply.ok && !(expected in reply))) throw new Error('invalid socket-owner reply');
          resolve(reply);
        } catch (error) {
          reject(error);
        }
      });
      transport.lanes.control.send(Buffer.from(JSON.stringify(req)));
    });
  } finally {
    clearTimeout(timer);
    transport.close('done');
  }
}
