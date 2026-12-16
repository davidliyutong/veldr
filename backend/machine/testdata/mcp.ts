// Exercise the real SDK transport one JSON-RPC line at a time. Tests also
// send raw requests to control cancellation and EOF independently.
import { expect } from 'bun:test';
import { PassThrough } from 'node:stream';
import { Reader } from '#shared/lib/streamio.ts';
import type { ServeMcp } from '../mcp.ts';

export type McpReply = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
export const initialize = (protocolVersion = '2025-06-18') => ({
  protocolVersion,
  capabilities: {},
  clientInfo: { name: 'test', version: '1' },
});

export function mcpClients<O>(serve: ServeMcp<O>) {
  const clients: Array<() => Promise<Error | null>> = [];
  function start(options: O) {
    const input = new PassThrough();
    const output = new PassThrough();
    const reader = new Reader(output);
    const ac = new AbortController();
    let id = 0;
    const done = serve(options, input, output, ac.signal).then(
      () => null,
      (error: Error) => error,
    );
    const close = () => {
      ac.abort();
      input.end();
      return done;
    };
    clients.push(close);
    const send = (message: unknown) => input.write(JSON.stringify(message) + '\n');
    const call = async (method: string, params?: unknown) => {
      const requestId = ++id;
      send({ jsonrpc: '2.0', id: requestId, method, params });
      const reply = JSON.parse(await reader.line(64 << 20)) as McpReply;
      expect(reply.jsonrpc).toBe('2.0');
      expect(reply.id).toBe(requestId);
      return reply;
    };
    const init = async () => {
      const reply = await call('initialize', initialize());
      send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      return reply;
    };
    const tool = async (name: string, args?: unknown) => {
      const { result } = await call('tools/call', { name, arguments: args });
      expect(result).toBeDefined();
      return { text: result.content[0].text as string, isError: result.isError === true };
    };
    return { input, send, call, init, tool, close, done };
  }
  return { start, close: () => Promise.all(clients.splice(0).map((close) => close())) };
}
