export { captureLayoutWrite, captureTab, captureView } from '../workbench/layoutTarget';
import { capturePlacement } from '../actions/context';
import { capturePluginAction } from './registry';
import { serviceRegistry, type ServiceToken } from './platform/services';

// Capture when creating the choice. Cold activation can replace a stub
// but must never move an existing action to a new registration or machine.
export function captureServiceTarget<T>(machine: string, source: string, token: ServiceToken<T>) {
  const owners = capturePluginAction(machine, source, token.pluginId);
  if (!owners) return;
  const placed = capturePlacement(machine);
  let binding = serviceRegistry.binding(token);
  const current = () => placed() && owners() && (!binding || binding === serviceRegistry.binding(token));
  return {
    current,
    peek: () => (current() ? binding?.impl : undefined),
    async resolve(signal?: AbortSignal) {
      if (signal?.aborted || !current()) return;
      const resolved = binding ?? (await serviceRegistry.resolveBinding(token, signal));
      if (signal?.aborted || !resolved || !current() || resolved !== serviceRegistry.binding(token)) return;
      binding = resolved;
      return resolved.impl;
    },
  };
}

export function captureServiceAction<T>(machine: string, source: string, token: ServiceToken<T>, run: (api: T) => void) {
  const target = captureServiceTarget(machine, source, token);
  if (!target) return;
  return async () => {
    const api = target.peek() ?? (await target.resolve());
    if (api !== undefined && target.current()) run(api);
  };
}

export {
  capturePlacement,
  closeCount,
  dirname,
  focusDom,
  guardClose,
  withReviewedClose,
  holdFor,
  lostText,
  openBeside,
  originOf,
  paneDirectory,
  quotedNames,
  report,
  type CloseOptions,
  whenLoaded,
} from '../actions/context';
