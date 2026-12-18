import { createHash } from 'node:crypto';
import { communicationError, communicationRepository, validateOperationKey } from '../domain/communication.mjs';
import { containerConfigContract, containerConfigFields, resolveContainerConfig } from '../platform/contracts/container-config.mjs';
import {
  DEFAULT_GLOBAL_CONFIG, DEFAULT_PROJECT_CONFIG, configError, configValue,
  globalConfigFields, projectConfigFields, resolveGlobalConfig, resolveProjectConfig,
} from '../platform/contracts/platform-settings.mjs';
import { isConfigAuthoritative } from './config-authority.mjs';

function authority(store) {
  const authorityPhase = store.configAuthorityPhase();
  return {authorityPhase, writable: isConfigAuthoritative(authorityPhase)};
}

export function requireConfigWriteAuthority(store) {
  const phase = authority(store);
  if (!phase.writable) {
    throw communicationError(409, 'config-authority-legacy', '当前阶段由旧配置提供权威，新配置只读', phase);
  }
  return phase;
}

function configTarget(store, scope, {repository, containerId}, {writable}) {
  if (scope === 'global' && repository === undefined && containerId === undefined) {
    return {
      current: store.globalConfig,
      put: store.putGlobalConfig,
      view(document) {
        const {values: effective, sources: source} = resolveGlobalConfig(document);
        return {declared: DEFAULT_GLOBAL_CONFIG, effective, source, mandatoryNodes: []};
      },
    };
  }
  if (!(scope === 'project' && containerId === undefined ||
      scope === 'container' && typeof containerId === 'string' && containerId.trim())) {
    throw communicationError(400, 'invalid-config-scope', '配置范围与仓库、容器参数不匹配');
  }
  repository = communicationRepository(repository);
  const registration = store.configRegistration(repository, {legacy: !writable});
  if (!registration) throw communicationError(404, 'config-project-not-found', '配置所属项目不存在');
  const {project, projectId, containers: registeredContainers} = registration;
  if (scope === 'project') {
    return {
      current: () => store.projectConfig(projectId),
      put: (patch, options) => store.putProjectConfig(projectId, patch, options),
      view(document) {
        const {values: effective, sources: source} = resolveProjectConfig(document);
        const containers = registeredContainers
          .filter(row => row.state !== 'tombstone' && containerConfigContract(row.businessType))
          .map(({containerId, businessType, name}) => ({containerId, businessType, name}));
        return {repository, projectId, declared: DEFAULT_PROJECT_CONFIG, effective, source, mandatoryNodes: [], containers};
      },
    };
  }
  const container = registeredContainers.find(row => row.containerId === containerId);
  if (!container || container.state === 'tombstone') {
    throw communicationError(404, 'config-container-not-found', '配置所属容器不存在');
  }
  const {businessType, config: declared} = container;
  return {
    current: () => store.containerConfigOverride(projectId, containerId),
    put: (patch, options) => store.putContainerConfigOverride(projectId, containerId, patch, options),
    view(document) {
      const {values, sources, guardFloor, effectivePathFloor} = resolveContainerConfig({
        businessType, declared, overrides: document, projectConfig: store.projectConfig(projectId).document,
        projectPathPolicy: project.pathPolicy,
      });
      const effective = {...values, guardFloor: guardFloor.effective};
      const source = {...sources, guardFloor: guardFloor.overrides ? 'container'
        : guardFloor.declared ? 'declared' : 'platform/project'};
      return {repository, projectId, containerId, businessType, declared, effective, source,
        mandatoryNodes: guardFloor.mandatoryNodes, effectivePathFloor: effectivePathFloor ?? null};
    },
  };
}

function configView(scope, target, phase, {document, revision}) {
  const view = target.view(document);
  const effectiveRevision = createHash('sha256').update(JSON.stringify({
    values: view.effective, source: view.source, mandatoryNodes: view.mandatoryNodes, pathFloor: view.effectivePathFloor,
  })).digest('hex');
  return {...phase, scope, ...view, overrides: document, revision, effectiveRevision};
}

function fieldsForView(scope, view) {
  if (scope === 'global') return globalConfigFields();
  if (scope === 'project') return projectConfigFields();
  return containerConfigFields(view.businessType);
}

export function readContainerConfig(store, scope, input = {}, authorize) {
  return store.readSnapshot(() => {
    authorize?.();
    const phase = authority(store);
    const target = configTarget(store, scope, input, phase);
    const view = configView(scope, target, phase, target.current());
    return {...view, fields: fieldsForView(scope, view)};
  });
}

export function writeContainerConfig(store, scope, {operationKey, expectedRevision, repository, containerId, ...patch},
  {actorScope = 'local-cli', authorize} = {}) {
  let phase;
  return store.executeCommand({
    scopeKey: 'container-config', actorScope, operationKey, commandType: 'config/' + scope,
    payload: {repository, containerId, expectedRevision, ...patch},
  }, () => {
    // Historical documents and idempotent receipts remain readable. New writes must not revive V1 dispatch.
    if (scope !== 'global' && (Object.keys(patch.set ?? {}).some(key => key === 'candidates' || key.startsWith('candidates.')) ||
        Array.isArray(patch.unset) && patch.unset.some(key => key === 'candidates' || String(key).startsWith('candidates.')))) {
      throw communicationError(410, 'dual-candidate-retired', '双候选派发已退役，历史配置仅供回读');
    }
    const target = configTarget(store, scope, {repository, containerId}, phase);
    try {
      const result = target.put(patch, {expectedRevision});
      const view = configView(scope, target, phase, result);
      const gitHooksPath = 'gitHooks.installationRequested';
      if (view.effective.gitHooks?.installationRequested === true &&
          (patch.set?.[gitHooksPath] === true || configValue(patch.set, gitHooksPath) === true ||
            patch.unset?.some(path => path === gitHooksPath || path === 'gitHooks')) &&
          store.injectionLease()?.intent === 'uninstall') {
        throw communicationError(409, 'uninstall-active', '共享 Git Hook 正在卸载，暂不能启用需求');
      }
      return {...view, changed: result.changed};
    } catch (error) {
      if (error.code === 'config-revision-conflict') error.code = 'revision-conflict';
      throw error;
    }
  }, {beforeMatch() {
    authorize?.();
    phase = requireConfigWriteAuthority(store);
    validateOperationKey(operationKey);
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      throw configError('invalid-config-revision', 'expectedRevision 须为非负安全整数');
    }
    if (!Object.hasOwn(patch, 'set') && !Object.hasOwn(patch, 'unset')) {
      throw configError('invalid-config-patch', '配置修改需要 set 或 unset');
    }
    if (Object.keys(patch).some(key => key !== 'set' && key !== 'unset')) {
      throw configError('invalid-config-patch', '配置补丁仅支持 set 和 unset');
    }
  }});
}
