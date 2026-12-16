import { issueTaskId } from '../domain/issue-task.mjs';
import { projectDigest } from '../domain/project.mjs';

const SHA_PATTERN = /^[a-f0-9]{40}$/;

const absent = detail => ({ status: 'pending', detail, events: [] });
const mismatch = detail => ({ status: 'invalid', detail, events: [] });

/**
 * Inspect publication gate evidence from recorded orchestration events or legacy history fixtures.
 * Zero Temporal runtime dependency.
 */
export function publicationEvidence(events, { scope, policy, runId }) {
  if (!Array.isArray(events)) return mismatch('发布证据事件格式无效');
  const records = [];
  for (const event of events) {
    if (event?.eventType === 'step.completed' && event?.data?.stepId === 'publishing') {
      const output = event.data?.output ?? {};
      const sha = output.head ?? output.sha ?? null;
      if (output.verdict === 'reject-to-author' && (output.reason === 'path-policy-violation' || output.reason === 'SensitivePathsBlocked' || Array.isArray(output.violations))) {
        records.push({
          activity: 'publishing',
          sha: SHA_PATTERN.test(sha ?? '') ? sha : null,
          eventId: String(event.eventSeq ?? event.eventId ?? records.length + 1),
          at: event.createdAt ?? null,
          outcome: 'blocked',
          type: 'SensitivePathsBlocked',
          version: policy?.version ?? null,
          violations: output.violations ?? [],
        });
      } else if (SHA_PATTERN.test(sha ?? '')) {
        records.push({
          activity: 'publishing',
          sha,
          eventId: String(event.eventSeq ?? event.eventId ?? records.length + 1),
          at: event.createdAt ?? null,
          outcome: 'passed',
        });
      }
    } else if (event?.eventType === 'step.failed' && event?.data?.stepId === 'publishing') {
      const err = event.data?.error ?? {};
      if (err.reason === 'path-policy-violation' || err.type === 'SensitivePathsBlocked') {
        records.push({
          activity: 'publishing',
          sha: err.sha ?? null,
          eventId: String(event.eventSeq ?? event.eventId ?? records.length + 1),
          at: event.createdAt ?? null,
          outcome: 'blocked',
          type: 'SensitivePathsBlocked',
          version: policy?.version ?? null,
          violations: err.violations ?? [],
        });
      }
    }
  }
  return records.length
    ? { status: 'verified', detail: '已读取原编排 Run 的发布门禁执行证据', workflowId: scope?.workflowId, runId, events: records }
    : { ...absent('原编排 Run 尚无可核对的发布门禁执行证据'), workflowId: scope?.workflowId, runId };
}

/** 普通工单工作树在登记时固定的路径门禁快照；其他工作树返回 undefined。 */
export function worktreePathPolicy(registration, tree, readOperation = () => null) {
  const { repository } = registration.profile;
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

/** 读取微编排 SQLite Run 的发布门禁证据（支持测试注入 readHistory）。 */
export async function readPublication({ profile, tree, policy, store, readHistory }) {
  try {
    const workflowId = policy.taskId;
    const scope = {
      workflowId,
      repository: profile.repository,
      issue: tree.linkedIssue,
      profileDigest: projectDigest(profile),
      pathPolicyDigest: policy.digest,
      baseBranch: profile.baseBranch,
    };
    if (readHistory) {
      const events = await readHistory(workflowId);
      return publicationEvidence(events, { scope, policy, runId: workflowId });
    }
    if (!store?.orchestrator) {
      return absent('尚未连接微编排 RunStore，暂无可核对发布证据');
    }
    const runs = store.orchestrator.listRuns({ repository: profile.repository, limit: 50 });
    const run = runs.find(r => r.externalRef === `issue:${tree.linkedIssue}` || r.runId === workflowId);
    if (!run) return absent('尚未找到对应工单的编排 Run');
    const events = store.orchestrator.readEventsAfter(0, { runId: run.runId }, 500);
    return publicationEvidence(events, { scope, policy, runId: run.runId });
  } catch {
    return { status: 'unknown', detail: '无法读取发布门禁证据', events: [] };
  }
}
