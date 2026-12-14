import { Client, Connection, WorkflowNotFoundError } from '@temporalio/client';
import { historyToJSON } from '@temporalio/common/proto-utils';
import { issueTaskId } from '../domain/issue-task.mjs';
import { projectDigest } from '../domain/project.mjs';

const activities = new Set(['pushInitialCandidate', 'publishCandidate']);
const v2GateActivities = new Set(['dispatchGateOnce', 'reconcileGateByOriginalKey']);
const v2PublicationGates = {
  'push-initial-candidate': 'pushInitialCandidate',
  'publish-candidate': 'publishCandidate',
};
const sha = /^[a-f0-9]{40}$/;
const run = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function payload(container, index = 0) {
  const item = container?.payloads?.[index];
  if (item?.metadata?.encoding !== 'anNvbi9wbGFpbg==' || typeof item.data !== 'string') return;
  try { return JSON.parse(Buffer.from(item.data, 'base64').toString('utf8')); }
  catch {}
}

const matches = (input, scope) => input && Object.entries(scope).every(([key, value]) => input[key] === value);
const absent = detail => ({status: 'pending', detail, events: []});
const mismatch = detail => ({status: 'invalid', detail, events: []});

function timestamp(event) {
  const millis = Date.parse(event.eventTime);
  return Number.isFinite(millis) ? new Date(millis).toISOString() : null;
}

function v2PublicationEvidence(events, {scope, policy, runId}) {
  const start = events[0]?.workflowExecutionStartedEventAttributes;
  const startInput = payload(start?.input);
  const intakeScope = {
    workflowId: scope.workflowId, repository: scope.repository, issue: scope.issue,
    profileDigest: scope.profileDigest, pathPolicyDigest: scope.pathPolicyDigest, baseBranch: scope.baseBranch,
  };
  if (start?.workflowType?.name !== 'deliveryCoreV2' || start.originalExecutionRunId !== runId ||
      startInput?.engineVersion !== 'v2' || startInput.sliceDelivery || !matches(startInput, intakeScope)) {
    return mismatch('原交付 Run 与登记、工作树或路径策略绑定不一致');
  }
  const scheduled = new Map();
  const records = [];
  for (const event of events) {
    const schedule = event.activityTaskScheduledEventAttributes;
    if (v2GateActivities.has(schedule?.activityType?.name)) {
      const context = payload(schedule.input, 0);
      const activity = v2PublicationGates[context?.gate?.id];
      const target = context?.target;
      const taskInput = context?.task?.input;
      if (activity && context.instanceId === runId && sha.test(target?.sha ?? '') &&
          target.repository === scope.repository && target.branch === scope.branch &&
          target.policyDigest === scope.pathPolicyDigest &&
          (!taskInput || matches(taskInput, scope))) {
        scheduled.set(String(event.eventId), {activity, sha: target.sha});
      }
    }
    const completed = event.activityTaskCompletedEventAttributes;
    if (!completed) continue;
    const scheduledId = String(completed.scheduledEventId);
    const candidate = scheduled.get(scheduledId);
    const eventId = String(event.eventId);
    if (!candidate || Number(scheduledId) >= Number(eventId)) continue;
    const entry = {...candidate, eventId, at: timestamp(event)};
    const result = payload(completed.result);
    const pathGate = result?.receipt?.kind === 'path-gate' ? result.receipt.pathGate : null;
    if (result?.verdict === 'reject-to-author' && pathGate?.sha === candidate.sha &&
        pathGate.version === policy.version && sha.test(pathGate.baseSha ?? '') &&
        Array.isArray(pathGate.violations) && pathGate.violations.length &&
        pathGate.violations.every(row => typeof row?.path === 'string' && typeof row.rule === 'string')) {
      records.push({...entry, outcome: 'blocked', type: 'SensitivePathsBlocked', version: pathGate.version,
        baseSha: pathGate.baseSha, violations: pathGate.violations});
    } else if (result?.verdict === 'pass') {
      const receipt = result.receipt;
      if (receipt?.head === candidate.sha || (candidate.activity === 'publishCandidate' &&
          Number.isSafeInteger(receipt?.pr) && receipt.pr > 0)) {
        records.push({...entry, outcome: 'passed'});
      }
    }
  }
  return records.length
    ? {status: 'verified', detail: '已读取原交付 Run 的发布门禁执行证据', workflowId: scope.workflowId, runId, events: records}
    : {...absent('原交付 Run 尚无可核对的发布门禁执行证据'), workflowId: scope.workflowId, runId};
}

export function publicationEvidence(events, {scope, policy, runId, parentId, parentRunId}) {
  const start = events[0]?.workflowExecutionStartedEventAttributes;
  if (start?.workflowType?.name === 'deliveryCoreV2') {
    return v2PublicationEvidence(events, {scope, policy, runId});
  }
  if (start?.workflowType?.name !== 'autoSinglePr' || start.originalExecutionRunId !== runId ||
      start.parentWorkflowExecution?.workflowId !== parentId || start.parentWorkflowExecution?.runId !== parentRunId ||
      !matches(payload(start.input), scope)) {
    return mismatch('原交付 Run 与登记、工作树或路径策略绑定不一致');
  }
  const scheduled = new Map();
  const records = [];
  for (const event of events) {
    const schedule = event.activityTaskScheduledEventAttributes;
    if (activities.has(schedule?.activityType?.name)) {
      const candidate = payload(schedule.input, 1);
      if (sha.test(candidate ?? '') && matches(payload(schedule.input), scope)) {
        scheduled.set(String(event.eventId), {activity: schedule.activityType.name, sha: candidate});
      }
    }
    const completed = event.activityTaskCompletedEventAttributes;
    const failed = event.activityTaskFailedEventAttributes;
    const scheduledId = String((completed ?? failed)?.scheduledEventId);
    const candidate = scheduled.get(scheduledId);
    const eventId = String(event.eventId);
    if (!candidate || Number(scheduledId) >= Number(eventId)) continue;
    const entry = {...candidate, eventId, at: timestamp(event)};
    const failure = failed?.failure?.applicationFailureInfo;
    const detail = payload(failure?.details);
    if (failure?.type === 'SensitivePathsBlocked' && detail?.sha === candidate.sha &&
        detail.version === policy.version && sha.test(detail.baseSha ?? '') &&
        Array.isArray(detail.violations) && detail.violations.length &&
        detail.violations.every(row => typeof row?.path === 'string' && typeof row.rule === 'string')) {
      records.push({...entry, outcome: 'blocked', type: failure.type, version: detail.version,
        baseSha: detail.baseSha, violations: detail.violations});
    } else if (completed) {
      const result = payload(completed.result);
      if (result?.head === candidate.sha || (candidate.activity === 'publishCandidate' &&
          result?.status === 'created' && Number.isSafeInteger(result.pr) && result.pr > 0)) {
        records.push({...entry, outcome: 'passed'});
      }
    }
  }
  return records.length
    ? {status: 'verified', detail: '已读取原交付 Run 的发布门禁执行证据', workflowId: scope.workflowId, runId, events: records}
    : {...absent('原交付 Run 尚无可核对的发布门禁执行证据'), workflowId: scope.workflowId, runId};
}

async function readBoundPublication(read, {profile, tree, policy}) {
  const workflowId = policy.taskId;
  const parentId = workflowId + '-intake';
  let parent;
  try { parent = await read(parentId); }
  catch (error) {
    if (error instanceof WorkflowNotFoundError) return absent('原工单登记 Run 尚不存在');
    throw error;
  }
  const start = parent[0]?.workflowExecutionStartedEventAttributes;
  const parentRunId = start?.originalExecutionRunId;
  const scope = {
    workflowId, repository: profile.repository, issue: tree.linkedIssue,
    profileDigest: projectDigest(profile), pathPolicyDigest: policy.digest, baseBranch: profile.baseBranch,
  };
  const startInput = payload(start?.input);
  if (start?.workflowType?.name === 'deliveryCoreV2') {
    if (!run.test(parentRunId ?? '') || startInput?.engineVersion !== 'v2' || startInput.sliceDelivery ||
        !matches(startInput, scope)) {
      return mismatch('原工单登记 Run 与项目、工单或路径策略绑定不一致');
    }
    return v2PublicationEvidence(parent, {
      policy,
      runId: parentRunId,
      scope: {...scope, workspaceIdentity: tree.identity.key, branch: tree.branch.slice('refs/heads/'.length)},
    });
  }
  if (start?.workflowType?.name !== 'issueTaskIntake' || !run.test(parentRunId ?? '') || !matches(startInput, scope)) {
    return mismatch('原工单登记 Run 与项目、工单或路径策略绑定不一致');
  }
  const children = parent.map(event => event.childWorkflowExecutionStartedEventAttributes)
    .filter(child => child?.workflowExecution?.workflowId === workflowId && child.workflowType?.name === 'autoSinglePr');
  if (!children.length) return absent('已核对登记快照，尚未启动可读的交付 Run');
  const runId = children[0].workflowExecution.runId;
  if (children.length !== 1 || !run.test(runId ?? '')) return mismatch('原登记缺少唯一可核对的交付 Run');
  return publicationEvidence(await read(workflowId, runId), {policy, runId, parentId, parentRunId,
    scope: {...scope, workspaceIdentity: tree.identity.key, branch: tree.branch.slice('refs/heads/'.length)}});
}

/** 普通工单工作树在登记时固定的路径门禁快照；其他工作树返回 undefined。 */
export function worktreePathPolicy(registration, tree, readOperation = () => null) {
  const {repository} = registration.profile;
  if (!Number.isSafeInteger(tree.linkedIssue) || tree.linkedIssue <= 0) return undefined;
  const id = issueTaskId(repository, tree.linkedIssue);
  if (tree.branch !== 'refs/heads/xieshu/' + id) return undefined;
  const operation = readOperation(id + '-intake');
  if (operation?.type !== 'issueTaskIntake' || operation.onboardPlan !== registration.onboardPlan) return undefined;
  const policy = operation.managed?.pathPolicy;
  if (policy && (policy.repository !== repository || policy.taskId !== id)) {
    throw new Error('工作树与原工单路径门禁绑定不符');
  }
  return policy;
}

/** 用原工单登记确认交付 Run，再读取绑定工作树与候选的发布记录。 */
export async function readPublication({profile, tree, policy, address, readHistory}) {
  if (!readHistory && !address) return {status: 'unknown', detail: '缺少 Temporal 地址，无法回读发布证据', events: []};
  let connection;
  try {
    if (readHistory) return await readBoundPublication(readHistory, {profile, tree, policy});
    connection = Connection.lazy({address});
    const client = new Client({connection});
    const read = async (id, runId) => {
      const selected = runId ?? (await client.workflow.getHandle(id).describe()).runId;
      const history = await client.workflow.getHandle(id, selected).fetchHistory();
      return JSON.parse(historyToJSON(history)).events;
    };
    return await connection.withDeadline(Date.now() + 5000, () => readBoundPublication(read, {profile, tree, policy}));
  } catch {
    return {status: 'unknown', detail: '无法读取原 Temporal 发布证据', events: []};
  } finally {
    await connection?.close();
  }
}
