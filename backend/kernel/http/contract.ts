import type { Operation } from '#shared/plugins/operations.ts';

export type Owner = 'ui' | 'backend';
export type EndpointKind = 'http' | 'ws' | 'proxy';
export type EventChannel = '/ws' | '/api/ui/ws';

export interface WsEventOwnership {
  readonly type: string;
  readonly direction: 'in' | 'out';
  readonly owner: Owner;
  readonly channel: EventChannel;
}

export interface DeclaredRoute {
  readonly method: string;
  readonly path: string;
  readonly kind: EndpointKind;
  readonly owner: Owner;
  readonly operation?: Operation;
  readonly subOp?: string;
  readonly machineParam?: string;
}
