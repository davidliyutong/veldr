import { afterEach, describe, expect, test } from 'bun:test';
import { extended } from '../../../../backend/shared/testdata/extended.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dialMcpSocket, MAX_MCP_LINE } from '../../../../backend/machine/mcp.ts';
import { initialize, mcpClients } from '../../../../backend/machine/testdata/mcp.ts';
import type { VaultRequest, VaultResponse } from '../../../../backend/shared/proto/agentproto/index.ts';
import { waitFor } from '../../../../backend/kernel/testing.ts';
import { serveMcp } from '../mcp.ts';
import { commandProbe, survivors } from './testdata/procs.ts';
import { fakeHub, type FakeHub } from './testdata/fakehub.ts';

const hubs: FakeHub[] = [];
const clients = mcpClients(serveMcp);
afterEach(async () => {
  await clients.close();
  for (const hub of hubs.splice(0)) hub.close();
});

async function hub(answer: (req: VaultRequest) => VaultResponse | null): Promise<FakeHub> {
  const c = await fakeHub(answer);
  hubs.push(c);
  return c;
}

const client = (path: string) => clients.start({ dial: dialMcpSocket(path) });

describe('the MCP server', () => {
  test('speaks MCP: the handshake, the tools and their calls', async () => {
    const fc = await hub((req): VaultResponse => {
      switch (req.tool) {
        case 'list':
          return { ok: true, variables: [{ name: 'TOKEN', description: 'd' }] };
        case 'get':
          return req.names![0] === 'MISSING' ? { ok: false, code: 'not_found', error: 'no' } : { ok: true, values: { TOKEN: 'tok-123' } };
      }
      return { ok: true, values: { TOKEN: 'tok-123', SECRET: 'hunter2hunter2' } };
    });
    const c = clients.start({ dial: dialMcpSocket(fc.path), client: 'claude', terminal: 't7' });

    let r = await c.call('initialize', initialize('2025-03-26'));
    expect(r.result.protocolVersion).toBe('2025-03-26');
    expect(r.result.capabilities.tools).toBeDefined();
    expect(r.result.serverInfo.name).toEndWith('-vault');
    expect(r.result.instructions).toContain('run_with_env');
    // The revisions the SDK knows negotiate; one it does not know gets
    // the newest.
    for (const v of ['2025-06-18', '2024-11-05']) {
      r = await c.call('initialize', initialize(v));
      expect(r.result.protocolVersion).toBe(v);
    }
    r = await c.call('initialize', initialize('1999-01-01'));
    expect(r.result.protocolVersion >= '2025-06-18').toBe(true);
    // A notification gets no response: the next line answers the ping.
    c.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect((await c.call('ping')).result).toEqual({});
    r = await c.call('tools/list', {});
    expect(r.result.tools.map((t: { name: string }) => t.name)).toEqual(['list_variables', 'get_variable', 'run_with_env']);
    expect(r.result.tools[0].inputSchema).toEqual({ type: 'object', properties: {} });
    expect(r.result.tools[2].inputSchema.required).toEqual(['command', 'names']);
    expect((await c.call('nope')).error.code).toBe(-32601);

    let t = await c.tool('list_variables');
    expect(t.isError).toBe(false);
    expect(t.text).toContain('"TOKEN"');
    const first = fc.seen.at(-1)!;
    expect([first.client, first.terminal, first.cwd]).toEqual(['claude', 't7', process.cwd()]);
    t = await c.tool('get_variable', { name: 'TOKEN' });
    expect(t).toEqual({ text: 'tok-123', isError: false });
    t = await c.tool('get_variable', { name: 'MISSING' });
    expect(t.isError).toBe(true);
    expect(t.text.startsWith('not_found')).toBe(true);
    t = await c.tool('run_with_env', {
      command: `echo "token=$TOKEN"; echo "secret=$SECRET" >&2; printf %s "$SECRET" | cut -c1-6`,
      names: ['TOKEN', 'SECRET'],
    });
    expect(t.isError).toBe(false);
    expect(t.text).toContain('exit status: 0');
    expect(t.text).toContain('token=***');
    expect(t.text).toContain('secret=***');
    expect(t.text).not.toContain('tok-123');
    expect(t.text).not.toContain('hunter2hunter2');
    // Masking is not a guarantee: a part of a value is shown.
    expect(t.text).toContain('hunter');
    const env = fc.seen.at(-1)!;
    expect([env.tool, env.names?.length]).toEqual(['env', 2]);
    // Arguments a tool does not take are refused, nothing is asked or run.
    const asked = fc.seen.length;
    expect((await c.call('tools/call', { name: 'run_with_env', arguments: { command: 'true' } })).error.code).toBe(-32602);
    expect((await c.call('tools/call', { name: 'get_variable', arguments: {} })).error.code).toBe(-32602);
    expect((await c.call('tools/call', { name: 'nope', arguments: {} })).error.code).toBe(-32602);
    expect(fc.seen.length).toBe(asked);

    // The server ends when its input does.
    c.input.end();
    expect(await c.done).toBeNull();
  });

  test("the hub's refusals and an absent agent reach the model as the tool's errors", async () => {
    const fc = await hub(() => ({ ok: false, code: 'vault_locked', error: 'the vault is locked' }));
    let c = client(fc.path);
    await c.init();
    let t = await c.tool('get_variable', { name: 'X' });
    expect(t.isError).toBe(true);
    expect(t.text).toContain('vault_locked');
    c = client(join(tmpdir(), 'no-such-dir-x', 'vault.sock'));
    await c.init();
    t = await c.tool('list_variables');
    expect(t.isError).toBe(true);
    expect(t.text.startsWith('unavailable')).toBe(true);
  });

  extended("the hub's limits bound run_with_env's command", async () => {
    const fc = await hub(() => ({ ok: true, values: { K: 'v' }, run: { timeout: 1, max_timeout: 2, max_output: 50 } }));
    const c = client(fc.path);
    await c.init();
    let t = await c.tool('run_with_env', { command: 'yes abcdefghij | head -c 5000', names: ['K'] });
    expect(t.text).toContain('[output truncated: 50 of 5000 bytes]');
    // The call's own timeout, under the hub's longest.
    t = await c.tool('run_with_env', { command: 'sleep 30', names: ['K'], timeout: 0.2 });
    expect(t.isError).toBe(true);
    expect(t.text).toContain('timed out after 200ms');
    // The hub's longest bounds the call's.
    t = await c.tool('run_with_env', { command: 'sleep 30', names: ['K'], timeout: 3600 });
    expect(t.text).toContain('timed out after 2000ms');
  });

  // A call the client cancels while it
  // waits for the user's approval ends: its request to the hub goes away
  // (the hub takes it as a denial) and it gets no response.
  test('a cancelled call leaves the hub and gets no response', async () => {
    const fc = await hub(() => null);
    const c = client(fc.path);
    await c.init();
    c.send({ jsonrpc: '2.0', id: 'call-7', method: 'tools/call', params: { name: 'get_variable', arguments: { name: 'KEY' } } });
    await waitFor('request reached fake hub', () => fc.seen.length > 0);
    c.send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 'call-7' } });
    await waitFor('cancelled request left fake hub', () => fc.left > 0);
    expect(fc.left).toBe(1);
    // The next line answers the ping: the cancelled call has none.
    expect((await c.call('ping')).result).toEqual({});
  });

  for (const stop of ['cancel', 'EOF'] as const)
    extended(`${stop} kills a running command and its background child`, async () => {
      const fc = await hub(() => ({ ok: true, values: { V: 'secret' } }));
      const c = client(fc.path);
      await c.init();
      const probe = commandProbe();
      c.send(probe.request);
      const pids = await probe.pids();
      if (stop === 'cancel') {
        c.send({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: probe.request.id, reason: 'the user pressed Esc' },
        });
      } else {
        c.input.end();
        expect(await c.done).toBeNull();
      }
      expect(await survivors(pids)).toEqual([]);
      if (stop === 'cancel') expect((await c.call('ping')).result).toEqual({});
    });

  test('a line longer than the server takes ends it with an error', async () => {
    const c = client('/unused');
    c.input.write('{"x":"' + 'a'.repeat(MAX_MCP_LINE) + '"}\n');
    expect(await c.done).toBeInstanceOf(Error);
  });
});
