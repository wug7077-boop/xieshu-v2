import { issueTaskId } from '../domain/issue-task.mjs';
import { matchesPathPolicyBinding, validateScopeExtension } from '../domain/path-policy.mjs';
import { projectDigest } from '../domain/project.mjs';
import { readProjectScopeExtensions } from './project-scope-extensions.mjs';

export async function projectGates(registration, operations, registry) {
  if (!registration || !['active', 'paused'].includes(registration.state)) {
    throw new Error('需要已验收的接入项目');
  }
  const {profile, pathPolicy} = registration;
  const {repository, workflow, job, allowedPaths = []} = profile;
  const tasks = operations.flatMap(operation => {
    if (!['issueTaskIntake', 'parallelSliceCollection'].includes(operation.type) || operation.repository !== repository ||
        operation.onboardPlan !== registration.onboardPlan) return [];
    const issue = Number(/^issue-([1-9]\d*)-[a-f0-9]{24}-intake$/.exec(operation.id)?.[1]);
    if (!Number.isSafeInteger(issue)) return [];
    const workflowId = issueTaskId(repository, issue);
    if (operation.id !== workflowId + '-intake' || operation.workflowId !== operation.id) return [];
    if (operation.type === 'parallelSliceCollection') {
      return [{issue, workflowId, sliceCollection: true, policy: {state: 'off'}}];
    }
    const snapshot = operation.managed?.pathPolicy;
    let policy = {state: 'off'};
    if (snapshot) {
      try {
        if (!matchesPathPolicyBinding(snapshot, repository, workflowId, snapshot.digest)) throw new Error();
        policy = {state: 'pinned', ...snapshot};
      } catch {
        policy = {state: 'unavailable', reason: '登记的工单策略快照无法通过绑定校验'};
      }
    }
    return [{issue, workflowId, policy}];
  });
  const strict = tasks.filter(task => task.policy.mode === 'strict');
  if (strict.length) {
    const {scopeExtensions, scopeExtensionsUnavailable} = await readProjectScopeExtensions(repository);
    for (const task of strict) {
      try {
        const {state, ...policy} = task.policy;
        const extensions = scopeExtensions?.filter(entry => entry.taskId === task.workflowId &&
          entry.policyDigest === policy.digest && entry.version === policy.version);
        for (const entry of extensions ?? []) validateScopeExtension(policy, entry);
        if (extensions?.length) task.scopeExtensions = extensions;
        if (scopeExtensionsUnavailable) task.scopeExtensionsUnavailable = true;
      } catch { task.scopeExtensionsUnavailable = true; }
    }
  }
  // 未配置过的项目以接入清单的路径为初始白名单，开关关闭；不因此写入登记。
  return {repository, registry, workflow, job, allowedPaths, profileDigest: projectDigest(profile),
    pathPolicy: pathPolicy ?? null, pathAllowlist: registration.pathAllowlist ?? {enabled: false, paths: allowedPaths},
    tasks};
}
