import { readContainerConfig, writeContainerConfig } from './container-config.mjs';
import { prepareAgentProfileMutation } from './agent-profiles.mjs';
import { approveIssue } from './issue-approval.mjs';
import { projectLifecycle } from './project-lifecycle.mjs';

// Authentication is checked again inside the write transaction, after any installing-project PR readback.
export function workbenchCommands(store, { request, now } = {}) {
  const projects = projectLifecycle(store, ...(request ? [{request}] : []));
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
    if (commandType === 'projects/issue-approval') {
      const replayReceipt = () => operationKey === undefined
        ? null
        : withAuthorization(() => store.matchingCommandReceipt(command));
      const previous = replayReceipt();
      if (previous) return previous.receipt;
      try {
        return await approveIssue(payload.repository, payload.issue, payload.revision, payload.decisionId, {
          store,
          commit,
          request,
          now,
          source: {type: 'workbench', actorScope: grant.id},
          finalizeThread: true,
        });
      } catch (error) {
        // A concurrent original request with the same operationKey may have committed while
        // this retry was fetching GitHub (e.g., before GitHub drifted to R2 or needs-attention).
        const committed = replayReceipt();
        if (committed) return committed.receipt;
        throw error;
      }
    }
    throw new TypeError('未知工作台控制命令');
  };
}
