import { readContainerConfig, writeContainerConfig } from './container-config.mjs';
import { prepareAgentProfileMutation } from './agent-profiles.mjs';
import { prepareFlowPluginState, prepareIssueReviewSettings } from './flow-plugins.mjs';
import { projectLifecycle } from './project-lifecycle.mjs';

// Authentication is checked again inside the write transaction, after any installing-project PR readback.
export function workbenchCommands(store) {
  const projects = projectLifecycle(store);
  return async (commandType, {operationKey, ...payload}, grant, authorize, {read = false} = {}) => {
    if (commandType.startsWith('config/')) {
      const scope = commandType.slice('config/'.length);
      return read ? readContainerConfig(store, scope, payload, authorize)
        : writeContainerConfig(store, scope, {operationKey, ...payload}, {actorScope: grant.id, authorize});
    }
    const command = {scopeKey: 'workbench-commands', actorScope: grant.id, operationKey, commandType, payload};
    const withAuthorization = action => store.transaction(() => {
      authorize();
      return action();
    });
    const commit = apply => operationKey === undefined
      ? withAuthorization(apply)
      : store.executeCommand(command, apply, {beforeMatch: authorize});
    if (commandType === 'flow-plugins/state') {
      return commit(() => prepareFlowPluginState(payload.id, payload.enabled, payload)(store));
    }
    if (commandType === 'flow-plugins/configure') {
      const { agent, model, effort, repository } = payload;
      return commit(() => prepareIssueReviewSettings({ agent, model, effort }, { repository })(store));
    }
    if (commandType === 'agents/profiles') {
      return commit(() => prepareAgentProfileMutation(payload)(store));
    }
    if (commandType === 'projects/pause') {
      // A completed pause must replay even if the project has since entered another onboarding cycle.
      if (operationKey !== undefined) {
        const previous = withAuthorization(() => store.matchingCommandReceipt(command));
        if (previous) return previous.receipt;
      }
      return projects.pause(payload.repository, commit);
    }
    if (commandType === 'projects/path-allowlist') {
      return projects.setPathAllowlist(payload.repository, payload.enabled, payload.paths, commit);
    }
    throw new TypeError('未知工作台控制命令');
  };
}
