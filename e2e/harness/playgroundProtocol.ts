// Only the synthetic Playground process imports these operations. No target
// can be supplied by address, page handle, filesystem path or selector.
import { inspectionTools } from '../../packages/desktop-contract/src/contract/inspectionRpc.ts';

export type Grants = { capture?: boolean; interact?: boolean };
export type Target = { window: string; revision: number };
export type Summary = {
  scene: string;
  fixture: string;
  expanded: boolean;
  focused: boolean;
  hint: boolean;
  bounds: { x: number; y: number; width: number; height: number };
};
export type PlaygroundResult =
  | { ok: false; error: 'unavailable' | 'invalid_request' | 'forbidden' | 'stale_target' }
  | { ok: true; windows: Target[] }
  | { ok: true; target: Target; state: Summary; elapsedMs: number; png?: string };

const targetSchema = {
  type: 'object',
  properties: { window: { type: 'string' }, revision: { type: 'integer', minimum: 1 } },
  required: ['window', 'revision'],
  additionalProperties: false,
};
export const playgroundOperations = [
  {
    op: 'window.list',
    name: 'list_playground_windows',
    permission: 'read',
    description: 'List the isolated sample window.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    op: 'sample.read',
    name: 'read_playground',
    permission: 'read',
    description: 'Read sample state and command bounds.',
    inputSchema: targetSchema,
  },
  {
    op: 'sample.focus',
    name: 'focus_playground_command',
    permission: 'interact',
    description: 'Focus the sample command to show its hint.',
    inputSchema: targetSchema,
  },
  {
    op: 'sample.expand',
    name: 'expand_playground_command',
    permission: 'interact',
    description: 'Expand the sample command.',
    inputSchema: targetSchema,
  },
  {
    op: 'sample.collapse',
    name: 'collapse_playground_command',
    permission: 'interact',
    description: 'Collapse the sample command.',
    inputSchema: targetSchema,
  },
  {
    op: 'sample.capture',
    name: 'capture_playground',
    permission: 'capture',
    description: 'Capture one PNG of this synthetic viewport.',
    inputSchema: targetSchema,
  },
] as const;

export type SampleOperation = Exclude<(typeof playgroundOperations)[number]['op'], 'window.list'>;
export function permitted(permission: (typeof playgroundOperations)[number]['permission'], grants: Grants) {
  return permission === 'read' || grants[permission] === true;
}
export function playgroundMcp(request: (raw: unknown) => Promise<PlaygroundResult>, grants: Grants) {
  return inspectionTools(
    request,
    playgroundOperations.filter((operation) => permitted(operation.permission, grants)),
    'playground',
    (result) => {
      if (result.ok && 'png' in result && result.png) {
        const { png, ...summary } = result;
        return [
          { type: 'text', text: JSON.stringify(summary) },
          { type: 'image', data: png, mimeType: 'image/png' },
        ];
      }
      return [{ type: 'text', text: JSON.stringify(result) }];
    },
  );
}
