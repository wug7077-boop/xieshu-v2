import { parse } from 'yaml';
import { api } from './api.mjs';
import { readCandidateCheck } from './candidate-check.mjs';
import { readRepoFile, refTip, repositoryInfo, workflowPath } from './project-remote.mjs';

export async function observeProject(project, request = api) {
  const repo = await repositoryInfo(project.repository, request);
  if (repo.full_name?.toLowerCase() !== project.repository.toLowerCase() || !Number.isSafeInteger(repo.id)) {
    throw new Error('GitHub 返回的仓库身份与项目清单不符');
  }
  const baseSha = await refTip(project.repository, project.baseBranch, request);
  if (!baseSha) throw new Error('项目清单指定的目标分支不存在或不可读');
  const file = await readRepoFile(repo.full_name, workflowPath(project), baseSha, request);
  return {repo, baseSha, file};
}

export function inspectWorkflow(text, project) {
  let definition;
  try { definition = parse(text); }
  catch { return 'workflow YAML 无法解析'; }
  const events = definition?.on;
  const pull = events && typeof events === 'object' && !Array.isArray(events) &&
    Object.hasOwn(events, 'pull_request');
  if (events !== 'pull_request' && !(Array.isArray(events) && events.includes('pull_request')) && !pull) {
    return 'workflow 没有配置 pull_request 事件';
  }
  if (pull && typeof events.pull_request === 'object' && events.pull_request !== null) {
    const {types, branches, 'branches-ignore': ignored} = events.pull_request;
    if (Array.isArray(types) && (!types.includes('opened') || !types.includes('synchronize'))) {
      return 'pull_request 需覆盖首次开 PR 和候选更新';
    }
    const supportedPattern = value => typeof value === 'string' && value.length > 0 && !/[+\[\]\\]/.test(value) &&
      !value.slice(1).includes('!');
    const matchPattern = (branch, raw) => {
      const pattern = raw.startsWith('!') ? raw.slice(1) : raw;
      const escaped = pattern.replace(/[.^$()|{}]/g, '\\$&')
        .replace(/\*\*/g, '\0')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\0/g, '.*');
      return new RegExp(`^${escaped}$`).test(branch);
    };
    const matchesFilter = (values, branch) => {
      let matched = false;
      for (const value of values) {
        if (value.startsWith('!')) {
          if (matchPattern(branch, value)) matched = false;
        } else if (matchPattern(branch, value)) {
          matched = true;
        }
      }
      return matched;
    };
    const inspectable = values => Array.isArray(values) && values.length > 0 && values.every(supportedPattern);
    if (inspectable(branches) && !matchesFilter(branches, project.baseBranch) ||
        inspectable(ignored) && matchesFilter(ignored, project.baseBranch)) {
      return 'workflow 分支过滤排除了项目目标分支';
    }
  }
  const jobs = Object.entries(definition?.jobs ?? {}).filter(([id, job]) => (job?.name ?? id) === project.job);
  if (jobs.length !== 1) return 'workflow 缺少唯一匹配的必需 job 显示名';
  return null;
}

export async function proveCandidate(project, number, sha, request = api, options = {}) {
  if (!Number.isSafeInteger(number) || number < 1 || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('需要有效 PR 编号及完整候选 SHA');
  const pull = await request(project.repository, 'pulls/' + number);
  const matches = pull.number === number && pull.state === 'open' && pull.base?.ref === project.baseBranch &&
    pull.base.repo?.full_name?.toLowerCase() === project.repository.toLowerCase() &&
    pull.head?.repo?.full_name?.toLowerCase() === project.repository.toLowerCase() &&
    pull.head.sha === sha;
  if (!matches) return {status: 'stale', pr: number, sha};
  const candidateWorkflow = await readRepoFile(project.repository, workflowPath(project), sha, request);
  const check = await readCandidateCheck({repository: pull.head.repo.full_name, branch: pull.head.ref, base: project.baseBranch,
    workflow: project.workflow, jobName: project.job, pr: number, sha}, {head: sha, checkUrl: null}, request, options);
  return {...check, pr: number, sha, prUrl: pull.html_url, workflowBlob: candidateWorkflow?.sha ?? null};
}

export function workflowMetadata(project, request = api) {
  return request(project.repository, 'actions/workflows/' + encodeURIComponent(project.workflow));
}
