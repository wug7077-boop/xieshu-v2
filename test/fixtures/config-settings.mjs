import { randomUUID } from 'node:crypto';
import { writeContainerConfig } from '../../src/control/container-config.mjs';
import { openProjectStore, projectStorePath } from '../../src/control/project-store.mjs';

function target(store, {repository, containerId}) {
  const projectId = repository && store.projectIdentity(repository).projectId;
  if (containerId) return [store.containerConfigOverride, store.putContainerConfigOverride, [projectId, containerId]];
  if (projectId) return [store.projectConfig, store.putProjectConfig, [projectId]];
  return [store.globalConfig, store.putGlobalConfig, []];
}

export function putSetting(store, path, value, scope = {}) {
  const [read, put, ids] = target(store, scope);
  return put(...ids, {set: {[path]: value}}, {expectedRevision: read(...ids).revision});
}

export async function setSetting(path, value, {filename, repository, containerId} = {}) {
  const store = openProjectStore(filename ?? await projectStorePath());
  try {
    const [read, , ids] = target(store, {repository, containerId});
    return writeContainerConfig(store, containerId ? 'container' : repository ? 'project' : 'global', {
      repository, containerId, expectedRevision: read(...ids).revision, operationKey: randomUUID(), set: {[path]: value},
    });
  } finally { store.close(); }
}
