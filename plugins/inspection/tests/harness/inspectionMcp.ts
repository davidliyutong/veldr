import { fixtureLayoutOperations, layoutMcp } from '../../../../packages/desktop-contract/src/contract/inspectionRpc.ts';
export const inspectionOperations = fixtureLayoutOperations;
export const inspectionMcp = (request: Parameters<typeof layoutMcp>[0]) =>
  layoutMcp(request, fixtureLayoutOperations, 'fixture-inspection');
