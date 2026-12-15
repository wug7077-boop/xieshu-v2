import { readFile } from 'node:fs/promises';
import { machineCredential } from './communication-access.mjs';
import { communicationClient } from './communication-http.mjs';
import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';
import { listActiveWriters } from '../agents/writer-claims.mjs';
import { command, sourceRepo } from '../agents/native-orca.mjs';
import { requiredJob } from '../github/candidate-check.mjs';
import { api } from '../github/api.mjs';
import { inspectWorkflow, observeProject, workflowMetadata } from '../github/project-checks.mjs';
import { githubStatus, readRepoFile, refTip, repositoryInfo } from '../github/project-remote.mjs';
import { projectDigest, requireSinglePrProfile } from '../domain/project.mjs';

const item = (name, status, detail, evidence, injectionStatus) =>
  ({name, status, detail, ...(evidence && {evidence}), ...(injectionStatus && {injectionStatus})});
const sha = /^[a-f0-9]{40}$/;
export const isReadinessBlocker = check => check.blocking !== false && check.status !== 'pass';

export async function observeBasicProject(profile, request = api) {
  const {repository, baseBranch} = profile;
  const [repo, baseSha] = await Promise.all([repositoryInfo(repository, request), refTip(repository, baseBranch, request)]);
  if (!Number.isSafeInteger(repo?.id) || repo.full_name?.toLowerCase() !== repository.toLowerCase() ||
      repo.archived || repo.disabled || !sha.test(baseSha ?? '')) {
    throw new Error('无法核对未停用的 GitHub 仓库及目标分支');
  }
  return {repositoryId: repo.id, baseSha};
}

async function check(name, action) {
  try { return await action(); }
  catch { return item(name, 'unknown', '暂不可读，请核对来源、连接与权限'); }
}

export async function profileOnBase(change, profile, request = api) {
  const repository = await request(change.repository, '');
  if (repository.id !== change.repositoryId || repository.full_name?.toLowerCase() !== change.repository.toLowerCase()) return false;
  const tip = await refTip(change.repository, change.baseBranch, request);
  const file = tip && await readRepoFile(change.repository, change.path, tip, request);
  if (!file) return false;
  try { return projectDigest(JSON.parse(file.text)) === projectDigest(profile); }
  catch { return false; }
}

export async function inspectWiring(project, request = api) {
  const {repositoryId, workflowBlob, profileChange} = project;
  const profile = requireSinglePrProfile(project.profile);
  const observed = await observeProject(profile, request);
  const {repo, file, baseSha} = observed;
  const evidence = {baseSha, workflowBlob: file?.sha ?? null, workflowPath: '.github/workflows/' + profile.workflow};
  if (repo.id !== repositoryId || repo.archived || repo.disabled) {
    return {report: item('项目接入', 'blocked', '仓库身份变化、已停用或已归档', evidence), observed};
  }
  if (!sha.test(baseSha) || !file || workflowBlob && file.sha !== workflowBlob) {
    return {report: item('项目接入', 'blocked', file ? '目标分支 workflow 内容已变化' : '目标分支缺少登记的 workflow',
      evidence, file ? 'drifted' : 'missing'), observed};
  }
  const invalid = inspectWorkflow(file.text, profile);
  if (invalid) return {report: item('项目接入', 'blocked', invalid, evidence, 'drifted'), observed};
  const [metadata, profileReady] = await Promise.all([
    workflowMetadata(profile, request),
    profileChange ? profileOnBase(profileChange, profile, request) : true,
  ]);
  if (!profileReady) return {report: item('项目接入', 'blocked', '可信项目清单尚未入库或已变化', evidence, 'drifted'), observed};
  if (metadata.state !== 'active' || metadata.path !== '.github/workflows/' + profile.workflow) {
    return {report: item('项目接入', 'blocked', '登记 workflow 未启用或路径不符', evidence,
      metadata.path === evidence.workflowPath ? 'disabled' : 'drifted'), observed};
  }
  return {report: item('项目接入', 'pass', '目标分支、清单和 workflow 一致', evidence), observed};
}

async function temporalCheck(address) {
  const connection = await Connection.connect({address, connectTimeout: '5s'});
  try {
    await connection.workflowService.describeNamespace({namespace: 'default'});
    return item('Temporal', 'pass', '可连接交付使用的 default 命名空间', {address, namespace: 'default'});
  } finally { await connection.close(); }
}

async function accessCheck(profile, request) {
  const [issues, pulls, runs, branch, repository] = await Promise.all([
    request(profile.repository, 'issues?state=open&per_page=1'),
    request(profile.repository, 'pulls?state=open&per_page=1'),
    request(profile.repository, 'actions/runs?per_page=1'),
    request(profile.repository, 'branches/' + encodeURIComponent(profile.baseBranch)),
    request(profile.repository, ''),
  ]);
  if (!Array.isArray(issues) || !Array.isArray(pulls) || !Array.isArray(runs.workflow_runs) || branch.name !== profile.baseBranch) {
    return item('GitHub 访问', 'unknown', '工单、PR、Actions 或目标分支的响应无法核实');
  }
  if (repository.permissions?.push === false) return item('GitHub 访问', 'blocked', '当前身份缺少仓库写权限');
  if (repository.allow_merge_commit === false) return item('GitHub 访问', 'blocked', '仓库禁用了当前交付使用的 merge commit');
  const evidence = {protected: branch.protected === true, mergeCommit: repository.allow_merge_commit,
    pushPermission: repository.permissions?.push};
  if (branch.protected === true) {
    const ref = encodeURIComponent(profile.baseBranch);
    async function available(endpoint) {
      try { return await request(profile.repository, endpoint); }
      catch (error) {
        if ([403, 404].includes(githubStatus(error))) return null;
        throw error;
      }
    }
    const [rules, protection] = await Promise.all([
      available('rules/branches/' + ref),
      available('branches/' + ref + '/protection'),
    ]);
    if (!rules && !protection) return item('GitHub 访问', 'unknown', '目标分支已受保护，详细保护规则暂不可读', evidence);
    if (rules?.some(rule => rule.type === 'required_linear_history') ||
        protection?.required_linear_history?.enabled) {
      return item('GitHub 访问', 'blocked', '目标分支要求线性历史，与当前交付的直接 merge commit 不兼容', evidence);
    }
    evidence.rules = rules?.map(rule => rule.type) ?? [];
    evidence.mergeQueue = evidence.rules.includes('merge_queue');
    evidence.requiredChecks = protection?.required_status_checks?.contexts ??
      branch.protection?.required_status_checks?.contexts ?? [];
  }
  return item('GitHub 访问', 'pass', '可读取工单、PR、Actions 和目标分支；写权限由实际授权操作取证', evidence);
}

async function recentCi(project, request) {
  const {repository, baseBranch, workflow, job} = project.profile;
  const {workflow_runs: runs} = await request(repository, 'actions/workflows/' + encodeURIComponent(workflow) +
    '/runs?event=pull_request&per_page=20');
  const sameRepo = name => name?.toLowerCase() === repository.toLowerCase();
  let latest;
  for (const run of runs ?? []) {
    if (run.event !== 'pull_request' || !sha.test(run.head_sha) || !sameRepo(run.head_repository?.full_name)) continue;
    if (run.pull_requests?.length) {
      if (!run.pull_requests.some(pull => pull.base?.ref === baseBranch)) continue;
    } else {
      const pulls = await request(repository, 'commits/' + run.head_sha + '/pulls');
      const matches = pulls.filter(pull => sameRepo(pull.base?.repo?.full_name) && sameRepo(pull.head?.repo?.full_name) &&
        pull.head.sha === run.head_sha && pull.head.ref === run.head_branch);
      if (matches.length !== 1 || matches[0].base.ref !== baseBranch) continue;
    }
    latest = run;
    break;
  }
  if (!latest) return item('项目 CI', 'unknown', '最近 20 条运行中未找到同仓目标分支的 PR 检查');
  const evidence = {url: latest.html_url, updatedAt: latest.updated_at, sha: latest.head_sha, conclusion: latest.conclusion};
  if (latest.status !== 'completed') return item('项目 CI', 'pending', '最近一条 PR 的 CI 尚未完成', evidence);
  const observed = await requiredJob(repository, latest, job, latest.head_sha, request);
  if (!observed) return item('项目 CI', 'unknown', '最近一条运行没有匹配该 SHA 的唯一指定 job', evidence);
  return item('项目 CI', observed.conclusion === 'success' ? 'pass' : 'failed',
    '最近一条同仓 PR 的指定 job 结论为 ' + observed.conclusion,
    {...evidence, url: observed.html_url ?? evidence.url});
}

async function dependencyCheck(project, request) {
  if (!project.dependencyWorkflow) return item('项目依赖', 'unconfigured', '项目未登记依赖检查 workflow');
  const query = new URLSearchParams({branch: project.profile.baseBranch, per_page: '1'});
  const data = await request(project.profile.repository, 'actions/workflows/' +
    encodeURIComponent(project.dependencyWorkflow) + '/runs?' + query);
  const latest = data.workflow_runs?.[0];
  if (!latest) return item('项目依赖', 'unknown', '没有可读的依赖检查记录');
  const baseSha = await refTip(project.profile.repository, project.profile.baseBranch, request);
  const evidence = {url: latest.html_url, updatedAt: latest.updated_at, sha: latest.head_sha, conclusion: latest.conclusion};
  if (!baseSha || latest.head_sha !== baseSha) return item('项目依赖', 'stale', '最近一次记录的 SHA 与当前目标分支不同', evidence);
  if (latest.status !== 'completed') return item('项目依赖', 'pending', '依赖检查尚未完成', evidence);
  return item('项目依赖', latest.conclusion === 'success' ? 'pass' : 'failed', '已读取目标分支的依赖检查结果', evidence);
}

export async function inspectWakeSender(repository, env = process.env) {
  const credential = env.XIESHU_OPERATOR_CREDENTIAL
    ? JSON.parse(await readFile(env.XIESHU_OPERATOR_CREDENTIAL, 'utf8'))
    : machineCredential('operator', undefined, env);
  if (!credential) return item('4330 唤醒发件身份', 'unknown', '缺少只读巡检所需的操作员凭据');
  const service = await communicationClient(credential.api, {token: credential.token, timeout: 2000}).service();
  if (!service.repositories.some(repo => repo.toLowerCase() === repository.toLowerCase())) {
    return item('4330 唤醒发件身份', 'unknown', '当前凭据未获本仓库授权');
  }
  const state = service.senderHealth?.state;
  return item('4330 唤醒发件身份', ['ready','session-busy','session-unavailable'].includes(state) ? 'pass' : 'unknown',
    state ?? '网关尚未提供发件健康快照');
}

export async function projectHealth(project, {request = api, address,
  findOrca = sourceRepo, inspectTemporal = temporalCheck, inspectSender = inspectWakeSender} = {}) {
  const {profile} = project;
  const temporalAddress = address || process.env.TEMPORAL_ADDRESS || project.temporalAddress;
  const checks = await Promise.all([
    profile.workflow ? check('项目接入', async () => (await inspectWiring(project, request)).report) :
      check('项目接入', async () => {
        const observed = await observeBasicProject(profile, request);
        return observed.repositoryId === project.repositoryId
          ? item('项目接入', 'pass', '只读验收的仓库与目标分支一致', observed)
          : item('项目接入', 'blocked', '登记后的 GitHub 仓库身份已变化', observed);
      }),
    profile.workflow ? check('GitHub 访问', () => accessCheck(profile, request)) :
      check('GitHub 访问', async () => Array.isArray(await request(profile.repository, 'issues?state=open&per_page=1'))
        ? item('GitHub 访问', 'pass', '可读取工单')
        : item('GitHub 访问', 'unknown', '无法核实工单读取权限')),
    check('Orca', async () => {
      const repo = await findOrca(profile.repository, command);
      return item('Orca', 'pass', '已核对本机 Orca 源仓库及 Git origin', {repositoryId: repo.id, path: repo.path});

    }),
    check('4330 唤醒发件身份', () => inspectSender(profile.repository)).then(report => ({...report, blocking: false})),
    temporalAddress ? check('Temporal', () => inspectTemporal(temporalAddress)) :
      item('Temporal', 'unknown', '项目未登记 Temporal 地址，也未设置 TEMPORAL_ADDRESS'),
    profile.workflow ? check('项目 CI', () => recentCi(project, request)).then(report => ({...report, blocking: false})) :
      {...item('项目 CI', 'unconfigured', '项目未配置单 PR 容器'), blocking: false},
    check('项目依赖', () => dependencyCheck(project, request)).then(report => ({...report, blocking: false})),
  ]);
  return {checkedAt: new Date().toISOString(), checks};
}

const terminalWorkflowStatuses = new Set(['COMPLETED', 'FAILED', 'CANCELED', 'TERMINATED', 'TIMED_OUT']);

function matchesOperationType(operation, workflowType, binding, taskQueue) {
  if (operation.type !== 'issueTaskIntake') return workflowType === operation.type;
  if (!binding) return false;
  const acceptance = operation.intakeRequest?.acceptance ?? operation.acceptance;
  const coordinationOnly = operation.intakeRequest?.coordinationOnly ?? operation.coordinationOnly;
  if (operation.engineVersion === 'v2') {
    return workflowType === 'deliveryCoreV2' && !acceptance && !coordinationOnly &&
      (!operation.intakeRequest || operation.intakeRequest.engineVersion === 'v2') &&
      binding.engineVersion === 'v2' && !binding.acceptance && !binding.coordinationOnly &&
      binding.workflowId + '-intake' === operation.workflowId &&
      (operation.intakeRequest?.workflowId === undefined || binding.workflowId === operation.intakeRequest.workflowId) &&
      (operation.intakeRequest?.issue === undefined || binding.issue === operation.intakeRequest.issue) &&
      (taskQueue === undefined || taskQueue === 'xieshu-v2-' + operation.workflowId);
  }
  if (workflowType === 'issueTaskIntake') return true;
  if (workflowType === 'readOnlyAcceptance') {
    return acceptance === 'read-only' && !coordinationOnly &&
      binding.acceptance === 'read-only' && !binding.coordinationOnly;
  }
  return workflowType === 'issueCoordination' && coordinationOnly === true && !acceptance &&
    binding.coordinationOnly === true && !binding.acceptance;
}

export async function inspectOperations(operations) {
  const live = operations.filter(operation => operation.state === 'reserved' && !operation.discarded && operation.type !== 'writer');
  const observations = [];
  for (const [address, group] of Map.groupBy(live, operation => operation.address)) {
    let connection;
    try {
      connection = await Connection.connect({address, connectTimeout: '5s'});
      const client = new Client({connection});
      for (const operation of group) {
        try {
          if (operation.runId !== undefined && (typeof operation.runId !== 'string' || !operation.runId)) continue;
          const handle = operation.runId
            ? client.workflow.getHandle(operation.workflowId, operation.runId)
            : client.workflow.getHandle(operation.workflowId);
          const info = await handle.describe();
          if (operation.runId && info.runId !== operation.runId) continue;
          const statusName = info.status?.name;
          if (statusName !== 'RUNNING' && !terminalWorkflowStatuses.has(statusName)) continue;
          const {events} = await client.workflow.getHandle(operation.workflowId, info.runId).fetchHistory();
          const start = events[0]?.workflowExecutionStartedEventAttributes;
          if (start?.originalExecutionRunId && start.originalExecutionRunId !== info.runId) continue;
          if (info.type && start?.workflowType?.name && info.type !== start.workflowType.name) continue;
          const data = start?.input?.payloads?.[0]?.data;
          let binding;
          try { binding = data && JSON.parse(Buffer.from(data).toString()); }
          catch { continue; }
          const digest = binding?.profileDigest ?? binding?.deliveries?.[0]?.input?.profileDigest;
          if (!matchesOperationType(operation, start?.workflowType?.name, binding, start?.taskQueue?.name ?? info.taskQueue) ||
              typeof operation.repository !== 'string' || !operation.repository || binding?.repository !== operation.repository ||
              typeof operation.profileDigest !== 'string' || !operation.profileDigest || digest !== operation.profileDigest) continue;
          let state = statusName === 'RUNNING' ? 'reserved' : 'done';
          let publicationMerged;
          if (statusName === 'COMPLETED' &&
              ['parallelSliceCollection', 'slicePrDelivery'].includes(operation.type)) {
            const result = await client.workflow.getHandle(operation.workflowId, info.runId).result();
            if (operation.type === 'slicePrDelivery') publicationMerged = result.phase === 'merged';
            else if (result.phase === 'ready-for-integration') state = 'awaiting-publication';
          }
          observations.push({...operation, runId: info.runId, state, ...(publicationMerged !== undefined && {publicationMerged})});
        } catch (error) {
          if (!(error instanceof WorkflowNotFoundError)) throw error;
          // A missing receipt is still an admission; an operator can retry the same start.
        }
      }
    } catch {
      // Preserve outstanding operations when Temporal cannot confirm their outcome.
    } finally { if (connection) await connection.close(); }
  }
  return observations;
}

export async function inspectProjectWriters(repository) {
  const repo = await sourceRepo(repository, command);
  return (await listActiveWriters(repo.path, repository)).map(writer => ({
    id: writer.operationId, type: 'writer', state: 'held',
    workflowId: writer.workflowId, workspaceIdentity: writer.workspaceIdentity, sliceId: writer.sliceId,
  }));
}
