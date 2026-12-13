import { existsSync } from 'node:fs';
import { containerConfigContract, resolveContainerConfig } from '../platform/contracts/container-config.mjs';
import { configValue, resolveGlobalConfig, resolveProjectConfig } from '../platform/contracts/platform-settings.mjs';
import { openProjectStore, projectStorePath } from './project-store.mjs';

const defaultContainer = 'single-pr-default';
const gitHooksSetting = 'gitHooks.installationRequested';
const snapshot = (store, read) => store?.readSnapshot ? store.readSnapshot(read) : read();

function globalSetting(store, path) {
  return configValue(resolveGlobalConfig(store?.globalConfig().document).values, path);
}

function projectSetting(store, repository, path, containerId) {
  const projectId = typeof store?.projectIdentity === 'function'
    ? store.projectIdentity(repository)?.projectId
    : undefined;
  const projectConfig = projectId ? store.projectConfig(projectId).document : undefined;
  const container = projectId && containerId && store.container(projectId, containerId);
  const definition = container && container.state !== 'tombstone' && containerConfigContract(container.businessType);
  if (container && path === gitHooksSetting && !definition?.fields.includes(path)) return {value: false};
  if (definition?.fields.includes(path)) {
    const project = store.get(repository);
    const {values, sources} = resolveContainerConfig({
      businessType: container.businessType, declared: container.config,
      overrides: store.containerConfigOverride(projectId, containerId).document, projectConfig,
      projectPathPolicy: project?.pathPolicy, projectPathAllowlist: project?.pathAllowlist,
    });
    return {value: configValue(values, path), source: sources[path]};
  }
  const {values, sources} = resolveProjectConfig(projectConfig);
  return {value: configValue(values, path), source: sources[path]};
}

export async function readExecutionConfig(filename, read) {
  const storePath = filename ?? await projectStorePath({required: false});
  if (!storePath || !existsSync(storePath)) return read(null);
  const store = openProjectStore(storePath, {readOnly: true});
  try {
    return store.readSnapshot(() => read(store));
  } finally {
    store.close();
  }
}

export function issueRevisionAdmissionSetting(store, repository, containerId = defaultContainer) {
  return snapshot(store, () => {
    const {value, source} = projectSetting(store, repository, 'admission.requireApprovedRevision', containerId);
    return {value, source: source === 'explicit' ? 'project' : source};
  });
}

export function isIssueRevisionAdmissionEnabled(store, repository, containerId = defaultContainer) {
  return issueRevisionAdmissionSetting(store, repository, containerId).value;
}

export function isRequirementClarificationEnabled(store, repository) {
  return snapshot(store, () => projectSetting(store, repository, 'clarification.enabled').value);
}

export function isIssueReviewEnabled(store, repository, containerId = defaultContainer) {
  return snapshot(store, () => projectSetting(store, repository, 'review.dispatchEnabled', containerId).value);
}

export function issueReviewMaxRounds(store, repository, containerId = defaultContainer) {
  return snapshot(store, () => {
    const {value, source} = projectSetting(store, repository, 'review.maxReviewRounds', containerId);
    return {maxReviewRounds: value, source: source === 'default' ? 'default' : 'explicit'};
  });
}

export function isWorktreeDisplayNameEnabled(store) {
  return snapshot(store, () => globalSetting(store, 'orca.worktreeDisplayName'));
}

export function isDualCandidateEnabled(store, repository, containerId = defaultContainer) {
  return snapshot(store, () => projectSetting(store, repository, 'candidates.dualCandidate', containerId).value);
}

export function isProjectGitHooksEnabled(store, repository, containerId) {
  return snapshot(store, () => projectSetting(store, repository, gitHooksSetting, containerId).value);
}

export function isStopGuardEnabled(store, repository) {
  return snapshot(store, () => projectSetting(store, repository, 'guards.stop.enabled').value);
}

export function operatorInteractionChannel(store) {
  return snapshot(store, () => globalSetting(store, 'interaction.operatorChannel'));
}
