import { manageSessionHooks, planSessionHooks } from './session-hook-config.mjs';
import {
  communicationControlRoot,
  communicationDefinition,
  communicationEvents,
  deliverPending,
  runCommunicationHook,
} from './communication-hook-runtime.mjs';

export { deliverPending, runCommunicationHook };

export function planCommunicationHooks(action, targetDir, options = {}) {
  return manageCommunication(action, targetDir, options, planSessionHooks);
}

export function manageCommunicationHooks(action, targetDir, options = {}) {
  return manageCommunication(action, targetDir, options, manageSessionHooks);
}

function manageCommunication(action, targetDir, options, operate) {
  return communicationEvents.flatMap(spec => {
    if (options.event && spec.event !== options.event) return [];
    const agents = spec.agents.filter(agent => !options.agents || options.agents.includes(agent));
    return agents.length ? [operate(action, targetDir, {
      controlRoot: communicationControlRoot, ...options, agents, definition: communicationDefinition(spec),
    })] : [];
  });
}
