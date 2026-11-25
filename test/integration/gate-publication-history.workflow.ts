// 仅供 test/integration/gate-publication-history.mjs 装配的合成 Workflow：调度一个与生产同名的发布活动。
import { executeChild, proxyActivities } from '@temporalio/workflow';

interface Input {
  sha: string;
  repairedSha?: string;
  mode: 'blocked' | 'passed';
  workflowId: string;
}

export async function issueTaskIntake(input: Input): Promise<string> {
  return executeChild(autoSinglePr, {workflowId: input.workflowId, args: [input]});
}

export async function autoSinglePr(input: Input): Promise<string> {
  const activities = proxyActivities({startToCloseTimeout: '30s', retry: {maximumAttempts: 1}});
  if (input.repairedSha) {
    try { await activities.pushInitialCandidate(input, input.sha); }
    catch {
      return (await activities.pushInitialCandidate({...input, mode: 'passed'}, input.repairedSha) as {head: string}).head;
    }
    throw new Error('第一个夹具候选本应被阻断');
  }
  const prepared = (await activities.pushInitialCandidate(input, input.sha)) as { head: string };
  return prepared.head;
}
