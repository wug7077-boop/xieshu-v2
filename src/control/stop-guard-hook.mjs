import { manageSessionHooks, planSessionHooks } from './session-hook-config.mjs';
import {
  inspectStopGuardBinding,
  runStopGuardHook,
  stopGuardControlRoot,
  stopHookDefinition,
} from './stop-guard-runtime.mjs';

export {
  inspectStopGuardBinding,
  runStopGuardHook,
};

export function planStopGuardHooks(action, options = {}) {
  return planSessionHooks(action, {
    ...options,
    controlRoot: options.controlRoot ?? stopGuardControlRoot,
    definition: stopHookDefinition,
  });
}

export function manageStopGuardHooks(action, options = {}) {
  return manageSessionHooks(action, {
    ...options,
    controlRoot: options.controlRoot ?? stopGuardControlRoot,
    definition: stopHookDefinition,
  });
}
