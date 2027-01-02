// Desktop IPC endpoint declarations owned by the inspection plugin.
// Consumed by the desktop main process, sandboxed preload, and plugin UI.
import { ALL_MODES, MAIN_ONLY, booleanSchema, voidSchema, type EndpointSpec } from '@workspace/desktop-contract/contract/schema';
import {
  inspectionAllowResultSchema,
  inspectionJobSchema,
  inspectionNextParamsSchema,
  inspectionRevokeParamsSchema,
  layoutScopeSchema,
} from '@workspace/desktop-contract/contract/inspection';

const mainWindow = { windows: MAIN_ONLY, modes: ALL_MODES };

export const desktopEndpoints = {
  allow: {
    ...mainWindow,
    name: 'inspection.allow',
    channel: 'desktop:plugin:inspection:allow',
    kind: 'call',
    params: layoutScopeSchema,
    result: inspectionAllowResultSchema,
    fallback: { ok: false } as const,
  },
  offer: {
    ...mainWindow,
    name: 'inspection.offer',
    channel: 'desktop:plugin:inspection:offer',
    kind: 'call',
    params: voidSchema,
    result: booleanSchema,
    fallback: false,
  },
  next: {
    ...mainWindow,
    name: 'inspection.next',
    channel: 'desktop:plugin:inspection:next',
    kind: 'call',
    params: inspectionNextParamsSchema,
    result: inspectionJobSchema,
    fallback: null,
  },
  revoke: {
    ...mainWindow,
    name: 'inspection.revoke',
    channel: 'desktop:plugin:inspection:revoke',
    kind: 'send',
    params: inspectionRevokeParamsSchema,
  },
  stop: {
    ...mainWindow,
    name: 'inspection.stop',
    channel: 'desktop:plugin:inspection:stop',
    kind: 'send',
    params: voidSchema,
  },
} as const satisfies Record<string, EndpointSpec<unknown, unknown>>;
