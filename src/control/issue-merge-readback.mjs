import { Client, Connection } from '@temporalio/client';

const sha = /^[a-f0-9]{40}$/u;
const sameRepo = (left, right) => typeof left === 'string' && typeof right === 'string' &&
  left.toLowerCase() === right.toLowerCase();

export async function readIssueMerge(store, thread) {
  if (!thread.issue) return null;
  const workflowId = thread.threadId + '-intake';
  const operation = store.operation(thread.repository, workflowId);
  if (operation?.type !== 'issueTaskIntake' || operation.workflowId !== workflowId ||
      !sameRepo(operation.repository, thread.repository) || !operation.profileDigest || !operation.address) return null;
  const expectedType = operation.engineVersion === 'v2' ? 'deliveryCoreV2' : 'issueTaskIntake';

  let connection;
  try {
    connection = await Connection.connect({address: operation.address, connectTimeout: '2s'});
    const {workflow} = new Client({connection});
    return await workflow.withDeadline(Date.now() + 2_000, async () => {
      const info = await workflow.getHandle(workflowId, operation.runId).describe();
      if (info.status.name !== 'COMPLETED' || info.type !== expectedType ||
          info.taskQueue !== 'xieshu-v2-' + workflowId) return null;
      const {history} = await workflow.workflowService.getWorkflowExecutionHistory({
        namespace: workflow.options.namespace, execution: {workflowId, runId: info.runId}, maximumPageSize: 1,
      });
      const start = history?.events?.[0]?.workflowExecutionStartedEventAttributes;
      const data = start?.input?.payloads?.[0]?.data;
      const binding = data && JSON.parse(Buffer.from(data).toString());
      if (start?.workflowType?.name !== expectedType ||
          (expectedType === 'deliveryCoreV2' && binding?.engineVersion !== 'v2') ||
          !sameRepo(binding?.repository, thread.repository) ||
          binding.issue !== thread.issue || binding.workflowId !== thread.threadId ||
          binding.profileDigest !== operation.profileDigest) return null;
      const result = await workflow.getHandle(workflowId, info.runId).result({followRuns: false});
      if (result.phase !== 'merged' || !sha.test(result.sha) || !sha.test(result.mergeSha) ||
          !Number.isSafeInteger(result.pr) || result.pr <= 0) return null;
      return {pr: result.pr, sha: result.sha, mergeSha: result.mergeSha};
    });
  } catch {
    return null;
  } finally {
    if (connection) await connection.close();
  }
}
