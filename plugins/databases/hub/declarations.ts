import { manifest } from '../manifest.gen.ts';
import { declareWorkbench } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES, databasesProtocol } from '../protocol.ts';
export const declarations = declareWorkbench(manifest, {
  machineProtocol: databasesProtocol,
  errorCodes: ERROR_CODES,
});
