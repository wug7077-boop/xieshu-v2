import { issueCard } from '../domain/issue-card.mjs';
import { openIssue } from '../github/api.mjs';
import { readRepoFile } from '../github/project-remote.mjs';

export async function readIssueForIntake(project, number) {
  const observed = await openIssue(project.repository, number, {verifyRepository: true});
  if (project.issueAdmission !== 'required') return {observed};
  const card = issueCard(project.repository, number, observed);
  if (card.document) {
    const {path, commit} = card.document;
    const file = await readRepoFile(project.repository, path, commit)
      .catch(error => { throw new Error('无法读取独立方案：' + path, {cause: error}); });
    if (!file?.text.trim() || !/^[a-f0-9]{40}$/.test(file.sha)) throw new Error('无法读取独立方案：' + path);
    card.document.blob = file.sha;
  }
  return {observed, card};
}
