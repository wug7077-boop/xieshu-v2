import { existsSync } from 'node:fs';
import { projectDigest } from '../../../../src/domain/project.mjs';
import { openProjectStore, projectStorePath } from '../../../../src/control/project-store.mjs';

function issueModeFor(profile, registered) {
  return registered?.issuePolicy ?? registered?.profile.issueAdmission ?? profile.issueAdmission ?? 'off';
}

export async function projectIssueMode(profile, {filename} = {}) {
  const storePath = filename ?? await projectStorePath({required: false});
  if (!storePath || !existsSync(storePath)) return issueModeFor(profile);
  const store = openProjectStore(storePath, {readOnly: true});
  try { return issueModeFor(profile, store.get(profile.repository)); }
  finally { store.close(); }
}

export async function managedProjectPin(profile, operationId) {
  const filename = await projectStorePath({required: false});
  if (!filename || !existsSync(filename)) return undefined;
  const store = openProjectStore(filename);
  try {
    const row = store.operation(profile.repository, operationId);
    if (!row) return undefined;
    if (row.profileDigest !== projectDigest(profile)) {
      throw new Error('需使用原项目清单续办');
    }
    return row.managed;
  } finally { store.close(); }
}
