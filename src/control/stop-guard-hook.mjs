import { hasActiveRepoSessionHook, manageSessionHooks, planSessionHooks, userHookCodexRegistry } from './session-hook-config.mjs';
import {
  buildStopGuardRepoHookOptions,
  defaultStopHookRegistry,
  inspectStopGuardBinding,
  runStopGuardHook,
  stopGuardControlRoot,
  stopHookDefinition,
  stopHookRegistry,
  usesDefaultStopRegistry,
} from './stop-guard-runtime.mjs';

export {
  defaultStopHookRegistry,
  inspectStopGuardBinding,
  runStopGuardHook,
  stopHookRegistry,
  usesDefaultStopRegistry,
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

export function hasActiveRepoStopGuard(top, agent, filename, options = {}) {
  const resolved = buildStopGuardRepoHookOptions(top, agent, filename, options, userHookCodexRegistry);
  if (!resolved) return false;
  return hasActiveRepoSessionHook(top, agent, stopHookDefinition, resolved);
}
