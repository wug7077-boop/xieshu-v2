import { activityInfo } from '@temporalio/activity';
import { isDeepStrictEqual } from 'node:util';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { command } from '../agents/native-orca.mjs';
import { prepareIntegrationCandidate } from '../agents/integration-candidate.mjs';
import { readWorktreeWriter } from '../agents/writer-claims.mjs';
import { observeSliceReport, reconcileFeedback, sendFeedback } from '../agents/orca.mjs';
import { githubActivitiesFor, verifyLocalRepair } from '../github/activities.mjs';
import { decodePayload } from './slice-delivery-source.mjs';
import { noteWorktreeBindings } from './worktree-naming.mjs';
import { CANDIDATE_INTERVAL_MS, CHECK_INTERVAL_MS, watchForChange } from './activity-watch.mjs';

export function slicePrActivities({request, targets, project, approvalRoot, client, handle, runId, managed}) {
  const {workflowId, sourceWorkflowId, sourceRunId, slices, deliveries, integration, issue} = request;
  const byWorkflow = new Map(deliveries.map(delivery => [delivery.input.workflowId, delivery]));
  const sourceById = new Map(slices.map(slice => [slice.id, slice]));
  const acceptedRepairs = new Map();
  let preparedSha;

  async function integratedSha() {
    if (preparedSha) return preparedSha;
    const {events} = await handle.fetchHistory();
    const schedules = new Set(events.filter(event =>
      event.activityTaskScheduledEventAttributes?.activityType?.name === 'prepareSliceIntegration')
      .map(event => String(event.eventId)));
    for (const event of events) {
      const completed = event.activityTaskCompletedEventAttributes;
      if (schedules.has(String(completed?.scheduledEventId))) {
        const receipt = decodePayload(completed.result);
        if (receipt?.status === 'prepared' && /^[a-f0-9]{40}$/.test(receipt.sha)) {
          preparedSha = receipt.sha;
          return preparedSha;
        }
      }
    }
    throw new Error('未取得原交付 Run 的整合候选回执');
  }

  async function bindingFor(input) {
    const activity = activityInfo();
    const delivery = byWorkflow.get(activity.workflowExecution.workflowId);
    if (!delivery || activity.workflowType !== 'autoSinglePr') throw new Error('Activity 不属于已登记的子 PR 交付');
    const {approval, verification, ...wire} = input;
    const candidateSha = delivery.sha ?? await integratedSha();
    if (!isDeepStrictEqual(wire, {...delivery.input, candidateSha})) {
      throw new Error('子 PR 的切片来源、候选或工作树已变化');
    }
    const approvalDirectory = path.join(approvalRoot, wire.workflowId);
    if (await realpath(approvalDirectory) !== approvalDirectory) throw new Error('子 PR 人工决定目录已变化');
    const allowedPaths = wire.maxRepairs === 1 ? sourceById.get(delivery.id).allowedPaths : undefined;
    return {project, managed, workflowId: wire.workflowId, candidateSha, allowedPaths, workspaceIdentity: wire.workspaceIdentity,
      worktreePath: targets.get(delivery.id).tree.path, sessionId: wire.sessionId, branch: wire.branch,
      approvalFile: path.join(approvalDirectory, 'approval.json'),
      source: {workflowId: sourceWorkflowId, runId: sourceRunId, slices: wire.sliceDelivery.slices, issue}};
  }

  async function acceptedRepair(input, firstSha) {
    const execution = activityInfo().workflowExecution;
    if (acceptedRepairs.has(execution.runId)) return acceptedRepairs.get(execution.runId);
    const child = client.workflow.getHandle(execution.workflowId, execution.runId);
    const {events} = await child.fetchHistory();
    const schedules = new Set(events.filter(event => {
      const scheduled = event.activityTaskScheduledEventAttributes;
      return scheduled?.activityType?.name === 'readCandidate' &&
        isDeepStrictEqual(decodePayload(scheduled.input), input) &&
        decodePayload({payloads: [scheduled.input?.payloads?.[1]]}) === firstSha;
    }).map(event => String(event.eventId)));
    for (const event of events) {
      const complete = event.activityTaskCompletedEventAttributes;
      if (!schedules.has(String(complete?.scheduledEventId))) continue;
      const repair = decodePayload(complete.result);
      if (/^[a-f0-9]{40}$/.test(repair?.sha) && repair.sha !== firstSha && repair.reportId) {
        acceptedRepairs.set(execution.runId, repair.sha);
        return repair.sha;
      }
    }
  }

  async function requireSliceWriter(binding) {
    const slice = sourceById.get(byWorkflow.get(binding.workflowId).id);
    const {resource, operation} = await readWorktreeWriter(binding.worktreePath, {
      repository: project.repository, workspaceIdentity: slice.workspaceIdentity,
    });
    if (resource.gitDirKey !== slice.gitDirKey || operation?.launchState !== 'confirmed' ||
        operation.workflowId !== sourceWorkflowId || operation.sliceId !== slice.id ||
        operation.operationId !== slice.operationId || operation.sessionId !== slice.sessionId ||
        operation.workspaceIdentity !== slice.workspaceIdentity || operation.gitDirKey !== slice.gitDirKey ||
        operation.repository !== resource.repository) {
      throw new Error('返修必须沿用原切片、工作树和会话持有的写入权');
    }
    return slice;
  }

  function orcaInput(input, binding) {
    return {...input,
      commandRunner: (program, args, options) => command(program,
        program === 'git' ? args : [...args, '--environment', 'local'], options.cwd ?? binding.worktreePath)};
  }

  async function feedbackContext(input, feedback) {
    const binding = await bindingFor(input);
    if (!binding.allowedPaths || feedback.sha !== binding.candidateSha) throw new Error('反馈与原切片候选不符');
    const slice = sourceById.get(byWorkflow.get(binding.workflowId).id);
    return [orcaInput(input, binding), feedback, {
      worktreePath: binding.worktreePath,
      receiptDir: path.join(path.dirname(binding.approvalFile), 'feedback'),
      candidateFor: sourceWorkflowId + '/' + slice.id,
      instructions: [
        '仅可修改原切片允许路径：' + binding.allowedPaths.join('、'),
        '目标分支可能已推进。请先取回 origin/' + project.baseBranch + '，必要时合入本分支，保留上方失败 SHA 为 Git 祖先。',
      ],
      checkWriter: () => requireSliceWriter(binding),
    }];
  }

  const activities = {
    ...githubActivitiesFor(async input => {
      const binding = await bindingFor(input);
      if (!binding.allowedPaths) return binding;
      const {approval, verification, ...wire} = input;
      return {...binding, repairSha: await acceptedRepair(wire, binding.candidateSha)};
    }),
    async sendFeedback(input, feedback) {
      return sendFeedback(...await feedbackContext(input, feedback));
    },
    async reconcileFeedback(input, feedback) {
      return reconcileFeedback(...await feedbackContext(input, feedback));
    },
    async prepareSliceIntegration() {
      const activity = activityInfo();
      if (!integration || activity.workflowExecution.workflowId !== workflowId || activity.workflowExecution.runId !== runId) {
        throw new Error('整合 Activity 与原发布任务绑定不同');
      }
      const target = targets.get('combined');
      // 整合沿用既有工作树：只记绑定，不改显示名；记录失败不影响整合。
      await noteWorktreeBindings([{ repository: project.repository, identity: target.resource.workspaceIdentity,
        kind: 'integration', operationKey: integration.operationId, label: `整合 ${workflowId}` }]);
      return prepareIntegrationCandidate({project, target, slices,
        baseSha: integration.baseSha, operationId: integration.operationId, workflowId});
    },
    async readCandidate(input, previousSha) {
      const binding = await bindingFor(input);
      if (binding.allowedPaths && previousSha === binding.candidateSha) {
        const slice = await requireSliceWriter(binding);
        const report = await observeSliceReport(orcaInput(input, binding), binding.worktreePath);
        if (!report || report.reportFor !== sourceWorkflowId + '/' + slice.id ||
            report.sha !== report.head || report.sha === previousSha) return null;
        await verifyLocalRepair(input, binding, report.sha, previousSha);
        const [head, dirty] = await Promise.all([
          command('git', ['rev-parse', 'HEAD'], binding.worktreePath),
          command('git', ['status', '--porcelain=v1', '-z'], binding.worktreePath),
        ]);
        if (head.trim() !== report.sha || dirty) return null;
        await requireSliceWriter(binding);
        return {sha: report.sha, reportId: report.reportId};
      }
      const current = await command('git', ['rev-parse', 'HEAD'], binding.worktreePath);
      const {resource} = await readWorktreeWriter(binding.worktreePath, {repository: project.repository, workspaceIdentity: binding.workspaceIdentity});
      const expected = targets.get(byWorkflow.get(input.workflowId).id).resource;
      if (resource.gitDirKey !== expected.gitDirKey || current.trim() !== binding.candidateSha ||
          previousSha === binding.candidateSha) return null;
      return {sha: binding.candidateSha, reportId: workflowId + ':' + input.workflowId + ':' + binding.candidateSha};
    },
  };
  // 子 PR 交付等待返修候选时，在 Activity 内观察同一份候选读取。
  activities.watchCandidate = (input, previousSha, prior) =>
    watchForChange(() => activities.readCandidate(input, previousSha), prior, {intervalMs: CANDIDATE_INTERVAL_MS});
  activities.watchCandidateCheck = (input, pr, sha, prior) =>
    watchForChange(() => activities.inspectCandidate(input, pr, sha), prior, {intervalMs: CHECK_INTERVAL_MS});
  activities.watchVerificationRerun = (input, pr, sha, baseline, prior) =>
    watchForChange(() => activities.inspectVerificationRerun(input, pr, sha, baseline), prior, {intervalMs: CHECK_INTERVAL_MS});
  return activities;
}
