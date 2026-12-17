import { layoutMcp, layoutOperations } from '../../../../packages/desktop-contract/src/contract/inspectionRpc.ts';
export const inspectionOperations = layoutOperations(
  'list_fixture_windows',
  'read_fixture_layout',
  'List the single delegated synthetic window.',
);
export const inspectionMcp = (request: Parameters<typeof layoutMcp>[0]) => layoutMcp(request, inspectionOperations, 'fixture-inspection');
