// Pi gives an mcp.json entry priority over an extension registration.
// A new name per process avoids selecting a user's same-named server.
// The arguments here come only from the host's built-in server factory.
import { randomBytes } from 'node:crypto';
import { constants, fstatSync, lstatSync, readSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { closeQuietly, openNoLinks } from '../../../../backend/machine/sys/fs.ts';
import { Code } from '../../../../backend/shared/proto/chatproto/index.ts';
import { COLLAB_MCP_SERVER_NAME } from '../../../../backend/shared/contracts/managedMcp.ts';
import type { StartParams } from '../adapter.ts';
import { failure, object } from './rpc.ts';

export const bridgeName = /^bridge-v[0-9]+-[0-9a-f]{24}\.mjs$/;

export function installBridge(dir: string, p: Pick<StartParams, 'builtinCollabMcpName' | 'mcpServers'>) {
  const server = p.mcpServers?.[0];
  if (!p.builtinCollabMcpName && !p.mcpServers?.length) return;
  if (
    !server ||
    p.mcpServers?.length !== 1 ||
    server.name !== COLLAB_MCP_SERVER_NAME ||
    server.name !== p.builtinCollabMcpName ||
    !isAbsolute(server.command) ||
    Object.keys(server.env).length
  )
    throw failure(Code.Unsupported);
  const nonce = randomBytes(12).toString('hex');
  const name = server.name + '-' + nonce.slice(0, 12);
  const marker = 'bridge-' + nonce;
  const file = join(dir, 'bridge-v1-' + nonce + '.mjs');
  const config = JSON.stringify({ command: server.command, args: server.args, timeout: server.toolTimeoutSec, exposure: 'direct' });
  const source = Buffer.from(
    [
      'export default function(pi){',
      'pi.registerMcpServer(' + JSON.stringify(name) + ',' + config + ');',
      'pi.registerCommand(' + JSON.stringify(marker) + ',{handler:async()=>{}});',
      '}',
    ].join('\n'),
  );
  const denied = () => failure(Code.NotAllowed);
  const checkDir = () => {
    const st = lstatSync(dir);
    if (realpathSync(dir) !== dir || !st.isDirectory() || st.uid !== process.getuid!() || st.mode & 0o077) throw denied();
    return st;
  };
  const parent = checkDir();
  const fd = openNoLinks(file, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o400);
  let inode: bigint;
  try {
    writeFileSync(fd, source);
    inode = fstatSync(fd, { bigint: true }).ino;
  } finally {
    closeQuietly(fd);
  }
  function verify() {
    try {
      const st = checkDir();
      if (st.dev !== parent.dev || st.ino !== parent.ino) throw denied();
      const reader = openNoLinks(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const entry = fstatSync(reader, { bigint: true });
        if (
          !entry.isFile() ||
          entry.ino !== inode ||
          entry.uid !== BigInt(process.getuid!()) ||
          entry.nlink !== 1n ||
          (entry.mode & 0o777n) !== 0o400n ||
          entry.size !== BigInt(source.length)
        )
          throw denied();
        const bytes = Buffer.alloc(source.length);
        if (readSync(reader, bytes, 0, bytes.length, 0) !== bytes.length || !bytes.equals(source)) throw denied();
      } finally {
        closeQuietly(reader);
      }
    } catch {
      throw denied();
    }
  }
  return {
    file,
    verify,
    ready(data: unknown) {
      verify();
      if (
        !object(data) ||
        !Array.isArray(data.commands) ||
        !data.commands.some((c) => object(c) && c.source === 'extension' && c.name === marker)
      )
        throw failure(Code.Unsupported);
    },
    remove() {
      verify();
      unlinkSync(file);
    },
  };
}
