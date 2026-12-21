import { manifest } from '../manifest.gen.ts';
import { declareWorkbench } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES, searchProtocol } from '../protocol.ts';
export const declarations = declareWorkbench(manifest, {
  machineProtocol: searchProtocol,
  errorCodes: ERROR_CODES,
});
