import { readWorktreeWriter } from './writer-claims.mjs';

async function currentBinding(worktreePath, input) {
  const {resource, operation} = await readWorktreeWriter(worktreePath, input);
  const binding = {...resource, workflowId: input.workflowId, sessionId: input.sessionId};
  if (operation && (operation.launchState !== 'confirmed' ||
      Object.entries(binding).some(([field, value]) => operation[field] !== value))) {
    throw new Error('工作树写入权与交付不符：原任务、工作树和会话必须仍由已确认的持有者绑定');
  }
  return {...binding, operationId: operation?.operationId ?? null, sliceId: operation?.sliceId ?? null};
}

function requireBinding(current, expected) {
  if (!expected || Object.entries(current).some(([field, value]) => expected[field] !== value)) {
    throw new Error('交付写入权绑定已变化：需要原工作树、会话、分片和启动操作');
  }
}

/** Capture the resource and owner before attaching a worker to its delivery queue. */
export async function bindDeliveryWriter(worktreePath, input, receipt) {
  const current = await currentBinding(worktreePath, input);
  if (Object.hasOwn(receipt, 'writer')) {
    if (!current.operationId || receipt.writer?.status !== 'confirmed') throw new Error('交付回执没有已确认的工作树写入权');
    requireBinding(current, receipt.writer.holder);
  }
  return current;
}

/** Each send must still be authorized by the owner captured at worker start. */
export async function checkFeedbackWriter(worktreePath, input) {
  const current = await currentBinding(worktreePath, input);
  if (process.env.XIESHU_WRITER_BINDING !== undefined) {
    requireBinding(current, JSON.parse(process.env.XIESHU_WRITER_BINDING));
  }
}
