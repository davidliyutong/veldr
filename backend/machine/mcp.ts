// The SDK owns MCP negotiation, framing and request cancellation. Both
// machine commands must also wait for cancelled handlers to release their
// sockets and child processes before the command exits.
import type { Readable, Writable } from 'node:stream';
import { Pending } from '#shared/lib/wait.ts';
import { VERSION } from '#shared/proto/agentproto/index.ts';
import { Server, type CallToolRequest, type CallToolResult, type ListToolsRequest, type ListToolsResult } from '#shared/vendor/mcp.ts';
import { StdioServerTransport } from '#shared/vendor/mcpStdio.ts';
import { dialUnix } from './sockets.ts';

export const MAX_MCP_LINE = 4 << 20;
export const dialMcpSocket = (path: string) => (signal: AbortSignal) => dialUnix(path, signal);

export type ServeMcp<O> = (options: O, input: Readable, output: Writable, signal: AbortSignal) => Promise<void>;

export function mcpServer<O>(tools: {
  name: string;
  instructions: string;
  list(o: O, params: ListToolsRequest['params'], signal: AbortSignal): Promise<ListToolsResult>;
  call(o: O, params: CallToolRequest['params'], signal: AbortSignal): Promise<CallToolResult>;
}): ServeMcp<O> {
  return async (o, input, output, signal) => {
    if (signal.aborted) return;
    const server = new Server(
      { name: tools.name, version: VERSION },
      { capabilities: { tools: { listChanged: false } }, instructions: tools.instructions },
    );
    const calls = new Pending();
    server.setRequestHandler('tools/list', (request, ctx) => calls.track(tools.list(o, request.params, ctx.mcpReq.signal)));
    server.setRequestHandler('tools/call', (request, ctx) => calls.track(tools.call(o, request.params, ctx.mcpReq.signal)));
    const closed = new Promise<void>((resolve) => {
      server.onclose = resolve;
    });
    let failure: Error | undefined;
    server.onerror = (error) => {
      // Only an oversized buffer ends the transport. Other protocol errors
      // belong to a single message.
      if (error.message.startsWith('ReadBuffer exceeded maximum size')) failure = error;
    };
    const transport = new StdioServerTransport(input, output, { maxBufferSize: MAX_MCP_LINE });
    const stop = () => void server.close();
    signal.addEventListener('abort', stop, { once: true });
    try {
      await server.connect(transport);
      if (signal.aborted) stop();
      await closed;
    } finally {
      signal.removeEventListener('abort', stop);
      await calls.idle();
    }
    if (failure) throw failure;
  };
}
