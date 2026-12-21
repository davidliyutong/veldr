import { dialMcpSocket } from '../../../../backend/machine/mcp.ts';
import { mcpClients } from '../../../../backend/machine/testdata/mcp.ts';
import { serveCollabMcp, type CollabMcpOptions } from '../mcp.ts';
import type { SocketRequest } from '../relay.ts';

export const TOOLS = [{ name: 'whoami', description: 'Identify this agent session.', inputSchema: { type: 'object', properties: {} } }];
export const listed = (req: SocketRequest) => ({ jsonrpc: '2.0', id: req.rpc.id, result: { tools: TOOLS } });
export const ok = (req: SocketRequest, body: Record<string, unknown>) => ({
  jsonrpc: '2.0',
  id: req.rpc.id,
  result: { content: [{ type: 'text', text: JSON.stringify(body) }], structuredContent: body, isError: false },
});

export function collabClients() {
  const servers = mcpClients(serveCollabMcp);
  const client = async (path: string, session = 'chat_1', options: Partial<CollabMcpOptions> = {}) => {
    const c = servers.start({ dial: dialMcpSocket(path), session, ...options });
    const handshake = await c.init();
    const tool = async (name = 'whoami', args: object = {}) => {
      const { text, isError } = await c.tool(name, args);
      return { isError, body: JSON.parse(text) as Record<string, unknown> };
    };
    return { ...c, handshake, tool };
  };
  return { client, close: servers.close };
}
