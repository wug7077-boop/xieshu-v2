import { isDeepStrictEqual } from 'node:util';
import { allowsPathScope, isValidBranch, projectDigest } from '../domain/project.mjs';
import { issueTaskId } from '../domain/issue-task.mjs';
import { sessionIdFormat } from '../agents/native-orca.mjs';
import { readWorktreeWriter } from '../agents/writer-claims.mjs';
import { matchesPathPolicyBinding, writableScopePaths } from '../domain/path-policy.mjs';

const sha = /^[a-f0-9]{40}$/;
const fingerprint = /^[a-f0-9]{64}$/;
const identifier = /^[a-zA-Z0-9][\w.-]{0,99}$/;

export function decodePayload(field) {
  const bytes = field?.payloads?.[0]?.data;
  return bytes?.length ? JSON.parse(Buffer.from(bytes).toString('utf8')) : null;
}

/** Load the original immutable claim alongside the reservation for the exact completed Run. */
export async function loadSliceRepairPolicies({request, project, targets}, readOperation, readWriter = readWorktreeWriter) {
  const policies = new Map();
  if (request.mode !== 'split') return policies;
  const slices = request.slices.filter(slice => slice.allowedPaths?.some(path => path.endsWith('/')));
  if (!slices.length) return policies;
  const {sourceWorkflowId, sourceRunId} = request;
  const {repository} = project;
  const source = await readOperation(repository, sourceWorkflowId);
  if (!source?.managed?.pathFloor) throw new Error('缺少源 Run 登记的原路径 Floor，无法继续切片返修发布');
  if (source.type !== 'parallelSliceCollection' || source.repository !== repository ||
      source.workflowId !== sourceWorkflowId || source.runId !== sourceRunId || source.profileDigest !== projectDigest(project)) {
    throw new Error('原路径 Floor 与源切片收集 Run 绑定不符');
  }
  for (const slice of slices) {
    const target = targets.get(slice.id);
    const {operation, binding, resource} = await readWriter(target.tree.path, target.resource, {includeBinding: true});
    const policy = binding?.pathPolicy;
    if (resource.gitDirKey !== slice.gitDirKey || operation?.gitDirKey !== slice.gitDirKey ||
        operation?.repository !== repository.toLowerCase() || operation.workflowId !== sourceWorkflowId ||
        operation.sliceId !== slice.id || operation.operationId !== slice.operationId || operation.sessionId !== slice.sessionId ||
        operation.workspaceIdentity !== slice.workspaceIdentity || binding?.role !== 'slice' || binding.baseSha !== slice.baseSha ||
        !policy?.floor || !isDeepStrictEqual(policy.floor, source.managed.pathFloor) ||
        !matchesPathPolicyBinding(policy, repository, sourceWorkflowId + '/' + slice.id, policy.digest) ||
        !isDeepStrictEqual(writableScopePaths(policy), slice.allowedPaths)) {
      throw new Error('源 Run 的原切片策略与 writer 或候选范围绑定不符：' + slice.id);
    }
    policies.set(slice.id, policy);
  }
  return policies;
}

export async function loadSliceDeliverySource(client, workflowId, runId, project) {
  if (!identifier.test(workflowId ?? '') || !sessionIdFormat.test(runId ?? '')) {
    throw new Error('需要父任务 ID 和已完成的切片收集 Run ID');
  }
  const handle = client.workflow.getHandle(workflowId, runId);
  const [info, history] = await Promise.all([handle.describe(), handle.fetchHistory()]);
  const start = history.events[0]?.workflowExecutionStartedEventAttributes;
  const request = decodePayload(start?.input);
  const result = decodePayload(history.events.at(-1)?.workflowExecutionCompletedEventAttributes?.result);
  if (info.runId !== runId || info.type !== 'parallelSliceCollection' || info.status.name !== 'COMPLETED' ||
      start?.workflowType?.name !== info.type || start.taskQueue?.name !== 'xieshu-v2-slice-collection/' + workflowId ||
      request?.workflowId !== workflowId || request.repository !== project.repository || request.profileDigest !== projectDigest(project) ||
      result?.workflowId !== workflowId || result.repository !== project.repository || result.phase !== 'ready-for-integration' ||
      !Array.isArray(request.slices) || request.slices.length !== 2 ||
      !Array.isArray(result.slices) || result.slices.length !== 2) {
    throw new Error('切片收集原 Run 未完成或项目绑定不符');
  }
  const {issue, issueRevision} = request;
  if ((issue !== undefined || issueRevision !== undefined) &&
      (!Number.isSafeInteger(issue) || issue <= 0 || result.issue !== issue || !fingerprint.test(issueRevision ?? '') ||
        workflowId !== issueTaskId(project.repository, issue) + '-intake')) {
    throw new Error('切片收集原 Run 的父工单绑定无效');
  }
  const slices = request.slices.map(planned => {
    const {id, workspaceIdentity, baseSha, operationId} = planned ?? {};
    const ready = result.slices.find(row => row?.id === id);
    const {binding, candidate} = ready ?? {};
    if (typeof id !== 'string' || !identifier.test(id) || typeof workspaceIdentity !== 'string' ||
        !workspaceIdentity.startsWith('wt2:') || !sha.test(baseSha) || !/^slice-[a-f0-9]{64}$/.test(operationId) ||
        ready?.phase !== 'accepted' || ready.workspaceIdentity !== workspaceIdentity ||
        ready.baseSha !== baseSha || ready.operationId !== operationId ||
        binding?.workspaceIdentity !== workspaceIdentity || !isValidBranch(binding?.branch) ||
        binding.branch === project.baseBranch || !sessionIdFormat.test(binding.sessionId) || !fingerprint.test(binding.gitDirKey) ||
        !sha.test(candidate?.sha ?? '') || candidate.sha === baseSha || typeof candidate.reportId !== 'string' || !candidate.reportId) {
      throw new Error('原 Run 中的切片、会话或候选绑定不完整');
    }
    const {allowedPaths} = candidate;
    if (allowedPaths !== undefined &&
        (!allowsPathScope(project, allowedPaths) || new Set(allowedPaths).size !== allowedPaths.length)) {
      throw new Error('原 Run 的切片允许路径无效');
    }
    return {id, workspaceIdentity, baseSha, operationId, branch: binding.branch, sessionId: binding.sessionId,
      gitDirKey: binding.gitDirKey, sha: candidate.sha, reportId: candidate.reportId, ...(allowedPaths && {allowedPaths})};
  });
  if (slices[0].id === slices[1].id || slices[0].gitDirKey === slices[1].gitDirKey || slices[0].branch === slices[1].branch) {
    throw new Error('已收集的候选需要各自独立的工作树和分支');
  }
  return {slices, issue};
}
