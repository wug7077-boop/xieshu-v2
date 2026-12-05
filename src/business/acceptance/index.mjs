import { communicationThreadId } from '../../domain/communication.mjs';
import { projectDigest } from '../../domain/project.mjs';
import { acceptanceDefinition } from './definition.mjs';

export { acceptanceDefinition };
export const acceptanceContainerId = acceptanceDefinition.businessType;

export function acceptanceDigest({repository, baseBranch, containers}) {
  const config = containers?.[acceptanceContainerId];
  return projectDigest({repository, baseBranch, ...(config !== undefined && {containers: {[acceptanceContainerId]: config}})});
}

export function acceptanceSubject(repository, projectId, issue) {
  return communicationThreadId(repository, {
    issue, projectId, containerId: acceptanceContainerId, instanceId: 'issue:' + issue,
  });
}

export function acceptanceScope(binding) {
  const {businessType, issue, projectId, containerId, instanceId} = binding;
  return businessType === acceptanceDefinition.businessType ? {businessType, issue, projectId, containerId, instanceId} : {};
}

// The caller provides the registry and holds its synchronous admission transaction.
export function reserveAcceptanceInstance(store, project, scope, profileDigest) {
  const {projectId, containerId, instanceId, issue, threadId} = scope;
  const container = store.container(projectId, containerId) ?? store.putContainer({
    projectId, containerId, name: 'default', businessType: acceptanceDefinition.businessType,
    config: project.profile.containers?.[acceptanceContainerId] ?? {},
  });
  if (container.state !== 'active' || container.businessType !== acceptanceDefinition.businessType) {
    throw new Error('只读验收容器当前不可接单');
  }
  if (store.instance(projectId, containerId, instanceId)) throw new Error('只读验收实例已登记');
  return store.putInstance({projectId, containerId, instanceId, externalRef: 'issue:' + issue,
    legacyThreadId: threadId, definitionVersion: acceptanceDefinition.version, pinnedConfigDigest: profileDigest});
}

export function finishAcceptanceInstance(store, scope, conclusion) {
  const {projectId, containerId, instanceId, threadId} = scope;
  const instance = store.instance(projectId, containerId, instanceId);
  if (instance?.legacyThreadId !== threadId || instance.state !== 'active') return;
  store.putInstance({projectId, containerId, instanceId, state: 'closed',
    data: {...instance.data, ...(conclusion && {report: conclusion})}});
}
