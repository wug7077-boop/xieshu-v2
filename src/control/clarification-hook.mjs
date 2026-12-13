import { manageSessionHooks, planSessionHooks } from './session-hook-config.mjs';
import {
  clarificationControlRoot,
  clarificationHookDefinition,
  clarificationHookRegistry,
  defaultClarificationHookRegistry,
  runClarificationHook,
} from './clarification-hook-runtime.mjs';

export {
  clarificationHookRegistry,
  defaultClarificationHookRegistry,
  runClarificationHook,
};

export function planClarificationHooks(action, targetDir, options = {}) {
  return planSessionHooks(action, targetDir, {
    controlRoot: clarificationControlRoot,
    ...options,
    definition: clarificationHookDefinition,
  });
}

export function manageClarificationHooks(action, targetDir, options = {}) {
  return manageSessionHooks(action, targetDir, {
    controlRoot: clarificationControlRoot,
    ...options,
    definition: clarificationHookDefinition,
  });
}
