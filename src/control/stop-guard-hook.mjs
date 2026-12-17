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

export function planStopGuardHooks(action, targetDir, options = {}) {
  return planSessionHooks(action, targetDir, {
    ...options,
    controlRoot: options.controlRoot ?? stopGuardControlRoot,
    definition: stopHookDefinition,
  });
}

export function manageStopGuardHooks(action, targetDir, options = {}) {
  return manageSessionHooks(action, targetDir, {
    ...options,
    controlRoot: options.controlRoot ?? stopGuardControlRoot,
    definition: stopHookDefinition,
  });
}
