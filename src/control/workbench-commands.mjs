import { prepareFlowPluginState } from './flow-plugins.mjs';
import { projectLifecycle } from './project-lifecycle.mjs';

// Authentication is checked again inside the write transaction, after any installing-project PR readback.
export function workbenchCommands(store) {
  const projects = projectLifecycle(store);
  return async (commandType, {operationKey, ...payload}, grant, authorize) => {
    const command = {scopeKey: 'workbench-commands', actorScope: grant.id, operationKey, commandType, payload};
    const withAuthorization = action => store.transaction(() => {
      authorize();
      return action();
    });
    const commit = apply => withAuthorization(() =>
      operationKey === undefined ? apply() : store.executeCommand(command, apply));
    if (commandType === 'flow-plugins/state') {
      return commit(() => prepareFlowPluginState(payload.id, payload.enabled, payload)(store));
    }
    if (commandType === 'projects/pause') {
      // A completed pause must replay even if the project has since entered another onboarding cycle.
      if (operationKey !== undefined) {
        const previous = withAuthorization(() => store.matchingCommandReceipt(command));
        if (previous) return previous.receipt;
      }
      return projects.pause(payload.repository, commit);
    }
    throw new TypeError('未知工作台控制命令');
  };
}
