import { manifest } from '../manifest.gen.ts';
import { declareWorkbench } from '../../../backend/plugin-api/plugin.ts';
import { ERROR_CODES, latexProtocol } from '../protocol.ts';
export const declarations = declareWorkbench(manifest, {
  machineProtocol: latexProtocol,
  errorCodes: ERROR_CODES,
});
