import { manageSessionHooks, planSessionHooks } from './session-hook-config.mjs';
import {
  clarificationControlRoot,
  clarificationHookDefinition,
  runClarificationHook,
} from './clarification-hook-runtime.mjs';

export {
  runClarificationHook,
};

export function planClarificationHooks(action, options = {}) {
  return planSessionHooks(action, {
    controlRoot: clarificationControlRoot,
    ...options,
    definition: clarificationHookDefinition,
  });
}

export function manageClarificationHooks(action, options = {}) {
  return manageSessionHooks(action, {
    controlRoot: clarificationControlRoot,
    ...options,
    definition: clarificationHookDefinition,
  });
}
