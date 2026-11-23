import { activityInfo } from '@temporalio/activity';
import { isDeepStrictEqual } from 'node:util';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { command } from '../agents/native-orca.mjs';
import { prepareIntegrationCandidate } from '../agents/integration-candidate.mjs';
import { readWorktreeWriter } from '../agents/writer-claims.mjs';
import { githubActivitiesFor } from '../github/activities.mjs';
import { decodePayload } from './slice-delivery-source.mjs';

export function slicePrActivities({request, targets, project, approvalRoot, handle, runId, managed}) {
  const {workflowId, sourceWorkflowId, sourceRunId, slices, deliveries, integration} = request;
  const byWorkflow = new Map(deliveries.map(delivery => [delivery.input.workflowId, delivery]));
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
    const {approval, ...wire} = input;
    const candidateSha = delivery.sha ?? await integratedSha();
    if (!isDeepStrictEqual(wire, {...delivery.input, candidateSha})) {
      throw new Error('子 PR 的切片来源、候选或工作树已变化');
    }
    const approvalDirectory = path.join(approvalRoot, wire.workflowId);
    if (await realpath(approvalDirectory) !== approvalDirectory) throw new Error('子 PR 人工决定目录已变化');
    return {project, managed, workflowId: wire.workflowId, candidateSha, workspaceIdentity: wire.workspaceIdentity,
      worktreePath: targets.get(delivery.id).tree.path, sessionId: wire.sessionId, branch: wire.branch,
      approvalFile: path.join(approvalDirectory, 'approval.json'),
      source: {workflowId: sourceWorkflowId, runId: sourceRunId, slices: wire.sliceDelivery.slices}};
  }

  return {
    ...githubActivitiesFor(bindingFor),
    async prepareSliceIntegration() {
      const activity = activityInfo();
      if (!integration || activity.workflowExecution.workflowId !== workflowId || activity.workflowExecution.runId !== runId) {
        throw new Error('整合 Activity 与原发布任务绑定不同');
      }
      return prepareIntegrationCandidate({project, target: targets.get('combined'), slices,
        baseSha: integration.baseSha, operationId: integration.operationId, workflowId});
    },
    async readCandidate(input, previousSha) {
      const binding = await bindingFor(input);
      const current = await command('git', ['rev-parse', 'HEAD'], binding.worktreePath);
      const {resource} = await readWorktreeWriter(binding.worktreePath, {repository: project.repository, workspaceIdentity: binding.workspaceIdentity});
      const expected = targets.get(byWorkflow.get(input.workflowId).id).resource;
      if (resource.gitDirKey !== expected.gitDirKey || current.trim() !== binding.candidateSha ||
          previousSha === binding.candidateSha) return null;
      return {sha: binding.candidateSha, reportId: workflowId + ':' + input.workflowId + ':' + binding.candidateSha};
    },
  };
}
