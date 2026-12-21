// A stand-in for the agent's vault socket in the MCP server's tests: each
// connection gets one request, which answer() answers as the hub would
// (null: never, until the server leaves), recording the requests.
import { createServer, type Server, type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Reader, writeLine } from '../../../../../backend/shared/lib/streamio.ts';
import type { VaultRequest, VaultResponse } from '../../../../../backend/shared/proto/agentproto/index.ts';

export interface FakeHub {
  path: string;
  seen: VaultRequest[];
  /** Connections that left before an answer, which the hub takes as a
   * denial. */
  left: number;
  close(): void;
}

export async function fakeHub(answer: (req: VaultRequest) => VaultResponse | null): Promise<FakeHub> {
  const dir = mkdtempSync(join(tmpdir(), 'vc-'));
  const path = join(dir, 'vault.sock');
  const hub: FakeHub = { path, seen: [], left: 0, close: () => {} };
  const server: Server = createServer((c: Socket) => {
    c.on('error', () => {});
    void (async () => {
      const r = new Reader(c);
      let req: VaultRequest;
      try {
        req = JSON.parse(await r.line(1 << 20)) as VaultRequest;
      } catch {
        return c.destroy();
      }
      hub.seen.push(req);
      const resp = answer(req);
      if (resp) {
        await writeLine(c, resp).catch(() => {});
        c.end();
        return;
      }
      // Waits for the user, until the requester leaves.
      r.release()
        .resume()
        .once('close', () => hub.left++);
    })();
  });
  await new Promise<void>((res) => server.listen(path, res));
  hub.close = () => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return hub;
}
