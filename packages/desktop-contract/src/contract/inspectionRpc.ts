import type { InspectionResult, InspectionOutput } from './inspection';

// Same declarations for MCP dispatch, tool discovery and the offline inventory.
export function layoutOperations(listName: string, readName: string, description: string) {
  return [
    {
      op: 'window.list',
      name: listName,
      description,
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      op: 'layout.read',
      name: readName,
      description:
        'Read the workspace layout, selected pane and panels, visible plugin and view IDs, keyboard focus region and bounds in CSS pixels at the listed revision.',
      inputSchema: {
        type: 'object',
        properties: {
          window: { type: 'string' },
          revision: { type: 'integer', minimum: 1 },
        },
        required: ['window', 'revision'],
        additionalProperties: false,
      },
    },
  ] as const;
}
const layoutTools = layoutOperations('list_windows', 'read_layout', 'List the delegated window after approval.');
const timingTool = {
  ...layoutTools[1],
  name: 'sample_frame_timing',
  op: 'performance.sample',
  description: 'Sample twelve frame intervals at the listed revision.',
} as const;
const captureTool = {
  ...layoutTools[1],
  op: 'window.capture',
  name: 'capture_window',
  description: 'Capture the delegated desktop window with credential masking at its listed revision.',
} as const;
const capabilitiesTool = {
  ...layoutTools[1],
  op: 'window.capabilities',
  name: 'window_capabilities',
  description: 'Check available operations at the listed revision.',
} as const;
const sidebarTool = {
  ...layoutTools[1],
  op: 'sidebar.show',
  name: 'show_sidebar',
  description: 'Show the workspace sidebar in the focused window and save its visibility preference.',
} as const;
const activityTool = {
  ...layoutTools[1],
  op: 'panes.activity',
  name: 'read_pane_activity',
  description: 'Read visible terminal and agent status and editor change flags by layout index.',
} as const;
const pluginsTool = {
  ...layoutTools[1],
  op: 'plugins.list',
  name: 'list_plugins',
  description: 'List visible UI plugins and their switch and suspension states on the selected machine.',
} as const;
const applyPluginTool = {
  op: 'plugins.apply',
  name: 'apply_plugin_switch',
  description: 'Apply an application or current-machine plugin switch at the listed revision.',
  inputSchema: {
    type: 'object',
    properties: {
      window: { type: 'string' },
      revision: { type: 'integer', minimum: 1 },
      plugin: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          enabled: { type: ['boolean', 'null'] },
          scope: { type: 'string', enum: ['machine'] },
        },
        required: ['id', 'enabled'],
        additionalProperties: false,
      },
    },
    required: ['window', 'revision', 'plugin'],
    additionalProperties: false,
  },
} as const;
export const desktopLayoutOperations = [
  ...layoutTools,
  timingTool,
  captureTool,
  capabilitiesTool,
  sidebarTool,
  activityTool,
  pluginsTool,
  applyPluginTool,
] as const;

export const fixtureLayoutOperations = layoutOperations(
  'list_fixture_windows',
  'read_fixture_layout',
  'List the single delegated synthetic window.',
);

export function layoutMcp(
  request: (raw: unknown) => Promise<InspectionResult | InspectionOutput>,
  inspectionOperations: readonly (typeof desktopLayoutOperations)[number][] = desktopLayoutOperations,
  serverName = 'layout-inspection',
) {
  return inspectionTools(request, inspectionOperations, serverName, (value) =>
    value.ok && 'image' in value ? [{ type: 'image', ...value.image }] : [{ type: 'text', text: JSON.stringify(value) }],
  );
}

interface Operation {
  op: string;
  name: string;
  description: string;
  inputSchema: object;
}

export function inspectionTools<T extends { ok: boolean }>(
  request: (raw: unknown) => Promise<T>,
  inspectionOperations: readonly Operation[],
  serverName: string,
  content: (value: T) => object[] = (value) => [{ type: 'text', text: JSON.stringify(value) }],
) {
  const tools = inspectionOperations.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }));
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

  let initialized = false;
  return async (msg: unknown) => {
    const valid = record(msg) && msg.jsonrpc === '2.0' && typeof msg.method === 'string';
    const id = valid && (Number.isSafeInteger(msg.id) || (typeof msg.id === 'string' && msg.id.length <= 128)) ? msg.id : null;
    const error = (code: number, message: string) => ({
      jsonrpc: '2.0',
      id,
      error: { code, message },
    });
    if (!valid) return error(-32600, 'Invalid Request');
    if (!Object.hasOwn(msg, 'id')) return;
    if (id === null) return error(-32600, 'Invalid Request');
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    if (msg.method === 'initialize') {
      initialized = true;
      return reply({
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: serverName, version: '1' },
      });
    }
    if (!initialized) return error(-32002, 'Not initialized');
    if (msg.method === 'ping') return reply({});
    if (msg.method === 'tools/list') return reply({ tools });
    if (msg.method !== 'tools/call') return error(-32601, 'Method not found');
    const p = msg.params;
    if (!record(p)) return error(-32602, 'Invalid params');
    const args = p.arguments === undefined ? {} : p.arguments;
    if (!record(args) || Object.hasOwn(args, 'op')) return error(-32602, 'Invalid params');
    const op = inspectionOperations.find((tool) => tool.name === p.name)?.op;
    if (!op) return error(-32602, 'Invalid params');
    const value = await request({ op, ...args });
    return reply({ content: content(value), isError: !value.ok });
  };
}
