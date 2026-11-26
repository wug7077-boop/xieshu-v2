import { issueCard } from '../domain/issue-card.mjs';
import { isValidRepository } from '../domain/project.mjs';
import { observeIssue, openIssue } from '../github/api.mjs';
import { readRepoFile } from '../github/project-remote.mjs';

export async function prepareIssueCard(repository, number, observed, request) {
  let card;
  try {
    card = issueCard(repository.toLowerCase(), number, observed);
    if (card.document) {
      const {path, commit} = card.document;
      const file = await readRepoFile(repository, path, commit, request)
        .catch(error => { throw new Error('无法读取独立方案：' + path, {cause: error}); });
      if (!file?.text.trim() || !/^[a-f0-9]{40}$/.test(file.sha)) throw new Error('无法读取独立方案：' + path);
      card.document.blob = file.sha;
    }
    return card;
  } catch (error) {
    const fields = card ?? error.issueFields;
    if (fields) error.issueObservation = {repository, issue: number, status: 'needs-attention',
      revision: fields.revision, reason: error.message, fields};
    throw error;
  }
}

export async function readIssueForIntake(project, number, {mode = project.issueAdmission, request} = {}) {
  const observed = await openIssue(project.repository, number, {verifyRepository: true, request});
  if (mode !== 'required') return {observed};
  return {observed, card: await prepareIssueCard(project.repository, number, observed, request)};
}

export async function previewIssue(repository, number, {request} = {}) {
  if (!isValidRepository(repository) || !Number.isSafeInteger(number) || number <= 0) {
    throw new Error('预览需要有效仓库和工单编号');
  }
  const {title, body, state} = await observeIssue(repository, number, {verifyRepository: true, includeClosed: true, request});
  const subject = {repository, issue: number, state};
  try {
    const card = await prepareIssueCard(repository, number, {title, body}, request);
    return {...subject, status: 'ready', card};
  } catch (error) {
    if (!error.issueObservation) throw error;
    return {...subject, ...error.issueObservation};
  }
}
